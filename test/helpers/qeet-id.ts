/**
 * A stand-in for Qeet ID, as a `fetch` function: discovery, JWKS, the
 * token endpoint (authorization_code and refresh_token with rotation, reuse
 * detection and RFC 8707 resources, as the server does), revocation, and the
 * management API lookups. Tokens are signed with real keys: ES256, or
 * ML-DSA-65/87 for an application Qeet ID signs with ML-DSA. Nothing leaves
 * the process.
 */

import { encodeBase64Url, utf8 } from "../../src/core/encoding.js";

export const BASE_URL = "https://api.id.qeet.test";
export const ISSUER = "qeet-id";
export const CLIENT_ID = "app_brightleaf_console";
export const CLIENT_SECRET = "cs_test_brightleaf_console_secret";
export const ORIGIN = "https://app.brightleaffoods.in";
export const REDIRECT_URI: string = `${ORIGIN}/auth/callback`;
export const API_KEY = "qk_test_brightleaf";
/** Qeet ID's default audience for an application's access token. */
export const PLATFORM_AUDIENCE = "qeet-id";

export const PERSON: Readonly<Record<"sub" | "organization_id" | "email" | "name" | "picture", string> & { email_verified: boolean }> =
  Object.freeze({
    sub: "0b9a2c7e-5d41-4f1e-9a3b-6c2d8e7f1a90",
    organization_id: "5f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f",
    email: "meera@brightleaffoods.in",
    email_verified: true,
    name: "Meera Iyer",
    picture: "https://cdn.brightleaffoods.in/people/meera.png",
  });

/** What Qeet ID signs an application's tokens with. */
export type SigningAlg = "ES256" | "ML-DSA-65" | "ML-DSA-87";

/** A published signing key. */
export interface SigningKey {
  kid: string;
  alg: SigningAlg;
  keys: CryptoKeyPair;
}

export interface RecordedCall {
  method: string;
  path: string;
  /** The query string's parameters. */
  query: URLSearchParams;
  form?: Record<string, string>;
  headers: Headers;
}

export interface Authorization {
  challenge: string;
  nonce: string;
  redirectUri: string;
  /** The RFC 8707 resource the code carries; "" for none. */
  resource: string;
  used: boolean;
}

export interface RefreshGrant {
  used: boolean;
  revoked: boolean;
  /** The RFC 8707 resource the grant is bound to; "" for none. */
  resource: string;
}

export interface MockQeetIdOptions {
  /** Seconds an access token lives. Default 600, Qeet ID's default. */
  accessTtl?: number;
  /** Whether the application is registered for refresh_token. Default true. */
  refreshTokens?: boolean;
}

/** What a test can change about the stand-in. */
export interface MockQeetIdState {
  accessTtl: number;
  refreshTokens: boolean;
  /** Every request fails as if the network were down. */
  down: boolean;
  /** Only the key sets fail, as if the network were down. */
  keySetsDown: boolean;
  /** The token endpoint answers this OAuth error. */
  tokenError: string | undefined;
  /** The token endpoint answers 503. */
  tokenUnavailable: boolean;
  /** The management API answers 503. */
  managementUnavailable: boolean;
  /** Holds token-endpoint answers until it settles, to test concurrency. */
  tokenGate: Promise<void> | undefined;
  /** Overrides the ID token's claims. */
  idTokenClaims: Record<string, unknown>;
  /** Signs the next ID tokens with another key. */
  wrongKey: CryptoKeyPair | undefined;
  /** What the application's ID and access tokens are signed with. Default ES256. */
  signingAlg: SigningAlg;
  /** Post-quantum signing is on: discovery has `pq_jwks_uri`, and jwks-pq.json serves every key. Default false. */
  postQuantum: boolean;
  /** Kids left out of both key sets: a key not yet published, or retired. */
  unpublished: Set<string>;
  /** The key sets' Cache-Control; undefined sends none. Default `public, max-age=3600`, as Qeet ID sends. */
  keySetCacheControl: string | undefined;
  /** Rewrites the next ID tokens after signing, to forge or tamper with them. */
  tamper: ((idToken: string) => string | Promise<string>) | undefined;
  /** Added to the discovery document. */
  discovery: Record<string, unknown>;
  /** The organisation's registered RFC 8707 resources. */
  resources: Set<string>;
  organizationName: string;
  permissions: string[];
  grants: Array<Record<string, unknown>>;
  allowed: boolean;
}

