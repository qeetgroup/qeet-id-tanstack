import { afterEach, describe, expect, it, vi } from "vitest";
import { QeetIDAuth } from "../../src/core/auth.js";
import { loadConfig } from "../../src/core/config.js";
import { deriveKeys, seal } from "../../src/core/crypto.js";
import { decodeBase64Url, encodeBase64Url, utf8 } from "../../src/core/encoding.js";
import { ConfigurationError, NotSignedInError, SessionUnavailableError } from "../../src/core/errors.js";
import {
  API_KEY,
  BASE_URL,
  CLIENT_ID,
  CLIENT_SECRET,
  CookieJar,
  ISSUER,
  type MockQeetIdOptions,
  ORIGIN,
  PERSON,
  PLATFORM_AUDIENCE,
  REDIRECT_URI,
  createMockQeetId,
  testEnv,
} from "../helpers/qeet-id.js";

const MINUTE = 60 * 1000;

function headerOf(token: string | undefined): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(token?.split(".")[0] ?? ""))) as Record<string, unknown>;
}

function payloadOf(token: string | null | undefined): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(token?.split(".")[1] ?? ""))) as Record<string, unknown>;
}

function signatureOf(token: string): Uint8Array<ArrayBuffer> {
  return decodeBase64Url(token.split(".")[2] ?? "") ?? new Uint8Array();
}

/** `token` with header members replaced, its payload and signature kept, as a forger would. */
function withHeader(token: string, members: Record<string, unknown>): string {
  const [, payload, signature] = token.split(".");
  return `${encodeBase64Url(utf8(JSON.stringify({ ...headerOf(token), ...members })))}.${payload}.${signature}`;
}

