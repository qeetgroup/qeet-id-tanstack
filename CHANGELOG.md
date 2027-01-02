# Changelog

All notable changes to Qeet ID for TanStack Start are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **A token for your own API: `QEET_ID_RESOURCE`** (RFC 8707). Set it to your API's identifier, exactly as registered
  for your organisation in Qeet ID, and `resource` goes on the authorization request, the code exchange and every
  renewal: `getAccessToken()` then returns a token whose `aud` is that API alone. It must be an absolute URI without a
  fragment (`ConfigurationError` otherwise), and is kept exactly as written. A session signed in for another resource,
  or for none, ends at its next renewal and the person signs in again; once the variable is removed, sessions keep the
  old resource until they next sign in. An unregistered resource brings sign-in back with `?authError=invalid_target`.

### Changed

- **A renewal refused with `invalid_target` ends the session**, like `invalid_grant`: the grant is for another resource
  than the configured one, or its resource is no longer registered, so no retry can renew it. It used to keep failing
  until the access token expired, then answer `session_unavailable` on every request.

### Fixed

- **`sessionMiddleware` in `requestMiddleware` type-checks under TypeScript 7.** Both middlewares were typed with the
  app's `Register`, which loops through the app's own start config once `src/start.ts` lists one: server functions
  failed with TS5115 or TS2589 and `context` lost its types. They now take `{}`, as `createMiddleware()` does. No
  change at runtime.

## [0.2.0] — 2026-12-17

Follows the Qeet ID API's rename of tenant to organization and its single token endpoint, through
`@qeet-id/node` 0.2.0. The session contract, the routes and the exports are unchanged.

### Changed (breaking)

- **The session cookie keeps no token.** It holds the person's claims from the verified ID token (`sub`, email, name,
  picture, `organization_id`), the refresh token, and the organisation's name, roles and permissions: about 0.9 KB
  sealed at ES256, ML-DSA-65 and ML-DSA-87 alike, where ML-DSA tokens made it 14–19 KB. The ID token is verified at
  sign-in and at renewal, then dropped. Existing sessions read as signed out once: everyone signs in again after the
  upgrade.
- **`getAccessToken()` returns the access token from the server's memory**, cached per session until its last minute.
  Where the instance holds none (another instance, a restart), it renews with the refresh token and sets the rotated one
  in the cookie; concurrent renewals in one process share one call. Several instances are safe where Qeet ID has its
  30-second refresh grace window (on while post-quantum tokens are on), which answers a just-rotated refresh token
  whose replacement is unused with the same new tokens; otherwise run them only with sticky sessions, as two instances renewing at once with the same
  cookie make Qeet ID end every session of that person in the app. Without a refresh token, the access token stays in
  the cookie.
- **Signing out uses RP-initiated logout with `client_id`**, without `id_token_hint`: Qeet ID asks the person to confirm
  before it ends the hosted-login session and returns to the post-logout redirect URI.

### Added

- **Post-quantum ID tokens.** Where Qeet ID's discovery document names `pq_jwks_uri` (post-quantum tokens on), ID
  tokens signed with ML-DSA-65 or ML-DSA-87 verify, against those keys and `jwks_uri`'s; without it, ES256 alone, as
  before. Post-quantum turned on or off is followed at the next discovery, within the hour. A `pq_jwks_uri` that isn't
  https on `jwks_uri`'s origin is refused: no ID token verifies (`jwks_unavailable`) until it is fixed. Needs `@qeet-id/node` with `postQuantum` and `pqJwksUrl`, and
  Web Crypto with ML-DSA (Node.js 24.7 or later, or Bun); elsewhere an ML-DSA ID token is refused and the log says
  why. The session cookie stays about 0.9 KB with ML-DSA, as with ES256: ML-DSA tokens live only in server memory.

### Changed

- **A refused ID token's warning carries the verifier's reason**, and a renewed ID token that fails verification is
  logged before the session ends.
- **Peers `@qeet-id/node` and `@qeet-id/react` are `^0.2.0`**: 0.1.0 of the node SDK calls routes and
  reads a claim the API no longer has.
