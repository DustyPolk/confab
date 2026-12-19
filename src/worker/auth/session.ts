/**
 * Session lifetime and cookie helpers.
 *
 * A session is a server-side record for one User with an opaque 256-bit random
 * token whose SHA-256 hash is stored. The raw token exists only in the client's
 * `HttpOnly; SameSite=Lax` cookie (`Secure` and `__Host-` prefixed in
 * production). Sessions last 30 rolling days from the most recent authenticated
 * request.
 */
import { generateSessionToken, hashSessionToken } from "../security/tokens";

export const SESSION_TTL_DAYS = 30;
export const SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 60 * 60;
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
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
  return options.secure ? "__Host-team_chat_session" : "team_chat_session";
}

/** Computes the rolling expiry timestamp 30 days after `nowMs`. */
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

/** New last-used and expiry timestamps for a rolling session extension. */
export function rollSession(nowMs: number): { lastUsedAt: string; expiresAt: string } {
  return {
    lastUsedAt: new Date(nowMs).toISOString(),
    expiresAt: computeSessionExpiry(nowMs),
  };
}

/**
 * Attaches a refreshed rolling session `Set-Cookie` header to a response when
 * `rolled` is true, unless the response is 401 or already includes a
 * `Set-Cookie` header (for example logout, password rotation, or explicit
 * session bootstrap).
 */
export function attachRolledSessionCookie(
  response: Response,
  session: { readonly token: string; readonly rolled: boolean },
  options: SessionCookieOptions,
): Response {
  if (!session.rolled || response.status === 401 || response.headers.has("set-cookie")) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.append("set-cookie", buildSessionCookie(session.token, options));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Serializes the session cookie: HttpOnly, SameSite=Lax, root path, 30-day Max-Age. */
export function buildSessionCookie(token: string, options: SessionCookieOptions): string {
  const parts = [
    `${sessionCookieName(options)}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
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

/** Generates a new opaque session token and the hash to store server-side. */
export async function issueSessionToken(): Promise<{ token: string; tokenHash: string }> {
  const token = generateSessionToken();
  return { token, tokenHash: await hashSessionToken(token) };
}