/** `token` re-signed with HS256, keyed with the published public key: the classic algorithm confusion. */
async function hmacForgery(token: string, publicKey: CryptoKey): Promise<string> {
  const header = encodeBase64Url(utf8(JSON.stringify({ ...headerOf(token), alg: "HS256" })));
  const signingInput = `${header}.${token.split(".")[1]}`;
  const secret = utf8(JSON.stringify(await crypto.subtle.exportKey("jwk", publicKey)));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${signingInput}.${encodeBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(signingInput))))}`;
}

async function setup(options: { env?: Record<string, string | undefined>; mock?: MockQeetIdOptions } = {}) {
  const mock = await createMockQeetId(options.mock);
  let offset = 0;
  const warnings: Array<[string, unknown]> = [];
  const auth = new QeetIDAuth(loadConfig(testEnv(options.env)), {
    fetch: mock.fetch,
    now: () => Date.now() + offset,
    logger: { warn: (message, context) => warnings.push([message, context]) },
  });
  const jar = new CookieJar();
  async function signIn(returnTo: unknown = "/invoices") {
    const start = await auth.startSignIn(returnTo);
    jar.apply(start.cookies);
    const done = await auth.finishSignIn(jar.request(mock.authorize(start.location)));
    jar.apply(done.cookies);
    return done;
  }
  return {
    mock,
    auth,
    jar,
    warnings,
    signIn,
    advance(ms: number) {
      offset += ms;
    },
  };
}

describe("signing in", () => {
  it("sends the browser to Qeet ID with PKCE S256, state and nonce", async () => {
    const { auth } = await setup();
    const { location, cookies } = await auth.startSignIn("/invoices?status=due");
    const url = new URL(location);
    expect(`${url.origin}${url.pathname}`).toBe(`${BASE_URL}/v1/oauth/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope: "openid email profile",
      code_challenge_method: "S256",
    });
    expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("nonce")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.has("client_secret")).toBe(false);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(
      new RegExp(`^__Host-qeet-id-signin\\.${url.searchParams.get("state")}=[^;]+; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$`),
    );
    // Nothing readable in the sign-in cookie.
    expect(cookies[0]).not.toContain(url.searchParams.get("nonce"));
  });

  it("completes at the callback and returns to the saved path", async () => {
    const { mock, jar, signIn, auth } = await setup();
    const done = await signIn("/invoices?status=due#top");
    expect(done.location).toBe("/invoices?status=due#top");
    expect([...jar.cookies.keys()]).toEqual(["__Host-qeet-id-session"]);
    expect(jar.setCookies.at(-2)).toMatch(/^__Host-qeet-id-signin\.[^=]+=; Path=\/; Max-Age=0/);
    expect(jar.setCookies.at(-1)).toMatch(/^__Host-qeet-id-session=[^;]+; Path=\/; Max-Age=604800; HttpOnly; SameSite=Lax; Secure$/);

    const [exchange] = mock.callsTo("/v1/oauth/token");
    expect(exchange?.form).toMatchObject({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: REDIRECT_URI,
    });
    expect(exchange?.form?.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const { session } = await auth.loadSession(jar.request("/"));
    expect(session).toEqual({
      user: { id: PERSON.sub, email: PERSON.email, emailVerified: true, name: PERSON.name, picture: PERSON.picture },
      organization: { id: PERSON.organization_id, name: null },
      roles: [],
      permissions: [],
      expiresAt: expect.any(String),
    });
    expect(Date.parse(session!.expiresAt) - Date.now()).toBeGreaterThan(6 * 24 * 60 * MINUTE);
    const { accessToken } = await auth.getAccessToken(jar.request("/"));
    expect(accessToken).toBe(mock.issued[0]?.access);
    // The session cookie holds no token in the clear.
    expect(jar.header()).not.toContain(accessToken!.slice(0, 40));
  });

  it("keeps a picture link, but not a whole image, so the cookie stays small", async () => {
    const { mock, jar, signIn, auth } = await setup();
    mock.setPerson({ ...PERSON, picture: `data:image/png;base64,${"A".repeat(10_000)}` });
    await signIn();
    const { session } = await auth.loadSession(jar.request("/"));
    expect(session?.user.picture).toBeNull();
    expect(jar.header().length).toBeLessThan(8_000);
  });

  it("maps missing claims to null, as the contract says", async () => {
    const { mock, jar, signIn, auth } = await setup();
    mock.setPerson({ sub: PERSON.sub, organization_id: PERSON.organization_id });
    await signIn();
    const { session } = await auth.loadSession(jar.request("/"));
    expect(session?.user).toEqual({ id: PERSON.sub, email: null, emailVerified: false, name: null, picture: null });
  });

  it.each([
    "https://evil.example/",
    "//evil.example/",
    "/\\evil.example",
    "javascript:alert(1)",
    "https://user:pass@app.brightleaffoods.in/",
    "",
    null,
    42,
  ])("returns to / for an unsafe returnTo (%s)", async (returnTo) => {
    const { signIn } = await setup();
    expect((await signIn(returnTo)).location).toBe("/");
  });

  it("accepts a same-origin absolute URL as a return path", async () => {
    const { signIn } = await setup();
    expect((await signIn(`${ORIGIN}/reports?q=1`)).location).toBe("/reports?q=1");
  });

  it("lets sign-ins in two tabs both complete", async () => {
    const { mock, auth, jar } = await setup();
    const first = await auth.startSignIn("/first");
    const second = await auth.startSignIn("/second");
    jar.apply(first.cookies).apply(second.cookies);
    const firstDone = await auth.finishSignIn(jar.request(mock.authorize(first.location)));
    const secondDone = await auth.finishSignIn(jar.request(mock.authorize(second.location)));
    expect(firstDone.location).toBe("/first");
    expect(secondDone.location).toBe("/second");
  });

  it("refuses a callback this browser didn't start", async () => {
    const { mock, auth, jar } = await setup();
    const start = await auth.startSignIn("/invoices");
    const callback = mock.authorize(start.location);
    // No sign-in cookie: another browser's callback.
    expect((await auth.finishSignIn(jar.request(callback))).location).toBe("/?authError=invalid_state");
    // A sign-in cookie, but the state is another one.
    jar.apply(start.cookies);
    const forged = new URL(callback);
    forged.searchParams.set("state", "A".repeat(43));
    expect((await auth.finishSignIn(jar.request(forged.toString()))).location).toBe("/?authError=invalid_state");
    forged.searchParams.set("state", "not a state");
    expect((await auth.finishSignIn(jar.request(forged.toString()))).location).toBe("/?authError=invalid_state");
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(0);
  });

  it("refuses a sign-in that took longer than ten minutes", async () => {
    const { mock, auth, jar, advance } = await setup();
    const start = await auth.startSignIn("/invoices");
    jar.apply(start.cookies);
    advance(11 * MINUTE);
    const done = await auth.finishSignIn(jar.request(mock.authorize(start.location)));
    expect(done.location).toBe("/invoices?authError=invalid_state");
    expect(done.cookies[0]).toMatch(/Max-Age=0/);
  });

  it("passes Qeet ID's error on to the return path", async () => {
    const { auth, jar } = await setup();
    const start = await auth.startSignIn("/invoices?status=due");
    jar.apply(start.cookies);
    const state = new URL(start.location).searchParams.get("state");
    const denied = await auth.finishSignIn(jar.request(`/auth/callback?error=access_denied&state=${state}&iss=${ISSUER}`));
    expect(denied.location).toBe("/invoices?status=due&authError=access_denied");
    const odd = await auth.finishSignIn(jar.request(`/auth/callback?error=%3Cscript%3E&state=${state}&iss=${ISSUER}`));
    expect(odd.location).toBe("/invoices?status=due&authError=server_error");
  });

  it("checks the issuer of an error answer too (RFC 9207 §2.4)", async () => {
    const { auth, jar } = await setup();
    const start = await auth.startSignIn("/invoices");
    jar.apply(start.cookies);
    const state = new URL(start.location).searchParams.get("state");
    const forged = await auth.finishSignIn(jar.request(`/auth/callback?error=access_denied&state=${state}&iss=https%3A%2F%2Fevil.example`));
    expect(forged.location).toBe("/invoices?authError=invalid_state");
  });

  it("refuses an answer from another issuer (RFC 9207)", async () => {
    const { mock, auth, jar } = await setup();
    for (const iss of ["https://evil.example", null]) {
      const start = await auth.startSignIn("/invoices");
      jar.apply(start.cookies);
      const callback = new URL(mock.authorize(start.location));
      if (iss === null) callback.searchParams.delete("iss");
      else callback.searchParams.set("iss", iss);
      expect((await auth.finishSignIn(jar.request(callback.toString()))).location).toBe("/invoices?authError=invalid_state");
    }
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(0);
  });

  it("refuses an ID token whose nonce isn't this sign-in's", async () => {
    const { mock, signIn, jar } = await setup();
    mock.state.idTokenClaims = { nonce: "another-nonce" };
    expect((await signIn()).location).toBe("/invoices?authError=invalid_state");
    expect(jar.cookies.has("__Host-qeet-id-session")).toBe(false);
  });

  it.each([
    [
      "signed with another key",
      async (mock: Awaited<ReturnType<typeof createMockQeetId>>) => {
        mock.state.wrongKey = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
          "sign",
          "verify",
        ])) as CryptoKeyPair;
      },
    ],
    [
      "for another application",
      async (mock: Awaited<ReturnType<typeof createMockQeetId>>) => {
        mock.state.idTokenClaims = { aud: "app_someone_else" };
      },
    ],
    [
      "from another issuer",
      async (mock: Awaited<ReturnType<typeof createMockQeetId>>) => {
        mock.state.idTokenClaims = { iss: "https://evil.example" };
      },
    ],
    [
      "already expired",
      async (mock: Awaited<ReturnType<typeof createMockQeetId>>) => {
        mock.state.idTokenClaims = { exp: Math.floor(Date.now() / 1000) - 3600 };
      },
    ],
  ])("refuses an ID token %s", async (_, arrange) => {
    const { mock, signIn, jar } = await setup();
    await arrange(mock);
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(jar.cookies.has("__Host-qeet-id-session")).toBe(false);
  });

  it("redeems a code once: a replayed callback fails", async () => {
    const { mock, auth, jar } = await setup();
    const start = await auth.startSignIn("/invoices");
    jar.apply(start.cookies);
    const callback = mock.authorize(start.location);
    const replay = jar.request(callback);
    jar.apply((await auth.finishSignIn(jar.request(callback))).cookies);
    // The sign-in cookie is gone, so the replay is refused before Qeet ID is asked.
    expect((await auth.finishSignIn(jar.request(callback))).location).toBe("/?authError=invalid_state");
    // Even with the old cookie, Qeet ID refuses a spent code.
    expect((await auth.finishSignIn(replay)).location).toBe("/invoices?authError=session_unavailable");
  });

  it("reports a code Qeet ID won't exchange", async () => {
    const { mock, signIn, warnings } = await setup();
    mock.state.tokenError = "invalid_grant";
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(warnings[0]?.[1]).toEqual({ error: "OAuthError", code: "invalid_grant" });
  });

  it("returns with temporarily_unavailable when Qeet ID can't be reached", async () => {
    const { mock, auth } = await setup();
    mock.state.down = true;
    expect(await auth.startSignIn("/invoices")).toEqual({ location: "/invoices?authError=temporarily_unavailable", cookies: [] });
  });

  it("revokes the session this browser held before", async () => {
    const { mock, signIn, jar } = await setup();
    await signIn();
    const firstSessionCookie = jar.cookies.get("__Host-qeet-id-session");
    const [firstGrant] = [...mock.grants.keys()];
    await signIn();
    expect(jar.cookies.get("__Host-qeet-id-session")).not.toBe(firstSessionCookie);
    expect(mock.callsTo("/oauth/revoke").map((call) => call.form?.token)).toEqual([firstGrant]);
  });

  it("drops the __Host- prefix and Secure on plain http for local development", async () => {
    const { auth } = await setup({ env: { QEET_ID_REDIRECT_URI: "http://localhost:3000/auth/callback" } });
    const { cookies } = await auth.startSignIn("/");
    expect(cookies[0]).toMatch(/^qeet-id-signin\./);
    expect(cookies[0]).not.toMatch(/Secure/);
    expect(auth.sessionCookie).toBe("qeet-id-session");
  });
});