- **The session's organization is read from the ID token's `organization_id` claim**, which replaced
  `tenant_id` (`IdTokenClaims.organization_id`). Its name comes from `organizations.get`
  (`GET /v1/organizations/{organizationID}`), the roles and permissions from
  `GET /v1/users/{userID}/organizations/{organizationID}/permissions`, and `checkPermission` sends
  `organization_id` to `GET /v1/check`.
- **The session cookie lasts 7 days by default** (`QEET_ID_SESSION_MAX_AGE`, was 30 days), matching
  Qeet ID's refresh token, which now lasts 7 days unused. Each renewal starts the 7 days again, so people
  who keep using the application stay signed in.
- **The code exchange and renewals post to `/v1/oauth/token`**, the API's one token endpoint (they
  posted to `/v1/oauth/token-code`, which is gone).

### Fixed

- **A `picture` that isn't a link stays out of the session.** Only an http(s) `picture` of at most 2,048
  characters is kept; a whole image sent as a `data:` URL is dropped, so it can't push the session cookie past
  Node.js's 16 KB header limit.

## [0.1.0] — 2026-11-05

### Added

- **The session routes**, from one catch-all server route (`authRouteHandlers`): `GET {base}/sign-in` and
  `{base}/sign-up` (302 to Qeet ID), `GET {base}/callback`, `GET {base}/session`, `POST {base}/sign-out` and
  `POST {base}/switch-organization`, as `@qeet-id/react`'s session contract defines them. Base path `/auth`,
  or `QEET_ID_BASE_PATH`.
- **Signing in** with the OpenID Connect code flow and PKCE S256: a fresh state, nonce and verifier per
  sign-in, in a sign-in cookie of its own; at the callback the state, the issuer (RFC 9207), the code
  exchange and the ID token (ES256, issuer, audience, expiry, nonce) are checked. A failed sign-in returns
  to the page with `?authError=<code>`.
- **An encrypted cookie session**: the tokens sealed as a JWE (`dir`, `A256GCM`) with HKDF-derived keys,
  `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, `__Host-`; secrets rotate through `QEET_ID_COOKIE_SECRET`
  (`new,old`); long values split into chunks.
- **Renewal** of the access token in its last minute, once per refresh token, shared by concurrent requests
  and reused for a minute, since Qeet ID ends the grant when a spent refresh token comes back. A refused
  renewal ends the session; an unreachable Qeet ID answers `503 session_unavailable` once the access token
  has expired.
- **Signing out** revokes the refresh token, clears the cookie and answers Qeet ID's end-session URL with the
  ID token as the hint, coming back to `returnTo` or `QEET_ID_POST_SIGN_OUT_REDIRECT_URI`.
- **`getSession()`**, a server function for loaders, `beforeLoad` and server code.
- **`requireSession()`**, a `beforeLoad` guard that sends signed-out visitors to sign in and back, and throws
  the failed sign-in's `QeetIDError` instead of looping.
- **`sessionMiddleware` and `requireSessionMiddleware`**, request middleware adding `context.session` to
  server functions and server routes; the second refuses signed-out requests.
- **`QeetIDProvider`**, `@qeet-id/react`'s provider taking `initialSession` from the router context, and
  everything else `@qeet-id/react` exports.
- **Server helpers** in `@qeet-id/tanstack/server`: `getAccessToken()`, `checkPermission(permission)`,
  `getQeetIDClient()`, `loadConfig()`.
- **The organisation's name and the person's roles and permissions** in the session with
  `QEET_ID_API_KEY`, looked up at sign-in and every five minutes.
- **Configuration** from `QEET_ID_*` variables, every problem reported at once by a `ConfigurationError`.
- **Typed errors**: `ConfigurationError`, `NotSignedInError` and `SessionUnavailableError`, extending
  `@qeet-id/node`'s `QeetIDError`.

### Not yet possible at Qeet ID

- Switching organisation answers `501 organization_switch_unavailable` for any organisation but the
  current one, and `organization` and `loginHint` on sign-in are accepted but not passed on: Qeet ID's
  authorization endpoint takes neither, and an application's sign-in is always for its own organisation.

[Unreleased]: https://github.com/qeetgroup/qeet-id-tanstack/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/qeetgroup/qeet-id-tanstack/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/qeetgroup/qeet-id-tanstack/releases/tag/v0.1.0
