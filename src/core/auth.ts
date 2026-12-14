/**
 * The backend-for-frontend (RFC 10017 §6.1): signing in with the code flow
 * and PKCE, the encrypted cookie session, renewal, and signing out. Works on
 * a standard `Request` and answers with locations and `Set-Cookie` values, so
 * it is the same code under TanStack Start, in tests and anywhere else.
 */

import { type Logger, type TokenResponse, TokenVerificationError } from "@qeet-id/node";
import { AUTH_ERROR_PARAMETER, type Session, type SignInErrorCode, safeReturnTo } from "../contract.js";
import type { QeetIDConfig } from "./config.js";
import { clearChunked, deleteCookie, parseCookies, readChunked, serializeCookie, writeChunked } from "./cookies.js";
import { type SealPurpose, type SealingKey, deriveKeys, pkceChallenge, seal, timingSafeEqual, unseal } from "./crypto.js";
import { randomToken } from "./encoding.js";
import { ConfigurationError, NotSignedInError, SessionUnavailableError } from "./errors.js";
import { type IdTokenClaims, OidcClient, renewalFailure } from "./oidc.js";
import { type SignInTransaction, type StoredSession, asSignInTransaction, asStoredSession, fromClaims, toSession } from "./session.js";

/** How long a sign-in may take, from the sign-in route to the callback. */
const SIGN_IN_TTL_SECONDS = 10 * 60;
/** The access token is renewed when it has less than this left. */
export const RENEW_BEFORE_MS: number = 60 * 1000;
/** How long the organisation's name, roles and permissions are trusted before they are looked up again. */
export const DIRECTORY_TTL_MS: number = 5 * 60 * 1000;
/** A `state` this package made: 32 random bytes, base64url. */
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** The most access tokens kept in memory; past it, expired ones go first, then the oldest. */
const MAX_CACHED_ACCESS_TOKENS = 5000;

/** A request's session, and the cookies the response must set. */
export interface LoadedSession {
  /** The signed-in person, or `null`. */
  readonly session: Session | null;
  /** `Set-Cookie` values: a renewed session, or the deletion of one that ended. */
  readonly cookies: readonly string[];
}

/** The session's access token, and the cookies a renewal for it needs. Never send the token to the browser. */
export interface AccessTokenResult {
  /** `null` when nobody is signed in, or the session has just ended. */
  readonly accessToken: string | null;
  readonly cookies: readonly string[];
}

/** Where to send the browser, and the cookies to set on the way. */
export interface AuthRedirect {
  readonly location: string;
  readonly cookies: readonly string[];
}

/** Options for `QeetIDAuth`, for tests and unusual runtimes. */
export interface QeetIDAuthOptions {
  /** Replaces the global `fetch` for every call to Qeet ID. */
  fetch?: typeof fetch;
  /** The clock, in milliseconds since the epoch. */
  now?: () => number;
  /** Receives warnings (a failed revocation, a failed lookup); never credentials. Default: `console`. */
  logger?: Logger;
}

const SIGNED_OUT: LoadedSession = Object.freeze({ session: null, cookies: Object.freeze([]) });

/** A renewal whose new ID token failed verification: the grant is not trusted, and the session ends. */
class RenewalRejected extends Error {}