describe("the session", () => {
  it("is null without a cookie, and a tampered cookie is cleared", async () => {
    const { auth, jar, signIn } = await setup();
    expect(await auth.loadSession(jar.request("/"))).toEqual({ session: null, cookies: [] });
    await signIn();
    const sealed = jar.cookies.get("__Host-qeet-id-session")!;
    jar.cookies.set("__Host-qeet-id-session", `${sealed.slice(0, -4)}AAAA`);
    const loaded = await auth.loadSession(jar.request("/"));
    expect(loaded.session).toBeNull();
    expect(loaded.cookies).toEqual(["__Host-qeet-id-session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure"]);
  });

  it("is read once per request", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    advance(9.5 * MINUTE);
    const request = jar.request("/");
    const [a, b] = await Promise.all([auth.loadSession(request), auth.loadSession(request)]);
    expect(a).toBe(b);
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(2);
  });

  it("renews the access token in its last minute, and rolls the session forward", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    const before = await auth.loadSession(jar.request("/"));
    expect(before.cookies).toEqual([]);
    advance(9.5 * MINUTE);
    const request = jar.request("/");
    const renewed = await auth.loadSession(request);
    expect(renewed.session?.user.id).toBe(PERSON.sub);
    expect((await auth.getAccessToken(request)).accessToken).toBe(mock.issued[1]?.access);
    expect(renewed.cookies).toHaveLength(1);
    expect(Date.parse(renewed.session!.expiresAt)).toBeGreaterThan(Date.parse(before.session!.expiresAt));
    const refresh = mock.callsTo("/v1/oauth/token")[1];
    expect(refresh?.form).toMatchObject({ grant_type: "refresh_token", client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    jar.apply(renewed.cookies);
    expect((await auth.loadSession(jar.request("/"))).cookies).toEqual([]);
  });

  it("renews once for every request carrying the old refresh token, so Qeet ID never sees it twice", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    advance(9.5 * MINUTE);
    let release!: () => void;
    mock.state.tokenGate = new Promise((resolve) => {
      release = resolve;
    });
    const requests = ["/a", "/b", "/c"].map((path) => jar.request(path));
    const parallel = requests.map((request) => auth.getAccessToken(request));
    release();
    const results = await Promise.all(parallel);
    mock.state.tokenGate = undefined;
    // A request that left the browser before the new cookie arrived, a little later.
    advance(20 * 1000);
    const late = await auth.getAccessToken(jar.request("/d"));
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(2);
    const tokens = new Set([...results, late].map((result) => result.accessToken));
    expect([...tokens]).toEqual([mock.issued[1]?.access]);
    expect([...mock.grants.values()].some((grant) => grant.revoked)).toBe(false);
  });

  it("ends when Qeet ID refuses the renewal", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    for (const grant of mock.grants.values()) grant.revoked = true;
    advance(9.5 * MINUTE);
    const loaded = await auth.loadSession(jar.request("/"));
    expect(loaded.session).toBeNull();
    expect(loaded.cookies[0]).toMatch(/^__Host-qeet-id-session=; .*Max-Age=0/);
  });

  it("keeps a session whose access token still works when Qeet ID can't renew it yet", async () => {
    const { auth, jar, signIn, advance, mock, warnings } = await setup();
    await signIn();
    advance(9.5 * MINUTE);
    mock.state.tokenUnavailable = true;
    const loaded = await auth.loadSession(jar.request("/"));
    expect(loaded.session?.user.id).toBe(PERSON.sub);
    expect(loaded.cookies).toEqual([]);
    expect(warnings.at(-1)?.[0]).toMatch(/couldn't be renewed yet/);
    mock.state.tokenUnavailable = false;
    expect((await auth.loadSession(jar.request("/"))).cookies).toHaveLength(1);
  });

  it("throws SessionUnavailableError when the access token has expired and Qeet ID can't be reached", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    advance(11 * MINUTE);
    mock.state.down = true;
    await expect(auth.loadSession(jar.request("/"))).rejects.toBeInstanceOf(SessionUnavailableError);
  });

  it("ends with the access token when the application gets no refresh token", async () => {
    const { auth, jar, signIn, advance } = await setup({ mock: { refreshTokens: false } });
    await signIn();
    const { session } = await auth.loadSession(jar.request("/"));
    expect(Date.parse(session!.expiresAt) - Date.now()).toBeLessThanOrEqual(10 * MINUTE);
    advance(9.5 * MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session).not.toBeNull();
    advance(MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session).toBeNull();
  });

  it("never keeps a spent refresh token: a renewal without a new one ends with the access token", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    advance(9.5 * 60 * 1000);
    mock.state.refreshTokens = false;
    const renewed = await auth.loadSession(jar.request("/"));
    jar.apply(renewed.cookies);
    expect(Date.parse(renewed.session!.expiresAt)).toBeLessThanOrEqual(Date.now() + 9.5 * MINUTE + 10 * MINUTE);
    advance(9.5 * MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session).not.toBeNull();
    advance(MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session).toBeNull();
    // The spent refresh token was never sent again.
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(2);
  });

  it("ends after QEET_ID_SESSION_MAX_AGE without a renewal", async () => {
    const { auth, jar, signIn, advance } = await setup({ env: { QEET_ID_SESSION_MAX_AGE: "300" }, mock: { accessTtl: 3600 } });
    await signIn();
    advance(4 * MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session).not.toBeNull();
    advance(2 * MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session).toBeNull();
  });

  it("ends, and revokes the new grant, when a renewal names another person", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    mock.setPerson({ ...PERSON, sub: "11111111-2222-4333-8444-555555555555" });
    advance(9.5 * MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session).toBeNull();
    expect(mock.callsTo("/oauth/revoke")).toHaveLength(1);
  });

  it("doesn't spend the refresh token when discovery can't be read at renewal", async () => {
    const { auth, jar, signIn, mock } = await setup();
    await signIn();
    const realFetch = mock.fetch;
    const noDiscovery: typeof fetch = async (input, init) => {
      if (new Request(input, init).url.endsWith("/openid-configuration")) throw new TypeError("fetch failed");
      return realFetch(input, init);
    };
    const warnings: unknown[] = [];
    const cold = new QeetIDAuth(auth.config, {
      fetch: noDiscovery,
      now: () => Date.now() + 9.5 * MINUTE,
      logger: { warn: (m) => warnings.push(m) },
    });
    expect((await cold.loadSession(jar.request("/"))).session?.user.id).toBe(PERSON.sub);
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(1);
    expect([...mock.grants.values()].every((grant) => !grant.used && !grant.revoked)).toBe(true);
    expect(warnings).toEqual([expect.stringMatching(/couldn't be renewed yet/)]);
  });

  it("updates the person's claims from the renewed ID token", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    mock.setPerson({ ...PERSON, name: "Meera Iyer-Rao" });
    advance(9.5 * MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session?.user.name).toBe("Meera Iyer-Rao");
  });

  it("keeps the person's claims when Qeet ID's keys can't be fetched at renewal", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    mock.setPerson({ ...PERSON, name: "Meera Iyer-Rao" });
    advance(9.5 * MINUTE);
    // The verifier has the keys cached; a token naming an unknown key makes it fetch again, and that fails.
    const realFetch = mock.fetch;
    const failingJwks: typeof fetch = async (input, init) => {
      if (new Request(input, init).url.endsWith("/.well-known/jwks.json")) throw new TypeError("fetch failed");
      return realFetch(input, init);
    };
    const auth2 = new QeetIDAuth(auth.config, { fetch: failingJwks, now: () => Date.now() + 9.5 * MINUTE, logger: {} });
    const request = jar.request("/");
    const renewed = await auth2.loadSession(request);
    expect(renewed.session?.user).toMatchObject({ id: PERSON.sub, name: PERSON.name });
    expect((await auth2.getAccessToken(request)).accessToken).toBe(mock.issued[1]?.access);
  });
});

