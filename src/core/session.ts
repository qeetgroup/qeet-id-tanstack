/**
 * What the cookies hold, and how the stored session becomes the contract's
 * `Session`. The session cookie keeps the person's verified claims and the
 * refresh token, sealed (see crypto.ts); `toSession` carries no token.
 */

import { type Session, parseSession } from "../contract.js";

/** The person, as the last verified ID token named them. */
export interface StoredUser {
  readonly id: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly name: string | null;
  readonly picture: string | null;
}

/** The session cookie's contents. Times are milliseconds since the epoch. */
export interface StoredSession {
  readonly v: 2;
  /** Random, per sign-in and kept through renewals: the key of the server's access-token cache. */
  readonly id: string;
  readonly user: StoredUser;
  /** The ID token's `organization_id`. */
  readonly organizationId: string | null;
  /** When the access token Qeet ID last issued expires; the session renews in its last minute. */
  readonly accessTokenExpiresAt: number;
  /** `null` when the application isn't registered for the refresh_token grant. */
  readonly refreshToken: string | null;
  /** Only without a refresh token, which can't fetch another. */
  readonly accessToken: string | null;
  /** From the management API, with an API key; `null` when not looked up. */
  readonly organizationName: string | null;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  /** When the organisation's name, roles and permissions were last looked up; `null` for never. */
  readonly directoryCheckedAt: number | null;
  /** When the session ends unless renewed: the cookie's own expiry, checked on every read. */
  readonly expiresAt: number;
}

/** The sign-in cookie's contents, from the sign-in route to the callback. */
export interface SignInTransaction {
  readonly v: 1;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  /** The checked same-origin path to come back to. */
  readonly returnTo: string;
  readonly expiresAt: number;
}

/** `value` as a `StoredSession`, or `undefined` when it isn't one (an older format, say). */
export function asStoredSession(value: unknown): StoredSession | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const ok =
    v.v === 2 &&
    isText(v.id) &&
    isStoredUser(v.user) &&
    (v.organizationId === null || isText(v.organizationId)) &&
    isTime(v.accessTokenExpiresAt) &&
    (v.refreshToken === null || isText(v.refreshToken)) &&
    (v.accessToken === null || isText(v.accessToken)) &&
    (v.organizationName === null || typeof v.organizationName === "string") &&
    isTexts(v.roles) &&
    isTexts(v.permissions) &&
    (v.directoryCheckedAt === null || isTime(v.directoryCheckedAt)) &&
    isTime(v.expiresAt);
  return ok ? (v as unknown as StoredSession) : undefined;
}

/** `value` as a `SignInTransaction`, or `undefined`. */
export function asSignInTransaction(value: unknown): SignInTransaction | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const ok = v.v === 1 && isText(v.state) && isText(v.nonce) && isText(v.codeVerifier) && isText(v.returnTo) && isTime(v.expiresAt);
  return ok ? (v as unknown as SignInTransaction) : undefined;
}

/** The longest `picture` the session keeps: a link fits in the cookie, a whole image doesn't. */
const MAX_PICTURE_LENGTH = 2048;

/** `picture` when it's an http(s) link short enough to keep; a `data:` image or anything else is dropped. */
function pictureLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_PICTURE_LENGTH || !URL.canParse(value)) return null;
  const { protocol } = new URL(value);
  return protocol === "https:" || protocol === "http:" ? value : null;
}

/** The person and organization a verified ID token's claims name: only what the session shows. */
export function fromClaims(claims: Record<string, unknown>): { user: StoredUser; organizationId: string | null } {
  const email = typeof claims.email === "string" && claims.email !== "" ? claims.email : null;
  return {
    user: {
      id: String(claims.sub),
      email,
      emailVerified: email !== null && claims.email_verified === true,
      name: typeof claims.name === "string" ? claims.name : null,
      picture: pictureLink(claims.picture),
    },
    organizationId: typeof claims.organization_id === "string" && claims.organization_id !== "" ? claims.organization_id : null,
  };
}

/**
 * The contract's `Session` for a stored session: the person, the
 * organization, and what the management API added. `parseSession` checks the
 * result against the contract.
 */
export function toSession(stored: StoredSession): Session {
  return parseSession({
    user: { ...stored.user },
    organization: stored.organizationId === null ? null : { id: stored.organizationId, name: stored.organizationName },
    roles: [...stored.roles],
    permissions: [...stored.permissions],
    expiresAt: new Date(stored.expiresAt).toISOString(),
  });
}

function isStoredUser(value: unknown): value is StoredUser {
  if (typeof value !== "object" || value === null) return false;
  const u = value as Record<string, unknown>;
  return (
    isText(u.id) &&
    (u.email === null || typeof u.email === "string") &&
    typeof u.emailVerified === "boolean" &&
    (u.name === null || typeof u.name === "string") &&
    (u.picture === null || typeof u.picture === "string")
  );
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isTexts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
