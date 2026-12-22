/**
 * Session lifetime and cookie helpers.
 *
 * A session is a server-side record for one User with an opaque 256-bit random
 * token whose SHA-256 hash is stored. The raw token exists only in the client's
 * `HttpOnly; SameSite=Lax` cookie (`Secure` and `__Host-` prefixed in
 * production). A session ends 30 days after its most recent authenticated
 * request, and always 90 days after sign-in. The stored `expires_at` holds the
 * earlier of the two, so everything that checks it keeps both limits.
 */
import { generateSessionToken, hashSessionToken } from "../security/tokens";

export const SESSION_TTL_DAYS = 30;
export const SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 60 * 60;
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
/** The longest a session lasts after sign-in, however often it is used. */
export const SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
/** Minimum elapsed time since `last_used_at` before a session rolls its expiry forward. */
export const SESSION_ROLL_INTERVAL_MS = 60 * 60 * 1000;

export interface SessionTiming {
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface SessionCookieOptions {
  secure: boolean;
}

/**
 * The session cookie's name. A Secure cookie takes the `__Host-` prefix, which
 * browsers only accept host-only on `Path=/`, so a sibling subdomain cannot
 * plant a same-named cookie that shadows it. Plain-HTTP development cannot set
 * `__Host-` cookies and keeps the bare name.
 */
export function sessionCookieName(options: SessionCookieOptions): string {
  return options.secure ? "__Host-confab_session" : "confab_session";
}

/** When a session that starts at `nowMs` expires if it is never used again. */
export function computeSessionExpiry(nowMs: number): string {
  return new Date(nowMs + SESSION_TTL_MS).toISOString();
}

/** A session is expired at or after its expiry instant (invalid dates count as expired). */
export function isSessionExpired(expiresAtIso: string, nowMs: number): boolean {
  const expiresAtMs = Date.parse(expiresAtIso);
  return !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs;
}

/** Whether a session record is usable at `nowMs`: not revoked and not expired. */
export function isSessionActive(
  session: Pick<SessionTiming, "expiresAt" | "revokedAt">,
  nowMs: number,
): boolean {
  return session.revokedAt === null && !isSessionExpired(session.expiresAt, nowMs);
}

/** Whether a session's `last_used_at` is stale enough (or unparseable) to roll expiry forward. */
export function shouldRollSession(lastUsedAtIso: string, nowMs: number): boolean {
  const lastUsedAtMs = Date.parse(lastUsedAtIso);
  return !Number.isFinite(lastUsedAtMs) || nowMs - lastUsedAtMs >= SESSION_ROLL_INTERVAL_MS;
}

/**
 * How long a session may last from `nowMs` without being used: 30 days, or the
 * time left until 90 days after sign-in. Zero when `createdAtIso` is unreadable.
 */
function remainingLifetimeMs(createdAtIso: string, nowMs: number): number {
  const endsAtMs = Date.parse(createdAtIso) + SESSION_MAX_AGE_MS;
  return Number.isFinite(endsAtMs) ? Math.max(0, Math.min(SESSION_TTL_MS, endsAtMs - nowMs)) : 0;
}

/** New last-used and expiry timestamps for a used session that began at `createdAtIso`. */
export function rollSession(
  createdAtIso: string,
  nowMs: number,
): { lastUsedAt: string; expiresAt: string } {
  return {
    lastUsedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + remainingLifetimeMs(createdAtIso, nowMs)).toISOString(),
  };
}

/** The session a cookie is written for: its raw token and when it began. */
export interface CookieSession {
  readonly token: string;
  readonly createdAt: string;
}

/**
 * Attaches a refreshed rolling session `Set-Cookie` header to a response when
 * `rolled` is true, unless the response is 401 or already includes a
 * `Set-Cookie` header (for example logout, password rotation, or explicit
 * session bootstrap).
 */
export function attachRolledSessionCookie(
  response: Response,
  session: CookieSession & { readonly rolled: boolean },
  options: SessionCookieOptions,
): Response {
  if (!session.rolled || response.status === 401 || response.headers.has("set-cookie")) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.append("set-cookie", buildSessionCookie(session, options));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Serializes the session cookie: HttpOnly, SameSite=Lax, root path, and a
 * Max-Age of 30 days or what is left of the session's 90 days.
 */
export function buildSessionCookie(
  session: CookieSession,
  options: SessionCookieOptions,
  nowMs: number = Date.now(),
): string {
  const parts = [
    `${sessionCookieName(options)}=${session.token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(remainingLifetimeMs(session.createdAt, nowMs) / 1000)}`,
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

/** Serializes a cookie-clearing header for logout and revocation flows. */
export function buildClearSessionCookie(options: SessionCookieOptions): string {
  const parts = [`${sessionCookieName(options)}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

/** Reads one cookie value from a Cookie request header; returns null if absent or empty. */
export function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (cookieHeader === null) {
    return null;
  }
  for (const segment of cookieHeader.split(";")) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const equals = trimmed.indexOf("=");
    if (equals <= 0) {
      continue;
    }
    if (trimmed.slice(0, equals).trim() !== name) {
      continue;
    }
    const value = trimmed.slice(equals + 1).trim();
    return value.length > 0 ? value : null;
  }
  return null;
}

/** Extracts the raw session token from a request's Cookie header. */
export function readSessionToken(request: Request, options: SessionCookieOptions): string | null {
  return parseCookieValue(request.headers.get("cookie"), sessionCookieName(options));
}

/** Generates the opaque token of a session that begins now, and the hash to store server-side. */
export async function issueSessionToken(): Promise<CookieSession & { readonly tokenHash: string }> {
  const token = generateSessionToken();
  return { token, tokenHash: await hashSessionToken(token), createdAt: new Date().toISOString() };
}