describe("post-quantum ID tokens", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["ML-DSA-65", "ML-DSA-87"] as const)("verify when signed with %s, at sign-in and at renewal", async (alg) => {
    const { auth, jar, mock, signIn, advance, warnings } = await setup();
    mock.state.postQuantum = true;
    mock.state.signingAlg = alg;
    expect((await signIn()).location).toBe("/invoices");
    const before = await auth.loadSession(jar.request("/"));
    expect(before.session?.user.id).toBe(PERSON.sub);
    expect(headerOf(mock.issued[0]?.id)).toMatchObject({ alg, kid: (await mock.signingKey(alg)).kid });
    advance(9.5 * MINUTE);
    const renewed = await auth.loadSession(jar.request("/"));
    expect(renewed.session?.user.id).toBe(PERSON.sub);
    expect(mock.issued).toHaveLength(2);
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("read pq_jwks_uri beside jwks_uri when discovery has it; ES256 still verifies", async () => {
    const { mock, signIn } = await setup();
    mock.state.postQuantum = true;
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(1);
    expect(mock.callsTo("/.well-known/jwks.json")).toHaveLength(1);
  });

  it("aren't needed with post-quantum off: ES256 against jwks.json, without a warning", async () => {
    const { mock, signIn, warnings } = await setup();
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/jwks.json")).toHaveLength(1);
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(0);
    expect(warnings).toEqual([]);
  });

  it("are refused without pq_jwks_uri: their keys are never in jwks.json", async () => {
    const { mock, signIn, warnings } = await setup();
    mock.state.signingAlg = "ML-DSA-65";
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(warnings[0]?.[1]).toMatchObject({ error: "TokenVerificationError", code: "unsupported_algorithm" });
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(0);
  });

  it("leave ES256 working when jwks-pq.json answers 404, post-quantum just turned off", async () => {
    const { mock, signIn, warnings } = await setup();
    mock.state.discovery = { pq_jwks_uri: `${BASE_URL}/.well-known/jwks-pq.json` };
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["on another origin than jwks_uri", "https://keys.evil.example/.well-known/jwks-pq.json"],
    ["over plain http", `${BASE_URL.replace("https:", "http:")}/.well-known/jwks-pq.json`],
  ])("refuse to verify with a pq_jwks_uri %s", async (_, pqJwksUri) => {
    const { mock, signIn, jar, warnings } = await setup();
    mock.state.postQuantum = true;
    mock.state.discovery = { pq_jwks_uri: pqJwksUri };
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(jar.cookies.has("__Host-qeet-id-session")).toBe(false);
    expect(mock.calls.some((call) => call.path.startsWith("/.well-known/jwks"))).toBe(false);
    expect(warnings).toEqual([
      [
        "The sign-in couldn't be completed.",
        {
          error: "TokenVerificationError",
          code: "jwks_unavailable",
          reason: "Qeet ID's pq_jwks_uri isn't an https URL on jwks_uri's origin.",
        },
      ],
    ]);
  });

  it("follow post-quantum being turned on, then off, at the next discovery", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mock, signIn, warnings } = await setup();
    await signIn();
    mock.state.postQuantum = true;
    mock.state.signingAlg = "ML-DSA-87";
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(1);
    mock.state.postQuantum = false;
    mock.state.signingAlg = "ES256";
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(1);
    expect(mock.callsTo("/.well-known/jwks.json")).toHaveLength(3);
    expect(warnings).toEqual([]);
  });

  it("verify a key published after the keys were fetched: an unknown kid fetches them once more", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mock, signIn } = await setup();
    mock.state.postQuantum = true;
    mock.state.unpublished.add((await mock.signingKey("ML-DSA-65")).kid);
    await signIn();
    mock.state.unpublished.clear();
    mock.state.signingAlg = "ML-DSA-65";
    vi.setSystemTime(Date.now() + MINUTE);
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(2);
  });

  it("stop verifying a key retired early once the cache window ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mock, signIn, warnings } = await setup();
    mock.state.postQuantum = true;
    mock.state.signingAlg = "ML-DSA-65";
    await signIn();
    mock.state.unpublished.add((await mock.signingKey("ML-DSA-65")).kid);
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(warnings.at(-1)?.[1]).toMatchObject({ code: "unknown_key" });
  });

  it("refuse an unknown kid after one refresh, and refresh again only after a pause", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mock, signIn, warnings } = await setup();
    mock.state.postQuantum = true;
    await signIn();
    vi.setSystemTime(Date.now() + MINUTE);
    mock.state.tamper = (token) => withHeader(token, { kid: "kid-nobody-published" });
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(warnings.at(-1)?.[1]).toMatchObject({ code: "unknown_key" });
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(2);
    // Made-up kids straight after can't make it fetch again.
    mock.state.tamper = (token) => withHeader(token, { kid: "another-made-up-kid" });
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(2);
    vi.setSystemTime(Date.now() + MINUTE);
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(3);
  });

  it("cache the keys for the key set's max-age, and discovery too, never more than an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mock, signIn } = await setup();
    mock.state.postQuantum = true;
    mock.state.signingAlg = "ML-DSA-65";
    mock.state.keySetCacheControl = "max-age=86400";
    await signIn();
    vi.setSystemTime(Date.now() + 30 * MINUTE);
    await signIn();
    expect(mock.callsTo("/.well-known/openid-configuration")).toHaveLength(1);
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(1);
    vi.setSystemTime(Date.now() + 31 * MINUTE);
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/openid-configuration")).toHaveLength(2);
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(2);
  });

  it("cache the keys for five minutes when the key set names no max-age", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mock, signIn } = await setup();
    mock.state.postQuantum = true;
    mock.state.signingAlg = "ML-DSA-87";
    mock.state.keySetCacheControl = undefined;
    await signIn();
    vi.setSystemTime(Date.now() + 4 * MINUTE);
    await signIn();
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(2);
  });

  it.each(["max-age=0", "no-store"])("cache the keys for at least 30 seconds, even with %s", async (cacheControl) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mock, signIn } = await setup();
    mock.state.postQuantum = true;
    mock.state.signingAlg = "ML-DSA-65";
    mock.state.keySetCacheControl = cacheControl;
    await signIn();
    vi.setSystemTime(Date.now() + 20 * 1000);
    await signIn();
    await signIn();
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(1);
    vi.setSystemTime(Date.now() + 11 * 1000);
    expect((await signIn()).location).toBe("/invoices");
    expect(mock.callsTo("/.well-known/jwks-pq.json")).toHaveLength(2);
  });

  it("stop using keys an hour after they were fetched, when they can't be fetched again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mock, signIn, warnings } = await setup();
    mock.state.postQuantum = true;
    mock.state.signingAlg = "ML-DSA-65";
    mock.state.keySetCacheControl = "max-age=600";
    await signIn();
    mock.state.keySetsDown = true;
    // Past max-age, the held keys still verify while the key sets can't be fetched.
    vi.setSystemTime(Date.now() + 30 * MINUTE);
    expect((await signIn()).location).toBe("/invoices");
    vi.setSystemTime(Date.now() + 31 * MINUTE);
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(warnings.at(-1)?.[1]).toMatchObject({ code: "jwks_unavailable" });
  });

  it.each([
    ["none", async (token: string) => `${withHeader(token, { alg: "none" }).split(".").slice(0, 2).join(".")}.`],
    ["HS256 keyed with the public key", hmacForgery],
    ["ML-DSA-87 on the ML-DSA-65 key", async (token: string) => withHeader(token, { alg: "ML-DSA-87" })],
    ["ES256 on the ML-DSA-65 key", async (token: string) => withHeader(token, { alg: "ES256" })],
  ])("refuse a wrong algorithm: %s", async (_, forge) => {
    const { mock, signIn, jar, warnings } = await setup();
    mock.state.postQuantum = true;
    mock.state.signingAlg = "ML-DSA-65";
    const { publicKey } = (await mock.signingKey("ML-DSA-65")).keys;
    mock.state.tamper = (token) => forge(token, publicKey);
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(jar.cookies.has("__Host-qeet-id-session")).toBe(false);
    expect(warnings.at(-1)?.[1]).toMatchObject({ error: "TokenVerificationError", code: "unsupported_algorithm" });
  });

  it.each(["ML-DSA-65", "ML-DSA-87"] as const)("refuse a forged %s signature", async (alg) => {
    const { mock, signIn, jar, warnings } = await setup();
    mock.state.postQuantum = true;
    mock.state.signingAlg = alg;
    mock.state.tamper = (token) => {
      const signature = signatureOf(token);
      signature[100] = (signature[100] ?? 0) ^ 1;
      return `${token.split(".").slice(0, 2).join(".")}.${encodeBase64Url(signature)}`;
    };
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    mock.state.tamper = undefined;
    mock.state.wrongKey = (await crypto.subtle.generateKey({ name: alg }, true, ["sign", "verify"])) as CryptoKeyPair;
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(jar.cookies.has("__Host-qeet-id-session")).toBe(false);
    expect(warnings.map(([, context]) => context)).toEqual([
      expect.objectContaining({ code: "invalid_signature" }),
      expect.objectContaining({ code: "invalid_signature" }),
    ]);
  });

  it("are refused, saying why, where Web Crypto has no ML-DSA; ES256 still verifies there", async () => {
    const importKey = crypto.subtle.importKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "importKey").mockImplementation(((...args: Parameters<typeof importKey>) => {
      const algorithm = args[2];
      const name = typeof algorithm === "string" ? algorithm : algorithm.name;
      if (name.startsWith("ML-DSA")) return Promise.reject(new DOMException("Unrecognized algorithm name", "NotSupportedError"));
      return importKey(...args);
    }) as typeof importKey);
    const { auth, jar, mock, signIn, advance, warnings } = await setup();
    mock.state.postQuantum = true;
    expect((await signIn()).location).toBe("/invoices");
    mock.state.signingAlg = "ML-DSA-65";
    // A session renewed with an ML-DSA ID token ends, and the grant with it.
    advance(9.5 * MINUTE);
    expect((await auth.loadSession(jar.request("/"))).session).toBeNull();
    expect(mock.callsTo("/oauth/revoke")).toHaveLength(1);
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    const refused = {
      error: "TokenVerificationError",
      code: "unsupported_algorithm",
      reason: expect.stringMatching(/can't verify ML-DSA-65/),
    };
    expect(warnings).toEqual([
      ["The renewed ID token failed verification, so the session ended.", refused],
      ["The sign-in couldn't be completed.", refused],
    ]);
  });

  it("leave the session cookie the same size at ES256, ML-DSA-65 and ML-DSA-87: one cookie, well under 4 KB", async () => {
    const sizes: number[] = [];
    for (const alg of ["ES256", "ML-DSA-65", "ML-DSA-87"] as const) {
      const { auth, jar, mock, signIn } = await setup({ env: { QEET_ID_API_KEY: API_KEY } });
      mock.state.postQuantum = true;
      mock.state.signingAlg = alg;
      await signIn();
      expect((await auth.loadSession(jar.request("/"))).session?.user.id).toBe(PERSON.sub);
      expect([...jar.cookies.keys()]).toEqual(["__Host-qeet-id-session"]);
      const value = jar.cookies.get("__Host-qeet-id-session") ?? "";
      expect(value.length).toBeLessThan(2000);
      for (const { access, id, refresh } of mock.issued) {
        for (const token of [access, id, refresh ?? "?"]) expect(jar.header()).not.toContain(token.slice(-40));
      }
      sizes.push(value.length);
    }
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThan(64);
  });
});

