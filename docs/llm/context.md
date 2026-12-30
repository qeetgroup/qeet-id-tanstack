# Repository Context — qeet-id-tanstack

**Level:** L2 · **Status:** active · **Evidence state:** verified · **Last verified:** 2026-11-05
**Verification scope:** exports, routes, cookies and flows read from source and tests; the server facts
checked against `qeet-id-server` (`fix/server-release-1.0`); a TanStack Start 1.169 app built against the
packed package and run end to end.

## Identity

`@qeet-id/tanstack` — Qeet ID for TanStack Start. Node.js 22.12 or later, bun and Biome, TypeScript 7, ES
modules only, built by tsdown (one file per module).

## Context inheritance

```text
qeet-context (L0)  →  qeet-id-files (L1)  →  qeet-id-react (the session contract)
                                            →  qeet-id-tanstack (L2 — this document)
```

## How it works

```text
browser ──GET /auth/sign-in──▶ QeetIDAuth.startSignIn ──302──▶ Qeet ID /v1/oauth/authorize
        ◀──302 + sign-in cookie (state, nonce, verifier sealed)
Qeet ID ──302 /auth/callback?code&state&iss──▶ QeetIDAuth.finishSignIn
        state + iss + code exchange (@qeet-id/node) + ID token + nonce ──▶ session cookie, 302 returnTo
page / server function / server route ──▶ getSession · middleware ──▶ QeetIDAuth.loadSession(request)
        unseal → renew in the last minute (once per refresh token) → directory lookup (API key) → Session
browser ──POST /auth/sign-out──▶ revoke refresh token, clear cookie, { redirectTo: end-session URL }
```

`src/core/` is framework-free; `src/tanstack/` binds it to TanStack Start: `getRequest()` for the request,
`setResponseHeader`/`appendResponseHeader` for `no-store` and cookies, `createServerFn`, `createMiddleware`,
`createServerOnlyFn`.

## Cookies

| Cookie | Holds | Life |
| --- | --- | --- |
| `__Host-qeet-id-session` (chunked `.0`, `.1`, … when long) | v2: a session id, the person's verified claims, `organization_id`, the refresh token (the access token only without one); organisation name, roles, permissions; expiries | `QEET_ID_SESSION_MAX_AGE` (7 days), rolling at each renewal; the access token's life without a refresh token |
| `__Host-qeet-id-signin.<state>` | state, nonce, PKCE verifier, return path | 10 minutes, deleted at the callback |

Sealed as JWE `dir`/`A256GCM`; keys by HKDF per secret and purpose. Without https (localhost), no `__Host-`
and no `Secure`. A session is about 0.9 KB sealed at any signing algorithm. The ID token is verified at sign-in and
renewal, then dropped; access tokens are cached in memory per session id (`QeetIDAuth`, at most 5,000), until their last
minute, and `getAccessToken` renews where an instance holds none.

## Server facts relied on (qeet-id-server, fix/server-release-1.0)

| Fact | Where |
| --- | --- |
| Discovery: authorize `/v1/oauth/authorize`, token `/v1/oauth/token`, revoke `/oauth/revoke`, end-session `/v1/oauth/logout`, JWKS; `authorization_response_iss_parameter_supported`, S256 only | `internal/federation/oidc/discovery.go` |
| PKCE S256 required; `nonce` echoed in the ID token; `iss` on the authorization response | `internal/federation/oidc/http_authorize.go`, `authorize.go` |
| ID token: ES256, `iss`, `sub`, `aud` = client id, `exp`, `iat`, `organization_id`, `nonce`, `auth_time`, `sid`, scope claims | `internal/federation/oidc/token.go` (`signIDToken`), `userinfo.go` |
| Post-quantum (`feat/pq-tokens-crypto-policy`): an application's ID and access tokens can be ML-DSA-65 or ML-DSA-87 (RFC 9964, `{"kty":"AKP","alg","pub"}`). Only with post-quantum on does discovery name `pq_jwks_uri` (`/.well-known/jwks-pq.json`: every key, AKP too, same origin as `jwks_uri`); off, it answers 404. `jwks.json` stays EC/RSA. Both send `max-age=3600` | `internal/federation/oidc/discovery.go`, `internal/platform/crypto/tokens/keys.go` (`JWKS`, `PQJWKS`) |
| Refresh rotates; a spent refresh token revokes the whole grant; a renewed ID token keeps `sid`/`auth_time`, no `nonce` | `internal/federation/oidc/token.go` (`RefreshToken`, `handleRefreshReuse`) |
| A refresh token comes only with the `refresh_token` grant; with `offline_access` registered, only when granted | `internal/federation/oidc/authorize.go` (`issuesRefreshToken`) |
| An application's code is always for its own organisation | `internal/federation/oidc/authorize.go` (`AuthorizeInLoginSession`) |
| Application tokens are refused everywhere but userinfo | `internal/bootstrap/router.go` (`RefuseApplicationTokens`), `permissions.go` (`ApplicationTokenRoutes`) |
| Logout takes `client_id`, `post_logout_redirect_uri`, `state`, `id_token_hint`; no `logout_hint`. Without `id_token_hint` the person confirms on `{login}/sign-out` (this package's case); an unregistered `post_logout_redirect_uri` lands on the hosted signed-out page | `internal/federation/oidc/logout.go` (`endSession`) |
| A spent refresh token presented again revokes every token of the (client, user). While `PQ_TOKENS_ENABLED` is on, a just-rotated one from the same client within 30 s, its replacement unused, gets the same new tokens instead (`oidc.refresh_token_retried`) | `internal/federation/oidc/refresh.go` (`renewableToken`, `handleRefreshReuse`) |
| Both key sets send `Cache-Control: public, max-age=3600` | `internal/federation/oidc/discovery.go` |
| `resource` (RFC 8707, one value) must be registered for the organisation, else `invalid_target` (at authorize, back at the redirect URI). The code carries it; the code exchange and a refresh may name only that one (another is `invalid_target`, none carries it forward). The access token's `aud` is the resource alone; the ID token's stays the client id | `internal/federation/oidc/resources.go` (`checkResource`), `authorization_code.go` (`redeemableCode`), `refresh.go` (`RefreshToken`), `internal/platform/crypto/tokens/issue.go` |
| Access tokens 10 minutes, refresh tokens 168 hours (7 days) unused by default, restarted at each renewal | `internal/platform/config/config.go` |

## Testing

`test/` with vitest: crypto, cookies and config; the flows against `test/helpers/qeet-id.ts` (a mock Qeet ID
with real ES256 and ML-DSA keys, both key sets, refresh rotation and reuse detection); the routes request-in, response-out; the
TanStack layer with Start's request helpers mocked. No test calls a real server.

## Known constraints

- Renewals and access tokens are per process (ADR-0003). Across instances, two renewals with one cookie are safe
  within Qeet ID's 30 s grace window (on with post-quantum tokens); without it, they end every session of that person
  in the app, so sticky sessions are needed.
- Back-channel logout isn't received: a cookie session has no server-side store to end. A Qeet ID sign-out
  revokes the grant, so the session ends at its next renewal.
- ML-DSA ID tokens verify only where Web Crypto has ML-DSA: Node.js 24.7 or later, or Bun (checked with 1.4.3). Elsewhere they are
  refused (`unsupported_algorithm`, the reason logged).

## Documentation authority

Source > tests > README > this file. The **session contract** is owned by `qeet-id-react`.