/** One application's sign-in and sessions. Create one per process: it caches keys, discovery, renewals and access tokens. */
export class QeetIDAuth {
  readonly config: QeetIDConfig;
  readonly oidc: OidcClient;
  /** The session cookie's name: `__Host-qeet-id-session` over https. */
  readonly sessionCookie: string;
  readonly #signInCookiePrefix: string;
  readonly #now: () => number;
  readonly #logger: Logger;
  readonly #keys = new Map<SealPurpose, Promise<SealingKey[]>>();
  readonly #loaded = new WeakMap<Request, Promise<LoadedSession>>();
  /** Each request's stored session once loaded, renewals included. */
  readonly #current = new WeakMap<Request, StoredSession>();
  readonly #tokenRequests = new WeakMap<Request, Promise<AccessTokenResult>>();
  /** Access tokens by session id, never written anywhere. */
  readonly #accessTokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(config: QeetIDConfig, options: QeetIDAuthOptions = {}) {
    this.config = config;
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger ?? { warn: (message, context) => console.warn(`[@qeet-id/tanstack] ${message}`, context ?? "") };
    this.oidc = new OidcClient(config, {
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      now: this.#now,
      logger: this.#logger,
    });
    const prefix = config.secureCookies ? "__Host-" : "";
    this.sessionCookie = `${prefix}qeet-id-session`;
    this.#signInCookiePrefix = `${prefix}qeet-id-signin.`;
  }

  /**
   * Starts a sign-in: a fresh state, nonce and PKCE verifier, sealed into a
   * sign-in cookie of their own (so sign-ins in two tabs don't collide), and
   * the authorization URL to send the browser to.
   */
  async startSignIn(returnTo: unknown): Promise<AuthRedirect> {
    const target = safeReturnTo(returnTo, this.config.origin) ?? "/";
    const transaction: SignInTransaction = {
      v: 1,
      state: randomToken(32),
      nonce: randomToken(32),
      codeVerifier: randomToken(32),
      returnTo: target,
      expiresAt: this.#now() + SIGN_IN_TTL_SECONDS * 1000,
    };
    let location: string;
    try {
      location = await this.oidc.authorizationUrl({
        state: transaction.state,
        nonce: transaction.nonce,
        codeChallenge: await pkceChallenge(transaction.codeVerifier),
      });
    } catch (error) {
      this.#warn("Qeet ID's discovery document couldn't be read, so sign-in couldn't start.", error);
      return { location: this.#withAuthError(target, "temporarily_unavailable"), cookies: [] };
    }
    const sealed = await seal(transaction, await this.#currentKey("sign-in"));
    const cookie = serializeCookie(this.#signInCookie(transaction.state), sealed, {
      maxAge: SIGN_IN_TTL_SECONDS,
      secure: this.config.secureCookies,
    });
    return { location, cookies: [cookie] };
  }

  /**
   * Finishes a sign-in at the callback: checks `state` against this browser's
   * sign-in cookie and `iss` against the issuer (RFC 9207), redeems the code
   * with the PKCE verifier, verifies the ID token and its `nonce`, and stores
   * the session. Never throws: a failure sends the browser back to the
   * return path with `?authError=<code>`, storing nothing.
   */
  async finishSignIn(request: Request): Promise<AuthRedirect> {
    const params = new URL(request.url).searchParams;
    const cookies = parseCookies(request.headers.get("cookie"));
    const state = params.get("state") ?? "";
    const cookieName = STATE_PATTERN.test(state) ? this.#signInCookie(state) : undefined;
    const sealed = cookieName === undefined ? undefined : cookies.get(cookieName);
    const transaction = sealed === undefined ? undefined : asSignInTransaction(await unseal(sealed, await this.#allKeys("sign-in")));
    const clearSignIn = cookieName !== undefined && sealed !== undefined ? [deleteCookie(cookieName, this.config.secureCookies)] : [];

    if (!transaction || !timingSafeEqual(transaction.state, state)) {
      return { location: this.#withAuthError("/", "invalid_state"), cookies: clearSignIn };
    }
    const fail = (code: SignInErrorCode): AuthRedirect => ({
      location: this.#withAuthError(transaction.returnTo, code),
      cookies: clearSignIn,
    });
    if (transaction.expiresAt <= this.#now()) return fail("invalid_state");

    let tokens: TokenResponse;
    let claims: IdTokenClaims;
    try {
      // RFC 9207 §2.4: every answer, an error included, must come from the issuer this sign-in went to.
      if (params.get("iss") !== (await this.oidc.issuer())) return fail("invalid_state");
      const error = params.get("error");
      if (error !== null) return fail((/^[a-z_]{1,64}$/.test(error) ? error : "server_error") as SignInErrorCode);
      const code = params.get("code");
      if (code === null || code === "") return fail("invalid_state");
      tokens = await this.oidc.exchangeCode(code, transaction.codeVerifier);
      if (typeof tokens.id_token !== "string") throw new TypeError("Qeet ID issued no ID token: is openid among the scopes?");
      claims = await this.oidc.verifyIdToken(tokens.id_token);
    } catch (cause) {
      this.#warn("The sign-in couldn't be completed.", cause);
      return fail("session_unavailable");
    }
    if (typeof claims.nonce !== "string" || !timingSafeEqual(claims.nonce, transaction.nonce)) return fail("invalid_state");

    const now = this.#now();
    const refreshToken = tokens.refresh_token ?? null;
    const id = randomToken(16);
    const accessTokenExpiresAt = now + tokens.expires_in * 1000;
    this.#cacheAccessToken(id, tokens.access_token, accessTokenExpiresAt);
    const stored = await this.#withDirectory(
      this.#withLifetime(
        {
          v: 2,
          id,
          ...fromClaims(claims),
          accessTokenExpiresAt,
          refreshToken,
          accessToken: refreshToken === null ? tokens.access_token : null,
          organizationName: null,
          roles: [],
          permissions: [],
          directoryCheckedAt: null,
          expiresAt: 0,
        },
        now,
      ),
    );

    // A session this browser held before (another person, say) ends at Qeet ID too.
    const previous = await this.#readStored(cookies);
    if (previous) this.#accessTokens.delete(previous.id);
    if (previous?.refreshToken && previous.refreshToken !== stored.refreshToken) await this.#revoke(previous.refreshToken);

    return { location: transaction.returnTo, cookies: [...clearSignIn, ...(await this.#write(cookies, stored))] };
  }

  /**
   * The request's session, renewing the access token when it has less than a
   * minute left. Read once per request, however often it is asked for.
   *
   * @throws {SessionUnavailableError} when the access token has expired and Qeet ID can't be reached to renew it.
   */
  loadSession(request: Request): Promise<LoadedSession> {
    let loaded = this.#loaded.get(request);
    if (!loaded) {
      loaded = this.#load(request);
      this.#loaded.set(request, loaded);
    }
    return loaded;
  }

  /** Whether `request` is for one of the session routes, which set their own cookies. */
  isSessionRoute(request: Request): boolean {
    const { pathname } = new URL(request.url);
    return pathname === this.config.basePath || pathname.startsWith(`${this.config.basePath}/`);
  }

  /**
   * Signs out: forgets the session, revokes its refresh token at Qeet ID and
   * returns where the browser goes next, Qeet ID's sign-out page (RP-initiated
   * logout with `client_id`; Qeet ID asks the person to confirm), so the
   * hosted-login session ends too, and then `returnTo` on this site (which
   * must be registered with Qeet ID as a post-logout redirect URI) or
   * `QEET_ID_POST_SIGN_OUT_REDIRECT_URI`. Without a session it returns
   * `returnTo` itself, or `/`.
   */
  async signOut(request: Request, returnTo: unknown): Promise<{ redirectTo: string; cookies: readonly string[] }> {
    const cookies = parseCookies(request.headers.get("cookie"));
    const target = safeReturnTo(returnTo, this.config.origin);
    const stored = await this.#readStored(cookies);
    const cleared =
      readChunked(cookies, this.sessionCookie) === undefined ? [] : clearChunked(cookies, this.sessionCookie, this.config.secureCookies);
    if (!stored) return { redirectTo: target ?? "/", cookies: cleared };

    this.#accessTokens.delete(stored.id);
    if (stored.refreshToken) await this.#revoke(stored.refreshToken);
    const postLogout = target === undefined ? this.config.postSignOutRedirectUri : `${this.config.origin}${target}`;
    let endSession: string | undefined;
    try {
      endSession = await this.oidc.endSessionUrl(postLogout);
    } catch (error) {
      this.#warn("Qeet ID's discovery document couldn't be read, so only this app's session ended.", error);
    }
    return { redirectTo: endSession ?? target ?? "/", cookies: cleared };
  }

  /** The access token: cached until its last minute, else renewed (ADR-0003); `SessionUnavailableError` if Qeet ID is down. */
  getAccessToken(request: Request): Promise<AccessTokenResult> {
    let result = this.#tokenRequests.get(request);
    if (!result) {
      result = this.#accessToken(request);
      this.#tokenRequests.set(request, result);
    }
    return result;
  }

  /**
   * Whether the signed-in person holds `permission` in their organisation,
   * asked of Qeet ID now (`GET /v1/check`, roles and attribute policies
   * together). Needs `QEET_ID_API_KEY`.
   *
   * @throws {NotSignedInError} when nobody is signed in.
   */
  async checkPermission(request: Request, permission: string): Promise<boolean> {
    if (this.config.apiKey === undefined) {
      throw new ConfigurationError([
        "QEET_ID_API_KEY is required to check permissions: a server-side API key with permission to read roles.",
      ]);
    }
    const { session } = await this.loadSession(request);
    if (!session) throw new NotSignedInError();
    if (!session.organization) return false;
    return this.oidc.api.permissions.check({ user_id: session.user.id, organization_id: session.organization.id, permission });
  }

  async #load(request: Request): Promise<LoadedSession> {
    const cookies = parseCookies(request.headers.get("cookie"));
    if (readChunked(cookies, this.sessionCookie) === undefined) return SIGNED_OUT;
    const ended: LoadedSession = {
      session: null,
      cookies: clearChunked(cookies, this.sessionCookie, this.config.secureCookies),
    };
    const stored = await this.#readStored(cookies);
    const now = this.#now();
    if (!stored) return ended;
    const end = (): LoadedSession => {
      this.#accessTokens.delete(stored.id);
      return ended;
    };
    if (stored.expiresAt <= now) return end();

    let current = stored;
    if (current.accessTokenExpiresAt - now <= RENEW_BEFORE_MS) {
      if (current.refreshToken === null) {
        if (current.accessTokenExpiresAt <= now) return end();
      } else {
        try {
          current = await this.#renew(current);
        } catch (error) {
          if (error instanceof RenewalRejected || renewalFailure(error) === "ended") return end();
          if (current.accessTokenExpiresAt <= now) throw new SessionUnavailableError({ cause: error });
          // The access token still works: keep the session, and renew on a later request.
          this.#warn("The session couldn't be renewed yet; it will be tried again.", error);
        }
      }
    }
    if (this.config.apiKey !== undefined && (current.directoryCheckedAt === null || now - current.directoryCheckedAt >= DIRECTORY_TTL_MS)) {
      current = await this.#withDirectory(current);
    }
    this.#current.set(request, current);
    return { session: toSession(current), cookies: current === stored ? [] : await this.#write(cookies, current) };
  }

  async #accessToken(request: Request): Promise<AccessTokenResult> {
    const loaded = await this.loadSession(request);
    const stored = this.#current.get(request);
    if (!loaded.session || !stored) return { accessToken: null, cookies: [] };
    const now = this.#now();
    const cached = this.#accessTokens.get(stored.id);
    if (cached && cached.expiresAt - now > RENEW_BEFORE_MS) return { accessToken: cached.token, cookies: [] };
    if (stored.refreshToken === null) return { accessToken: stored.accessToken, cookies: [] };
    // Another instance, or a restart, has the token: this one renews for its own.
    const cookies = parseCookies(request.headers.get("cookie"));
    let renewed: StoredSession;
    try {
      renewed = await this.#renew(stored);
    } catch (error) {
      if (error instanceof RenewalRejected || renewalFailure(error) === "ended") {
        this.#accessTokens.delete(stored.id);
        return { accessToken: null, cookies: clearChunked(cookies, this.sessionCookie, this.config.secureCookies) };
      }
      // Qeet ID unreachable: a token in its last minute still works.
      if (cached && cached.expiresAt > now) return { accessToken: cached.token, cookies: [] };
      throw new SessionUnavailableError({ cause: error });
    }
    this.#current.set(request, renewed);
    return { accessToken: this.#accessTokens.get(renewed.id)?.token ?? null, cookies: await this.#write(cookies, renewed) };
  }

  /** Renews with the session's refresh token, caching the new access token. */
  async #renew(current: StoredSession): Promise<StoredSession> {
    if (current.refreshToken === null) throw new RenewalRejected("The session has no refresh token.");
    // Discovery first: once the refresh token is spent, the new ID token must be checkable.
    await this.oidc.metadata();
    const tokens = await this.oidc.renew(current.refreshToken);
    const renewed = await this.#renewed(current, tokens);
    this.#cacheAccessToken(renewed.id, tokens.access_token, renewed.accessTokenExpiresAt);
    return renewed;
  }

  #cacheAccessToken(id: string, token: string, expiresAt: number): void {
    this.#accessTokens.delete(id);
    this.#accessTokens.set(id, { token, expiresAt });
    if (this.#accessTokens.size <= MAX_CACHED_ACCESS_TOKENS) return;
    const now = this.#now();
    for (const [key, entry] of this.#accessTokens) if (entry.expiresAt <= now) this.#accessTokens.delete(key);
    for (const key of this.#accessTokens.keys()) {
      if (this.#accessTokens.size <= MAX_CACHED_ACCESS_TOKENS) break;
      this.#accessTokens.delete(key);
    }
  }

  /**
   * The session after a renewal. The new ID token must name the same person
   * (OpenID Connect Core §12.2), whose claims it then updates; if its
   * signature can't be checked because Qeet ID's keys are unreachable, the
   * previous claims are kept. The ID token itself is not kept.
   */
  async #renewed(current: StoredSession, tokens: TokenResponse): Promise<StoredSession> {
    let person = { user: current.user, organizationId: current.organizationId };
    if (typeof tokens.id_token === "string") {
      try {
        const claims = await this.oidc.verifyIdToken(tokens.id_token);
        if (claims.sub !== current.user.id) throw new TypeError("The renewed ID token names another person.");
        person = fromClaims(claims);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "jwks_unavailable")) {
          // The grant can't be trusted: end it rather than keep a session for the wrong person.
          this.#warn("The renewed ID token failed verification, so the session ended.", error);
          if (tokens.refresh_token) await this.#revoke(tokens.refresh_token);
          throw new RenewalRejected("The renewed ID token failed verification.", { cause: error });
        }
      }
    }
    const now = this.#now();
    const refreshToken = tokens.refresh_token ?? null;
    return this.#withLifetime(
      {
        ...current,
        ...person,
        accessTokenExpiresAt: now + tokens.expires_in * 1000,
        // Qeet ID rotates refresh tokens: the old one is spent, so never keep it.
        refreshToken,
        accessToken: refreshToken === null ? tokens.access_token : null,
      },
      now,
    );
  }

  /**
   * The session's end, from `now`: the configured lifetime, rolling forward at
   * every renewal; without a refresh token, no later than the access token.
   */
  #withLifetime(stored: StoredSession, now: number): StoredSession {
    const lifetime = now + this.config.sessionMaxAgeSeconds * 1000;
    return { ...stored, expiresAt: stored.refreshToken === null ? Math.min(lifetime, stored.accessTokenExpiresAt) : lifetime };
  }

  /**
   * Looks up the organisation's name and the person's roles and permissions
   * with the API key, when there is one. A failed lookup keeps what the
   * session had and is tried again after `DIRECTORY_TTL_MS`.
   */
  async #withDirectory(stored: StoredSession): Promise<StoredSession> {
    if (this.config.apiKey === undefined) return stored;
    const checked = { ...stored, directoryCheckedAt: this.#now() };
    const organizationId = stored.organizationId;
    const userId = stored.user.id;
    if (organizationId === null) return checked;
    try {
      const [organization, access] = await Promise.all([
        this.oidc.api.organizations.get(organizationId),
        this.oidc.api.permissions.listEffective(organizationId, userId),
      ]);
      const roles = access.grants.map((grant) => grant.role_name).filter((name): name is string => typeof name === "string" && name !== "");
      return {
        ...checked,
        organizationName: typeof organization.name === "string" && organization.name !== "" ? organization.name : null,
        roles: [...new Set(roles)].sort(),
        permissions: [...new Set(access.permissions)].sort(),
      };
    } catch (error) {
      this.#warn("The organisation's name, roles and permissions couldn't be looked up.", error);
      return checked;
    }
  }

  async #readStored(cookies: ReadonlyMap<string, string>): Promise<StoredSession | undefined> {
    const sealed = readChunked(cookies, this.sessionCookie);
    return sealed === undefined ? undefined : asStoredSession(await unseal(sealed, await this.#allKeys("session")));
  }

  async #write(cookies: ReadonlyMap<string, string>, stored: StoredSession): Promise<string[]> {
    const sealed = await seal(stored, await this.#currentKey("session"));
    return writeChunked(cookies, this.sessionCookie, sealed, {
      maxAge: Math.ceil((stored.expiresAt - this.#now()) / 1000),
      secure: this.config.secureCookies,
    });
  }

  async #revoke(refreshToken: string): Promise<void> {
    try {
      await this.oidc.revoke(refreshToken);
    } catch (error) {
      this.#warn("A refresh token couldn't be revoked; it stays valid at Qeet ID until it expires.", error);
    }
  }

  #signInCookie(state: string): string {
    return `${this.#signInCookiePrefix}${state}`;
  }

  #allKeys(purpose: SealPurpose): Promise<SealingKey[]> {
    let keys = this.#keys.get(purpose);
    if (!keys) {
      keys = deriveKeys(this.config.cookieSecrets, purpose);
      this.#keys.set(purpose, keys);
    }
    return keys;
  }

  async #currentKey(purpose: SealPurpose): Promise<SealingKey> {
    const [current] = await this.#allKeys(purpose);
    if (!current) throw new ConfigurationError(["QEET_ID_COOKIE_SECRET is required."]);
    return current;
  }

  /** `path` (already checked as same-origin) with `?authError=<code>` added. */
  #withAuthError(path: string, code: SignInErrorCode): string {
    const url = new URL(path, this.config.origin);
    url.searchParams.set(AUTH_ERROR_PARAMETER, code);
    return `${url.pathname}${url.search}${url.hash}`;
  }

  #warn(message: string, error: unknown): void {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
    const name = error instanceof Error ? error.name : typeof error;
    // The verifier's reason is fixed text, never the token.
    const reason = error instanceof TokenVerificationError ? { reason: error.message } : {};
    this.#logger.warn?.(message, code === undefined ? { error: name } : { error: name, code, ...reason });
  }
}