describe("a rotated ES256 key", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("verifies with a key published days before it signs, from the key set already fetched", async () => {
    const { mock, signIn, warnings } = await setup();
    const next = await mock.publishEcKey();
    await signIn();
    mock.signWithEcKey(next);
    expect((await signIn()).location).toBe("/invoices");
    expect(headerOf(mock.issued[1]?.id)).toMatchObject({ alg: "ES256", kid: next.kid });
    expect(mock.callsTo("/.well-known/jwks.json")).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("keeps a session whose renewal is signed by a key it hasn't fetched yet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { auth, jar, mock, signIn, warnings } = await setup();
    await signIn();
    mock.signWithEcKey(await mock.publishEcKey());
    vi.setSystemTime(Date.now() + 9.5 * MINUTE);
    const request = jar.request("/");
    const loaded = await auth.loadSession(request);
    expect(loaded.session?.user.id).toBe(PERSON.sub);
    expect(loaded.cookies).toHaveLength(1);
    expect((await auth.getAccessToken(request)).accessToken).toBe(mock.issued[1]?.access);
    // One fetch for the unknown kid.
    expect(mock.callsTo("/.well-known/jwks.json")).toHaveLength(2);
    expect(warnings).toEqual([]);
  });

  it("carries a session through an emergency withdrawal, and refuses the withdrawn key once refetched", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { auth, jar, mock, signIn, warnings } = await setup();
    const withdrawn = await mock.signingKey("ES256");
    await signIn();
    // Withdrawn at once; the replacement signs from then on.
    mock.state.unpublished.add(withdrawn.kid);
    mock.signWithEcKey(await mock.publishEcKey());
    vi.setSystemTime(Date.now() + 9.5 * MINUTE);
    const loaded = await auth.loadSession(jar.request("/"));
    expect(loaded.session?.user.id).toBe(PERSON.sub);
    jar.apply(loaded.cookies);
    expect(warnings).toEqual([]);
    mock.signWithEcKey(withdrawn);
    expect((await signIn()).location).toBe("/invoices?authError=session_unavailable");
    expect(warnings.at(-1)?.[1]).toMatchObject({ code: "unknown_key" });
  });

  it("ends the session cleanly when a renewal after a withdrawal can't be verified, and signing in again works", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { auth, jar, mock, signIn, warnings } = await setup();
    const withdrawn = await mock.signingKey("ES256");
    await signIn();
    // The replacement signs before its key is visible in jwks.json.
    const replacement = await mock.publishEcKey();
    mock.state.unpublished.add(replacement.kid);
    mock.state.unpublished.add(withdrawn.kid);
    mock.signWithEcKey(replacement);
    vi.setSystemTime(Date.now() + 9.5 * MINUTE);
    const loaded = await auth.loadSession(jar.request("/"));
    expect(loaded).toEqual({ session: null, cookies: ["__Host-qeet-id-session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure"] });
    expect(mock.callsTo("/oauth/revoke")).toHaveLength(1);
    expect(warnings.at(-1)).toEqual([
      "The renewed ID token failed verification, so the session ended.",
      expect.objectContaining({ code: "unknown_key" }),
    ]);
    jar.apply(loaded.cookies);
    mock.state.unpublished.delete(replacement.kid);
    vi.setSystemTime(Date.now() + MINUTE);
    expect((await signIn()).location).toBe("/invoices");
    expect((await auth.loadSession(jar.request("/"))).session?.user.id).toBe(PERSON.sub);
  });
});

