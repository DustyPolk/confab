import { describe, expect, it } from "vitest";

import {
  SESSION_ROLL_INTERVAL_MS,
  SESSION_TTL_DAYS,
  SESSION_TTL_MS,
  SESSION_TTL_SECONDS,
  attachRolledSessionCookie,
  buildClearSessionCookie,
  buildSessionCookie,
  isSessionActive,
  isSessionExpired,
  parseCookieValue,
  rollSession,
  sessionCookieName,
  shouldRollSession,
} from "../../src/worker/auth/session";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const NOW_ISO = new Date(NOW).toISOString();
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
/** When a session that starts then expires if it is never used again. */
const firstExpiry = (nowMs: number): string => rollSession(new Date(nowMs).toISOString(), nowMs).expiresAt;

describe("session lifetime helpers", () => {
  it("defines a 30-day rolling session lifetime", () => {
    expect(SESSION_TTL_DAYS).toBe(30);
    expect(SESSION_TTL_SECONDS).toBe(2_592_000);
    expect(SESSION_TTL_MS).toBe(THIRTY_DAYS_MS);
  });

  it("names the Secure cookie with the __Host- prefix and the plain-HTTP cookie without it", () => {
    expect(sessionCookieName({ secure: true })).toBe("__Host-confab_session");
    expect(sessionCookieName({ secure: false })).toBe("confab_session");
  });

  it("computes expiry as 30 days after the injected current time", () => {
    expect(firstExpiry(NOW)).toBe(new Date(NOW + THIRTY_DAYS_MS).toISOString());
    expect(firstExpiry(NOW + 1000)).toBe(new Date(NOW + 1000 + THIRTY_DAYS_MS).toISOString());
  });

  it("treats a session as expired at and after the expiry instant", () => {
    const expiresAt = firstExpiry(NOW);
    expect(isSessionExpired(expiresAt, NOW)).toBe(false);
    expect(isSessionExpired(expiresAt, NOW + THIRTY_DAYS_MS - 1)).toBe(false);
    expect(isSessionExpired(expiresAt, NOW + THIRTY_DAYS_MS)).toBe(true);
    expect(isSessionExpired(expiresAt, NOW + THIRTY_DAYS_MS + 1)).toBe(true);
    expect(isSessionExpired("not-a-date", NOW)).toBe(true);
  });

  it("requires a session to be both unrevoked and unexpired", () => {
    const expiresAt = firstExpiry(NOW);
    expect(isSessionActive({ expiresAt, revokedAt: null }, NOW)).toBe(true);
    expect(isSessionActive({ expiresAt, revokedAt: null }, NOW + THIRTY_DAYS_MS)).toBe(false);
    expect(isSessionActive({ expiresAt, revokedAt: NOW_ISO }, NOW)).toBe(false);
    expect(isSessionActive({ expiresAt: "garbage", revokedAt: null }, NOW)).toBe(false);
  });

  it("rolls last-used and expiry forward from the current time", () => {
    const tenDaysLater = NOW + 10 * 24 * 60 * 60 * 1000;
    const rolled = rollSession(NOW_ISO, tenDaysLater);

    expect(rolled.lastUsedAt).toBe(new Date(tenDaysLater).toISOString());
    expect(rolled.expiresAt).toBe(new Date(tenDaysLater + THIRTY_DAYS_MS).toISOString());
    // Rolling is relative to now, not to the previous expiry.
    expect(rolled.expiresAt).not.toBe(firstExpiry(NOW));
  });

  it("never rolls expiry past 90 days after sign-in", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const signedInAt = "2026-01-01T00:00:00.000Z";
    const start = Date.parse(signedInAt);
    expect(rollSession(signedInAt, start + 60 * DAY_MS).expiresAt).toBe("2026-04-01T00:00:00.000Z");
    expect(rollSession(signedInAt, start + 61 * DAY_MS).expiresAt).toBe("2026-04-01T00:00:00.000Z");
    expect(rollSession(signedInAt, start + 89 * DAY_MS).expiresAt).toBe("2026-04-01T00:00:00.000Z");
    // A start that cannot be read is no reason to keep a session.
    expect(isSessionExpired(rollSession("not-a-date", start).expiresAt, start)).toBe(true);
  });

  it("defines a 1-hour session rolling interval and decides when rolling is due", () => {
    const ONE_HOUR_MS = 60 * 60 * 1000;
    expect(SESSION_ROLL_INTERVAL_MS).toBe(ONE_HOUR_MS);

    expect(shouldRollSession(NOW_ISO, NOW)).toBe(false);
    expect(shouldRollSession(NOW_ISO, NOW + ONE_HOUR_MS - 1)).toBe(false);
    // Clock skew backwards must not trigger unnecessary writes.
    expect(shouldRollSession(NOW_ISO, NOW - 5_000)).toBe(false);
    // Exact interval boundary and beyond must roll.
    expect(shouldRollSession(NOW_ISO, NOW + ONE_HOUR_MS)).toBe(true);
    expect(shouldRollSession(NOW_ISO, NOW + ONE_HOUR_MS + 1)).toBe(true);
    // Unparseable last_used_at triggers rolling to repair the timestamp.
    expect(shouldRollSession("not-a-date", NOW)).toBe(true);
    expect(shouldRollSession("", NOW)).toBe(true);
  });
});