export interface MockQeetId {
  fetch: typeof fetch;
  state: MockQeetIdState;
  calls: RecordedCall[];
  grants: Map<string, RefreshGrant>;
  signJwt(claims: Record<string, unknown>, signingKeys?: CryptoKeyPair): Promise<string>;
  /** The key Qeet ID signs with for `alg`. */
  signingKey(alg: SigningAlg): Promise<SigningKey>;
  /** Publishes a new ES256 key in jwks.json without signing with it, as Qeet ID does days before a rotation. */
  publishEcKey(): Promise<SigningKey>;
  /** Signs ES256 tokens with `key` from now on. */
  signWithEcKey(key: SigningKey): void;
  idToken(nonce?: string): Promise<string>;
  /** Changes who signs in from now on. */
  setPerson(next: Record<string, unknown>): void;
  /** What Qeet ID's authorize endpoint does for a signed-in person who has consented: the callback URL. */
  authorize(authorizationUrl: string): string;
  /** Calls to `path`, in order. */
  callsTo(path: string): RecordedCall[];
  /** Every token the token endpoint issued, newest last. */
  issued: Array<{ access: string; id: string; refresh: string | undefined }>;
}

export async function createMockQeetId(options: MockQeetIdOptions = {}): Promise<MockQeetId> {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const ecKey: SigningKey = { kid: "test-signing-key", alg: "ES256", keys };
  const ecKeys: SigningKey[] = [ecKey];
  let ecSigner = ecKey;
  // Made on first use, so the ES256 tests run where Web Crypto has no ML-DSA.
  const mlDsaKeys = new Map<SigningAlg, Promise<SigningKey>>();
  const authorizations = new Map<string, Authorization>();
  const grants = new Map<string, RefreshGrant>();
  const calls: RecordedCall[] = [];
  let person: Record<string, unknown> = { ...PERSON };
  let codeCounter = 0;
  let refreshCounter = 0;

  const state: MockQeetIdState = {
    accessTtl: options.accessTtl ?? 600,
    refreshTokens: options.refreshTokens ?? true,
    down: false,
    keySetsDown: false,
    tokenError: undefined,
    tokenUnavailable: false,
    managementUnavailable: false,
    tokenGate: undefined,
    idTokenClaims: {},
    wrongKey: undefined,
    signingAlg: "ES256",
    postQuantum: false,
    unpublished: new Set(),
    keySetCacheControl: "public, max-age=3600",
    tamper: undefined,
    discovery: {},
    resources: new Set(),
    organizationName: "Brightleaf Foods",
    permissions: ["invoice.approve", "invoice.read"],
    grants: [
      { permission: "invoice.approve", granted_by: "role", via: "direct", role_id: "r1", role_name: "Finance approver" },
      { permission: "invoice.read", granted_by: "role", via: "direct", role_id: "r1", role_name: "Finance approver" },
      { permission: "invoice.read", granted_by: "role", via: "group:finance", role_id: "r2", role_name: "Viewer" },
    ],
    allowed: true,
  };

  function signingKey(alg: SigningAlg): Promise<SigningKey> {
    if (alg === "ES256") return Promise.resolve(ecSigner);
    let key = mlDsaKeys.get(alg);
    if (!key) {
      key = (crypto.subtle.generateKey({ name: alg }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>).then((pair) => ({
        kid: `test-${alg.toLowerCase()}-key`,
        alg,
        keys: pair,
      }));
      mlDsaKeys.set(alg, key);
    }
    return key;
  }

  /** Signs with the application's algorithm, or with `signingKeys` under its kid, as a forger would. */
  async function signJwt(claims: Record<string, unknown>, signingKeys?: CryptoKeyPair): Promise<string> {
    const key = await signingKey(state.signingAlg);
    const header = encodeBase64Url(utf8(JSON.stringify({ alg: key.alg, kid: key.kid, typ: "JWT" })));
    const payload = encodeBase64Url(utf8(JSON.stringify(claims)));
    const params = key.alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: key.alg };
    const signature = await crypto.subtle.sign(params, (signingKeys ?? key.keys).privateKey, utf8(`${header}.${payload}`));
    return `${header}.${payload}.${encodeBase64Url(new Uint8Array(signature))}`;
  }

  /** A key set as Qeet ID publishes it: `kty`, the key's members, `use`, `alg` and `kid`. */
  async function keySet(postQuantum: boolean): Promise<Response> {
    const published = postQuantum ? [...ecKeys, await signingKey("ML-DSA-65"), await signingKey("ML-DSA-87")] : [...ecKeys];
    const jwks = [];
    for (const key of published.filter(({ kid }) => !state.unpublished.has(kid))) {
      // An ML-DSA key exports as AKP, its public key in pub (RFC 9964).
      const { kty, crv, x, y, pub } = (await crypto.subtle.exportKey("jwk", key.keys.publicKey)) as JsonWebKey & { pub?: string };
      jwks.push({ kty, ...(kty === "EC" ? { crv, x, y } : { pub }), use: "sig", alg: key.alg, kid: key.kid });
    }
    const cacheControl = state.keySetCacheControl;
    return Response.json({ keys: jwks }, cacheControl === undefined ? {} : { headers: { "cache-control": cacheControl } });
  }

  async function idToken(nonce?: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt(
      {
        iss: ISSUER,
        aud: CLIENT_ID,
        iat: now,
        exp: now + state.accessTtl,
        auth_time: now,
        sid: "9d1c2b3a-0000-4000-8000-000000000001",
        ...person,
        ...(nonce === undefined ? {} : { nonce }),
        ...state.idTokenClaims,
      },
      state.wrongKey,
    );
    return state.tamper ? state.tamper(token) : token;
  }

  /** For a resource, the resource alone is the audience. */
  async function accessToken(resource: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return signJwt({
      iss: ISSUER,
      aud: resource === "" ? PLATFORM_AUDIENCE : resource,
      sub: person.sub,
      user_id: person.sub,
      organization_id: person.organization_id,
      sid: crypto.randomUUID(),
      scope: "openid email profile",
      client_id: CLIENT_ID,
      iat: now,
      nbf: now,
      exp: now + state.accessTtl,
      jti: crypto.randomUUID(),
    });
  }

  function newRefreshToken(resource: string): string | undefined {
    if (!state.refreshTokens) return undefined;
    const token = `rt_${++refreshCounter}_${crypto.randomUUID()}`;
    grants.set(token, { used: false, revoked: false, resource });
    return token;
  }

  const issued: MockQeetId["issued"] = [];

  async function tokenAnswer(resource: string, nonce?: string): Promise<Response> {
    const refresh = newRefreshToken(resource);
    const answer = { access: await accessToken(resource), id: await idToken(nonce), refresh };
    issued.push(answer);
    return Response.json({
      access_token: answer.access,
      id_token: answer.id,
      ...(refresh === undefined ? {} : { refresh_token: refresh }),
      token_type: "Bearer",
      expires_in: state.accessTtl,
      scope: "openid email profile",
    });
  }

  const oauthError = (error: string, status = 400) => Response.json({ error, error_description: error }, { status });

  /** Qeet ID's checkResource: none, or one the organisation registered. */
  const unregistered = (resource: string) => resource !== "" && !state.resources.has(resource);

  async function tokenEndpoint(form: Record<string, string>): Promise<Response> {
    if (state.tokenGate) await state.tokenGate;
    if (state.tokenUnavailable) return Response.json({ error: { code: "server.unavailable", message: "Down" } }, { status: 503 });
    if (state.tokenError) return oauthError(state.tokenError);
    if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET) return oauthError("invalid_client", 401);
    if (form.grant_type === "authorization_code") {
      const authorization = authorizations.get(form.code ?? "");
      if (!authorization || authorization.used) return oauthError("invalid_grant");
      authorization.used = true;
      if (authorization.redirectUri !== form.redirect_uri) return oauthError("invalid_grant");
      const digest = encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(form.code_verifier ?? ""))));
      if (digest !== authorization.challenge) return oauthError("invalid_grant");
      // The code's resource wins; the token request may only name the same one.
      const requested = form.resource ?? "";
      if (authorization.resource !== "" && requested !== "" && requested !== authorization.resource) return oauthError("invalid_target");
      const resource = authorization.resource || requested;
      if (unregistered(resource)) return oauthError("invalid_target");
      return tokenAnswer(resource, authorization.nonce || undefined);
    }
    if (form.grant_type === "refresh_token") {
      const grant = grants.get(form.refresh_token ?? "");
      if (!grant || grant.revoked) return oauthError("invalid_grant");
      if (grant.used) {
        // Reuse: Qeet ID assumes theft and ends every token of the grant.
        for (const other of grants.values()) other.revoked = true;
        return oauthError("invalid_grant");
      }
      // A refresh may name only the bound resource; none carries it forward.
      const requested = form.resource ?? "";
      if (requested !== "" && requested !== grant.resource) return oauthError("invalid_target");
      if (unregistered(grant.resource)) return oauthError("invalid_target");
      grant.used = true;
      return tokenAnswer(grant.resource);
    }
    return oauthError("unsupported_grant_type");
  }

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const call: RecordedCall = { method: request.method, path: url.pathname, query: url.searchParams, headers: request.headers };
    if ((request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) {
      call.form = Object.fromEntries(new URLSearchParams(await request.text()));
    }
    calls.push(call);
    if (state.down || (state.keySetsDown && url.pathname.startsWith("/.well-known/jwks"))) throw new TypeError("fetch failed");
    if (url.origin !== BASE_URL) return new Response("not found", { status: 404 });
    const managementAuthorized = request.headers.get("authorization") === `ApiKey ${API_KEY}`;

    if (request.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${BASE_URL}/v1/oauth/authorize`,
        token_endpoint: `${BASE_URL}/v1/oauth/token`,
        userinfo_endpoint: `${BASE_URL}/v1/oauth/userinfo`,
        jwks_uri: `${BASE_URL}/.well-known/jwks.json`,
        revocation_endpoint: `${BASE_URL}/oauth/revoke`,
        end_session_endpoint: `${BASE_URL}/v1/oauth/logout`,
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        ...(state.postQuantum ? { pq_jwks_uri: `${BASE_URL}/.well-known/jwks-pq.json` } : {}),
        ...state.discovery,
      });
    }
    // jwks.json holds EC and RSA keys only; jwks-pq.json every key, and only with post-quantum on.
    if (request.method === "GET" && url.pathname === "/.well-known/jwks.json") return keySet(false);
    if (request.method === "GET" && url.pathname === "/.well-known/jwks-pq.json" && state.postQuantum) return keySet(true);
    if (request.method === "POST" && url.pathname === "/v1/oauth/token") return tokenEndpoint(call.form ?? {});
    if (request.method === "POST" && url.pathname === "/oauth/revoke") {
      const grant = grants.get(call.form?.token ?? "");
      if (grant) grant.revoked = true;
      return new Response(null, { status: 200 });
    }
    if (url.pathname.startsWith("/v1/") && !managementAuthorized) {
      return Response.json({ error: { code: "auth.unauthorized", message: "No API key." } }, { status: 401 });
    }
    if (state.managementUnavailable) return Response.json({ error: { code: "server.unavailable", message: "Down" } }, { status: 503 });
    if (request.method === "GET" && url.pathname === `/v1/organizations/${person.organization_id}`) {
      return Response.json({ id: person.organization_id, name: state.organizationName, slug: "brightleaf", status: "active" });
    }
    if (request.method === "GET" && url.pathname === `/v1/users/${person.sub}/organizations/${person.organization_id}/permissions`) {
      return Response.json({ permissions: state.permissions, grants: state.grants });
    }
    if (request.method === "GET" && url.pathname === "/v1/check") {
      return Response.json({ allowed: state.allowed && url.searchParams.get("permission") === "invoice.approve" });
    }
    return new Response("not found", { status: 404 });
  };

  return {
    fetch: fetchImpl as typeof fetch,
    state,
    calls,
    grants,
    signJwt,
    signingKey,
    async publishEcKey() {
      const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const key: SigningKey = { kid: `test-signing-key-${ecKeys.length + 1}`, alg: "ES256", keys: pair };
      ecKeys.push(key);
      return key;
    },
    signWithEcKey(key) {
      ecSigner = key;
    },
    idToken,
    setPerson(next) {
      person = { ...next };
    },
    authorize(authorizationUrl) {
      const url = new URL(authorizationUrl);
      const params = url.searchParams;
      if (`${url.origin}${url.pathname}` !== `${BASE_URL}/v1/oauth/authorize`) throw new Error(`Not the authorize endpoint: ${url}`);
      if (params.get("client_id") !== CLIENT_ID || params.get("response_type") !== "code") throw new Error("Bad authorization request");
      if (params.get("code_challenge_method") !== "S256" || (params.get("code_challenge") ?? "").length !== 43) throw new Error("No PKCE");
      const code = `ac_${++codeCounter}`;
      const resource = params.get("resource") ?? "";
      const callback = new URL(params.get("redirect_uri") ?? "");
      if (unregistered(resource)) {
        // Qeet ID refuses an unregistered resource at authorize, back at the redirect URI.
        callback.searchParams.set("error", "invalid_target");
      } else {
        authorizations.set(code, {
          challenge: params.get("code_challenge") ?? "",
          nonce: params.get("nonce") ?? "",
          redirectUri: params.get("redirect_uri") ?? "",
          resource,
          used: false,
        });
        callback.searchParams.set("code", code);
      }
      callback.searchParams.set("state", params.get("state") ?? "");
      callback.searchParams.set("iss", ISSUER);
      return callback.toString();
    },
    issued,
    callsTo(path) {
      return calls.filter((call) => call.path === path);
    },
  };
}

/** A browser's cookie jar, enough for these tests: name=value, Max-Age=0 deletes. */
export class CookieJar {
  readonly cookies: Map<string, string> = new Map();
  /** Every Set-Cookie value seen, for checking attributes. */
  readonly setCookies: string[] = [];

  apply(setCookies: readonly string[]): this {
    for (const header of setCookies) {
      this.setCookies.push(header);
      const [pair = ""] = header.split(";");
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (/;\s*Max-Age=0(;|$)/.test(header)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return this;
  }

  applyResponse(response: Response): this {
    return this.apply(response.headers.getSetCookie());
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  request(url: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) headers.set("cookie", this.header());
    return new Request(new URL(url, ORIGIN), { ...init, headers });
  }
}

/** The environment of a configured app. */
export function testEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    QEET_ID_BASE_URL: BASE_URL,
    QEET_ID_CLIENT_ID: CLIENT_ID,
    QEET_ID_CLIENT_SECRET: CLIENT_SECRET,
    QEET_ID_REDIRECT_URI: REDIRECT_URI,
    QEET_ID_COOKIE_SECRET: "k1-0123456789abcdefghijklmnopqrstuvwxyz",
    ...overrides,
  };
}