describe("the access token", () => {
  /** Another instance of the app, or this one after a restart: same configuration, nothing in memory. */
  function coldInstance(auth: QeetIDAuth, mock: Awaited<ReturnType<typeof createMockQeetId>>, offset = 0) {
    return new QeetIDAuth(auth.config, { fetch: mock.fetch, now: () => Date.now() + offset, logger: {} });
  }

  it("comes from this process's memory while it has more than a minute left", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    advance(8 * MINUTE);
    for (const path of ["/a", "/b"]) {
      expect(await auth.getAccessToken(jar.request(path))).toEqual({ accessToken: mock.issued[0]?.access, cookies: [] });
    }
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(1);
  });

  it("is renewed where this process holds none, and the rotated refresh token is stored", async () => {
    const { auth, jar, signIn, mock } = await setup();
    await signIn();
    const [first] = [...mock.grants.keys()];
    const cold = coldInstance(auth, mock);
    const result = await cold.getAccessToken(jar.request("/"));
    expect(result.accessToken).toBe(mock.issued[1]?.access);
    expect(mock.callsTo("/v1/oauth/token")[1]?.form).toMatchObject({ grant_type: "refresh_token", refresh_token: first });
    expect(result.cookies).toEqual([expect.stringMatching(/^__Host-qeet-id-session=/)]);
    jar.apply(result.cookies);
    // Cached there now; and the cookie's refresh token is the new one, so the next renewal spends no old token.
    expect((await cold.getAccessToken(jar.request("/"))).accessToken).toBe(mock.issued[1]?.access);
    const later = await coldInstance(auth, mock).getAccessToken(jar.request("/"));
    expect(later.accessToken).toBe(mock.issued[2]?.access);
    expect(mock.callsTo("/v1/oauth/token")[2]?.form?.refresh_token).toBe(mock.issued[1]?.refresh);
    expect([...mock.grants.values()].some((grant) => grant.revoked)).toBe(false);
  });

  it("is renewed in its last minute along with the session", async () => {
    const { auth, jar, signIn, advance, mock } = await setup();
    await signIn();
    advance(9.5 * MINUTE);
    const request = jar.request("/");
    const loaded = await auth.loadSession(request);
    expect(await auth.getAccessToken(request)).toEqual({ accessToken: mock.issued[1]?.access, cookies: [] });
    expect(loaded.cookies).toHaveLength(1);
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(2);
  });

  it("is renewed once for concurrent requests where this process holds none", async () => {
    const { auth, jar, signIn, mock } = await setup();
    await signIn();
    const cold = coldInstance(auth, mock);
    let release!: () => void;
    mock.state.tokenGate = new Promise((resolve) => {
      release = resolve;
    });
    const parallel = ["/a", "/b", "/c", "/d"].map((path) => cold.getAccessToken(jar.request(path)));
    release();
    const results = await Promise.all(parallel);
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(2);
    expect(new Set(results.map((result) => result.accessToken))).toEqual(new Set([mock.issued[1]?.access]));
    expect([...mock.grants.values()].some((grant) => grant.revoked)).toBe(false);
  });

  it("is null, and the cookie cleared, when Qeet ID has ended the grant", async () => {
    const { auth, jar, signIn, mock } = await setup();
    await signIn();
    for (const grant of mock.grants.values()) grant.revoked = true;
    const result = await coldInstance(auth, mock).getAccessToken(jar.request("/"));
    expect(result).toEqual({ accessToken: null, cookies: ["__Host-qeet-id-session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure"] });
  });

  it("throws SessionUnavailableError where none is held and Qeet ID can't be reached", async () => {
    const { auth, jar, signIn, mock } = await setup();
    await signIn();
    mock.state.tokenUnavailable = true;
    await expect(coldInstance(auth, mock).getAccessToken(jar.request("/"))).rejects.toBeInstanceOf(SessionUnavailableError);
  });

  it("stays in the cookie without a refresh token, which couldn't fetch another", async () => {
    const { auth, jar, signIn, mock } = await setup({ mock: { refreshTokens: false } });
    await signIn();
    expect(await coldInstance(auth, mock).getAccessToken(jar.request("/"))).toEqual({ accessToken: mock.issued[0]?.access, cookies: [] });
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(1);
  });

  it("is null when nobody is signed in", async () => {
    const { auth, jar } = await setup();
    expect(await auth.getAccessToken(jar.request("/"))).toEqual({ accessToken: null, cookies: [] });
  });

  it("isn't in a session cookie of the old format, which reads as signed out and is cleared", async () => {
    const { auth, jar, mock } = await setup();
    const [key] = await deriveKeys(auth.config.cookieSecrets, "session");
    const old = { v: 1, idToken: await mock.idToken(), accessToken: "at", accessTokenExpiresAt: Date.now() + MINUTE * 10 };
    jar.cookies.set("__Host-qeet-id-session", await seal({ ...old, refreshToken: null, expiresAt: Date.now() + MINUTE }, key!));
    expect(await auth.loadSession(jar.request("/"))).toEqual({ session: null, cookies: [expect.stringMatching(/Max-Age=0/)] });
  });
});