describe("session cookie helpers", () => {
  it("attaches a refreshed Set-Cookie only when rolled, non-401, and not already set", async () => {
    const base = () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json", "x-custom": "1" },
      });

    // Unrolled response is returned untouched with no Set-Cookie.
    const unrolled = attachRolledSessionCookie(
      base(),
      { token: "sess_abc", createdAt: new Date().toISOString(), rolled: false },
      { secure: false },
    );
    expect(unrolled.headers.get("set-cookie")).toBeNull();

    // Rolled response gets the refreshed 30-day session cookie while preserving body and headers.
    const rolled = attachRolledSessionCookie(
      base(),
      { token: "sess_abc", createdAt: new Date().toISOString(), rolled: true },
      { secure: true },
    );
    expect(rolled.status).toBe(200);
    expect(rolled.headers.get("x-custom")).toBe("1");
    expect(rolled.headers.get("set-cookie")).toBe(
      "__Host-confab_session=sess_abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure",
    );
    expect(await rolled.json()).toEqual({ ok: true });

    // Existing Set-Cookie (e.g. logout clear cookie or rotated password-change cookie) is never overwritten or duplicated.
    const logoutResponse = new Response(JSON.stringify({ loggedOut: true }), {
      status: 200,
      headers: { "set-cookie": buildClearSessionCookie({ secure: false }) },
    });
    const afterLogout = attachRolledSessionCookie(
      logoutResponse,
      { token: "sess_abc", createdAt: new Date().toISOString(), rolled: true },
      { secure: false },
    );
    expect(afterLogout.headers.getSetCookie()).toEqual([
      "confab_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    ]);

    // 401 responses never receive a refreshed session cookie.
    const unauthorized = new Response(JSON.stringify({ error: { code: "unauthenticated" } }), {
      status: 401,
    });
    const after401 = attachRolledSessionCookie(
      unauthorized,
      { token: "sess_abc", createdAt: new Date().toISOString(), rolled: true },
      { secure: false },
    );
    expect(after401.headers.get("set-cookie")).toBeNull();
  });
  it("builds an HttpOnly, SameSite=Lax, root-scoped 30-day cookie", () => {
    const cookie = buildSessionCookie({ token: "sess_abc", createdAt: NOW_ISO }, { secure: false }, NOW);
    expect(cookie).toBe(
      "confab_session=sess_abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000",
    );
    expect(cookie).not.toContain("Secure");
  });

  it("ends the cookie with the session, 90 days after sign-in", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const maxAge = (daysAfterSignIn: number) =>
      /Max-Age=(\d+)/.exec(
        buildSessionCookie(
          { token: "sess_abc", createdAt: NOW_ISO },
          { secure: false },
          NOW + daysAfterSignIn * DAY_MS,
        ),
      )?.[1];
    expect(maxAge(60)).toBe("2592000");
    expect(maxAge(89)).toBe("86400");
    expect(maxAge(90)).toBe("0");
    expect(maxAge(91)).toBe("0");
  });

  it("adds Secure and the __Host- prefix in production configuration", () => {
    const cookie = buildSessionCookie({ token: "sess_abc", createdAt: NOW_ISO }, { secure: true }, NOW);
    expect(cookie.startsWith("__Host-confab_session=sess_abc; Path=/;")).toBe(true);
    expect(cookie).not.toContain("Domain=");
    expect(cookie).toContain("; Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("builds a cookie-clearing header for logout or revocation", () => {
    expect(buildClearSessionCookie({ secure: false })).toBe(
      "confab_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    );
    expect(buildClearSessionCookie({ secure: true })).toBe(
      "__Host-confab_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
    );
  });
});

describe("cookie header parsing", () => {
  const SESSION_COOKIE_NAME = "confab_session";

  it("finds a named cookie among multiple cookies", () => {
    expect(parseCookieValue("confab_session=sess_abc", SESSION_COOKIE_NAME)).toBe("sess_abc");
    expect(
      parseCookieValue("theme=dark; confab_session=sess_abc; other=1", SESSION_COOKIE_NAME),
    ).toBe("sess_abc");
    expect(
      parseCookieValue("  confab_session = sess_abc  ; theme=dark", SESSION_COOKIE_NAME),
    ).toBe("sess_abc");
  });

  it("returns null when the cookie is absent, empty, or the header is malformed", () => {
    expect(parseCookieValue(null, SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("", SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("theme=dark", SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("confab_session=", SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("confab_session", SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("confab_session_x=abc", SESSION_COOKIE_NAME)).toBeNull();
  });
});