describe("a resource (RFC 8707)", () => {
  const ORDERS_API = "https://orders.brightleaffoods.in";
  const BILLING_API = "urn:brightleaf:billing";

  it("is asked for at sign-in, the code exchange and each renewal, and is the access token's only audience", async () => {
    const { auth, jar, mock, advance } = await setup({ env: { QEET_ID_RESOURCE: ORDERS_API } });
    mock.state.resources.add(ORDERS_API);
    const start = await auth.startSignIn("/orders");
    expect(new URL(start.location).searchParams.get("resource")).toBe(ORDERS_API);
    jar.apply(start.cookies);
    const done = await auth.finishSignIn(jar.request(mock.authorize(start.location)));
    jar.apply(done.cookies);
    expect(done.location).toBe("/orders");
    expect(mock.callsTo("/v1/oauth/token")[0]?.form).toMatchObject({ grant_type: "authorization_code", resource: ORDERS_API });
    expect(payloadOf((await auth.getAccessToken(jar.request("/"))).accessToken).aud).toBe(ORDERS_API);

    advance(9.5 * MINUTE);
    const request = jar.request("/");
    expect((await auth.loadSession(request)).session?.user.id).toBe(PERSON.sub);
    expect(mock.callsTo("/v1/oauth/token")[1]?.form).toMatchObject({ grant_type: "refresh_token", resource: ORDERS_API });
    expect(payloadOf((await auth.getAccessToken(request)).accessToken).aud).toBe(ORDERS_API);
  });

  it("isn't asked for without QEET_ID_RESOURCE: the access token has Qeet ID's default audience", async () => {
    const { auth, jar, mock, signIn, advance } = await setup();
    expect(new URL((await auth.startSignIn("/")).location).searchParams.has("resource")).toBe(false);
    await signIn();
    advance(9.5 * MINUTE);
    const request = jar.request("/");
    await auth.loadSession(request);
    const forms = mock.callsTo("/v1/oauth/token").map((call) => call.form);
    expect(forms.map((form) => form?.grant_type)).toEqual(["authorization_code", "refresh_token"]);
    for (const form of forms) expect(form).not.toHaveProperty("resource");
    expect(payloadOf((await auth.getAccessToken(request)).accessToken).aud).toBe(PLATFORM_AUDIENCE);
  });

  it("returns Qeet ID's refusal of an unregistered one to the page as invalid_target, storing nothing", async () => {
    const { jar, mock, signIn } = await setup({ env: { QEET_ID_RESOURCE: ORDERS_API } });
    const done = await signIn("/orders");
    expect(done.location).toBe("/orders?authError=invalid_target");
    expect(jar.cookies.size).toBe(0);
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(0);
  });

  it("ends a session made for another one at its next renewal, so the person signs in for the new one", async () => {
    const { jar, mock, signIn } = await setup({ env: { QEET_ID_RESOURCE: ORDERS_API } });
    mock.state.resources.add(ORDERS_API);
    mock.state.resources.add(BILLING_API);
    await signIn();
    // The app now asks for another API: same cookie secret, a new QEET_ID_RESOURCE.
    const moved = new QeetIDAuth(loadConfig(testEnv({ QEET_ID_RESOURCE: BILLING_API })), {
      fetch: mock.fetch,
      now: () => Date.now() + 9.5 * MINUTE,
      logger: {},
    });
    const loaded = await moved.loadSession(jar.request("/"));
    expect(mock.callsTo("/v1/oauth/token")[1]?.form).toMatchObject({ grant_type: "refresh_token", resource: BILLING_API });
    expect(loaded.session).toBeNull();
    expect(loaded.cookies).toEqual(["__Host-qeet-id-session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure"]);
    jar.apply(loaded.cookies);

    const start = await moved.startSignIn("/");
    jar.apply(start.cookies);
    jar.apply((await moved.finishSignIn(jar.request(mock.authorize(start.location)))).cookies);
    expect(payloadOf((await moved.getAccessToken(jar.request("/"))).accessToken).aud).toBe(BILLING_API);
  });

  it("ends the session once its resource is no longer registered, rather than failing every request", async () => {
    const { auth, jar, mock, signIn, advance } = await setup({ env: { QEET_ID_RESOURCE: ORDERS_API } });
    mock.state.resources.add(ORDERS_API);
    await signIn();
    mock.state.resources.delete(ORDERS_API);
    const cold = new QeetIDAuth(auth.config, { fetch: mock.fetch, logger: {} });
    expect(await cold.getAccessToken(jar.request("/"))).toEqual({
      accessToken: null,
      cookies: ["__Host-qeet-id-session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure"],
    });
    advance(11 * MINUTE);
    const loaded = await auth.loadSession(jar.request("/"));
    expect(loaded.session).toBeNull();
    expect(loaded.cookies).toHaveLength(1);
  });
});

describe("the logs", () => {
  it("never carry a token, through every warning the package gives", async () => {
    const { auth, jar, signIn, advance, mock, warnings } = await setup({ env: { QEET_ID_API_KEY: API_KEY } });
    await signIn();
    const cookie = jar.cookies.get("__Host-qeet-id-session") ?? "";
    mock.state.managementUnavailable = true;
    advance(6 * MINUTE);
    await auth.loadSession(jar.request("/"));
    mock.state.tokenUnavailable = true;
    advance(3.5 * MINUTE);
    await auth.loadSession(jar.request("/"));
    mock.state.tokenUnavailable = false;
    mock.setPerson({ ...PERSON, sub: "11111111-2222-4333-8444-555555555555" });
    await auth.loadSession(jar.request("/"));
    mock.state.tamper = (token) => withHeader(token, { alg: "none" });
    await signIn();
    mock.state.down = true;
    await auth.signOut(jar.request("/auth/sign-out", { method: "POST" }), undefined);
    expect(warnings.length).toBeGreaterThanOrEqual(5);
    const logged = JSON.stringify(warnings);
    for (const { access, id, refresh } of mock.issued) {
      for (const token of [access, id, refresh]) if (token) expect(logged).not.toContain(token.slice(-24));
    }
    expect(logged).not.toContain(cookie.slice(-24));
  });
});

describe("the organisation's name, roles and permissions", () => {
  it("are looked up with the API key and cached for five minutes", async () => {
    const { auth, jar, signIn, advance, mock } = await setup({ env: { QEET_ID_API_KEY: API_KEY } });
    await signIn();
    const { session } = await auth.loadSession(jar.request("/"));
    expect(session?.organization).toEqual({ id: PERSON.organization_id, name: "Brightleaf Foods" });
    expect(session?.roles).toEqual(["Finance approver", "Viewer"]);
    expect(session?.permissions).toEqual(["invoice.approve", "invoice.read"]);
    const lookups = () => mock.callsTo(`/v1/organizations/${PERSON.organization_id}`).length;
    expect(lookups()).toBe(1);
    expect(mock.callsTo(`/v1/organizations/${PERSON.organization_id}`)[0]?.headers.get("authorization")).toBe(`ApiKey ${API_KEY}`);
    advance(4 * MINUTE);
    await auth.loadSession(jar.request("/"));
    expect(lookups()).toBe(1);
    mock.state.permissions = ["invoice.read"];
    advance(2 * MINUTE);
    const later = await auth.loadSession(jar.request("/"));
    expect(lookups()).toBe(2);
    expect(later.session?.permissions).toEqual(["invoice.read"]);
    expect(later.cookies).toHaveLength(1);
  });

  it("keep their last values when the lookup fails", async () => {
    const { auth, jar, signIn, advance, mock, warnings } = await setup({ env: { QEET_ID_API_KEY: API_KEY } });
    await signIn();
    jar.apply((await auth.loadSession(jar.request("/"))).cookies);
    mock.state.managementUnavailable = true;
    advance(6 * MINUTE);
    const { session } = await auth.loadSession(jar.request("/"));
    expect(session?.roles).toEqual(["Finance approver", "Viewer"]);
    expect(warnings.some(([message]) => /couldn't be looked up/.test(message))).toBe(true);
  });

  it("are empty and null without an API key, and nothing is looked up", async () => {
    const { auth, jar, signIn, mock } = await setup();
    await signIn();
    const { session } = await auth.loadSession(jar.request("/"));
    expect(session?.organization?.name).toBeNull();
    expect(mock.calls.some((call) => call.path.startsWith("/v1/organizations"))).toBe(false);
  });

  it("chunk the cookie when there are many permissions", async () => {
    const { auth, jar, signIn, mock } = await setup({ env: { QEET_ID_API_KEY: API_KEY } });
    mock.state.permissions = Array.from({ length: 300 }, (_, index) => `resource${index}.manage`);
    await signIn();
    const names = [...jar.cookies.keys()].sort();
    expect(names.length).toBeGreaterThan(1);
    expect(names.every((name, index) => name === `__Host-qeet-id-session.${index}`)).toBe(true);
    expect(jar.setCookies.every((header) => header.length < 4096)).toBe(true);
    expect((await auth.loadSession(jar.request("/"))).session?.permissions).toHaveLength(300);
  });
});

describe("checkPermission", () => {
  it("asks Qeet ID about the signed-in person", async () => {
    const { auth, jar, signIn, mock } = await setup({ env: { QEET_ID_API_KEY: API_KEY } });
    await signIn();
    expect(await auth.checkPermission(jar.request("/"), "invoice.approve")).toBe(true);
    expect(await auth.checkPermission(jar.request("/"), "invoice.delete")).toBe(false);
    const check = new URL(`${BASE_URL}${mock.callsTo("/v1/check")[0]?.path}`);
    expect(check.pathname).toBe("/v1/check");
    const query = mock.callsTo("/v1/check")[0]?.query;
    expect(query?.get("organization_id")).toBe(PERSON.organization_id);
    expect(query?.get("user_id")).toBe(PERSON.sub);
  });

  it("needs an API key and a session", async () => {
    const withoutKey = await setup();
    await withoutKey.signIn();
    await expect(withoutKey.auth.checkPermission(withoutKey.jar.request("/"), "invoice.read")).rejects.toBeInstanceOf(ConfigurationError);
    const withKey = await setup({ env: { QEET_ID_API_KEY: API_KEY } });
    await expect(withKey.auth.checkPermission(withKey.jar.request("/"), "invoice.read")).rejects.toBeInstanceOf(NotSignedInError);
  });
});

describe("signing out", () => {
  it("revokes the refresh token, clears the cookie and ends the hosted-login session, without the ID token", async () => {
    const { auth, jar, signIn, mock } = await setup();
    await signIn();
    const [grant] = [...mock.grants.keys()];
    const { redirectTo, cookies } = await auth.signOut(jar.request("/auth/sign-out", { method: "POST" }), undefined);
    const url = new URL(redirectTo);
    expect(`${url.origin}${url.pathname}`).toBe(`${BASE_URL}/v1/oauth/logout`);
    // RP-initiated logout with client_id: Qeet ID asks the person to confirm.
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: CLIENT_ID, post_logout_redirect_uri: `${ORIGIN}/` });
    expect(redirectTo).not.toContain(mock.issued[0]?.id ?? "?");
    expect(mock.callsTo("/oauth/revoke")[0]?.form).toEqual({
      token: grant,
      token_type_hint: "refresh_token",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    expect(cookies).toEqual(["__Host-qeet-id-session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure"]);
    jar.apply(cookies);
    expect((await auth.loadSession(jar.request("/"))).session).toBeNull();
  });

  it("forgets the access token this process held", async () => {
    const { auth, jar, signIn, mock } = await setup();
    await signIn();
    const old = jar.header();
    await auth.signOut(jar.request("/auth/sign-out", { method: "POST" }), undefined);
    // A request still carrying the old cookie gets no cached token: its refresh token is revoked.
    const stale = new Request(new URL("/", ORIGIN), { headers: { cookie: old } });
    expect(await auth.getAccessToken(stale)).toEqual({ accessToken: null, cookies: [expect.stringMatching(/Max-Age=0/)] });
    expect(mock.callsTo("/v1/oauth/token")).toHaveLength(2);
  });

  it("comes back to a safe returnTo on this site", async () => {
    const { auth, jar, signIn } = await setup({ env: { QEET_ID_POST_SIGN_OUT_REDIRECT_URI: "https://brightleaffoods.in/" } });
    await signIn();
    const goodbye = await auth.signOut(jar.request("/auth/sign-out", { method: "POST" }), "/goodbye");
    expect(new URL(goodbye.redirectTo).searchParams.get("post_logout_redirect_uri")).toBe(`${ORIGIN}/goodbye`);
    await signIn();
    const unsafe = await auth.signOut(jar.request("/auth/sign-out", { method: "POST" }), "https://evil.example/");
    expect(new URL(unsafe.redirectTo).searchParams.get("post_logout_redirect_uri")).toBe("https://brightleaffoods.in/");
  });

  it("answers the return path when there is no session", async () => {
    const { auth, jar, mock } = await setup();
    expect(await auth.signOut(jar.request("/auth/sign-out"), "/goodbye")).toEqual({ redirectTo: "/goodbye", cookies: [] });
    expect(await auth.signOut(jar.request("/auth/sign-out"), "//evil.example")).toEqual({ redirectTo: "/", cookies: [] });
    expect(mock.calls).toHaveLength(0);
  });

  it("still ends this app's session when Qeet ID can't be reached", async () => {
    const { auth, jar, signIn, mock, warnings } = await setup();
    await signIn();
    const fresh = new QeetIDAuth(auth.config, { fetch: mock.fetch, logger: { warn: (m, c) => warnings.push([m, c]) } });
    mock.state.down = true;
    const { redirectTo, cookies } = await fresh.signOut(jar.request("/auth/sign-out"), "/goodbye");
    expect(redirectTo).toBe("/goodbye");
    expect(cookies[0]).toMatch(/Max-Age=0/);
    expect(warnings.map(([message]) => message)).toEqual([
      expect.stringMatching(/couldn't be revoked/),
      expect.stringMatching(/only this app's session ended/),
    ]);
  });
});
