import { describe, expect, it } from "vitest";

import {
  SESSION_ROLL_INTERVAL_MS,
  SESSION_TTL_DAYS,
  SESSION_TTL_MS,
  SESSION_TTL_SECONDS,
  attachRolledSessionCookie,
  buildClearSessionCookie,
  buildSessionCookie,
  computeSessionExpiry,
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

describe("session lifetime helpers", () => {
  it("defines a 30-day rolling session lifetime", () => {
    expect(SESSION_TTL_DAYS).toBe(30);
    expect(SESSION_TTL_SECONDS).toBe(2_592_000);
    expect(SESSION_TTL_MS).toBe(THIRTY_DAYS_MS);
  });

  it("names the Secure cookie with the __Host- prefix and the plain-HTTP cookie without it", () => {
    expect(sessionCookieName({ secure: true })).toBe("__Host-team_chat_session");
    expect(sessionCookieName({ secure: false })).toBe("team_chat_session");
  });

  it("computes expiry as 30 days after the injected current time", () => {
    expect(computeSessionExpiry(NOW)).toBe(new Date(NOW + THIRTY_DAYS_MS).toISOString());
    expect(computeSessionExpiry(NOW + 1000)).toBe(new Date(NOW + 1000 + THIRTY_DAYS_MS).toISOString());
  });

  it("treats a session as expired at and after the expiry instant", () => {
    const expiresAt = computeSessionExpiry(NOW);
    expect(isSessionExpired(expiresAt, NOW)).toBe(false);
    expect(isSessionExpired(expiresAt, NOW + THIRTY_DAYS_MS - 1)).toBe(false);
    expect(isSessionExpired(expiresAt, NOW + THIRTY_DAYS_MS)).toBe(true);
    expect(isSessionExpired(expiresAt, NOW + THIRTY_DAYS_MS + 1)).toBe(true);
    expect(isSessionExpired("not-a-date", NOW)).toBe(true);
  });

  it("requires a session to be both unrevoked and unexpired", () => {
    const expiresAt = computeSessionExpiry(NOW);
    expect(isSessionActive({ expiresAt, revokedAt: null }, NOW)).toBe(true);
    expect(isSessionActive({ expiresAt, revokedAt: null }, NOW + THIRTY_DAYS_MS)).toBe(false);
    expect(isSessionActive({ expiresAt, revokedAt: NOW_ISO }, NOW)).toBe(false);
    expect(isSessionActive({ expiresAt: "garbage", revokedAt: null }, NOW)).toBe(false);
  });

  it("rolls last-used and expiry forward from the current time", () => {
    const tenDaysLater = NOW + 10 * 24 * 60 * 60 * 1000;
    const rolled = rollSession(tenDaysLater);

    expect(rolled.lastUsedAt).toBe(new Date(tenDaysLater).toISOString());
    expect(rolled.expiresAt).toBe(new Date(tenDaysLater + THIRTY_DAYS_MS).toISOString());
    // Rolling is relative to now, not to the previous expiry.
    expect(rolled.expiresAt).not.toBe(computeSessionExpiry(NOW));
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
      { token: "sess_abc", rolled: false },
      { secure: false },
    );
    expect(unrolled.headers.get("set-cookie")).toBeNull();

    // Rolled response gets the refreshed 30-day session cookie while preserving body and headers.
    const rolled = attachRolledSessionCookie(
      base(),
      { token: "sess_abc", rolled: true },
      { secure: true },
    );
    expect(rolled.status).toBe(200);
    expect(rolled.headers.get("x-custom")).toBe("1");
    expect(rolled.headers.get("set-cookie")).toBe(
      "__Host-team_chat_session=sess_abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure",
    );
    expect(await rolled.json()).toEqual({ ok: true });

    // Existing Set-Cookie (e.g. logout clear cookie or rotated password-change cookie) is never overwritten or duplicated.
    const logoutResponse = new Response(JSON.stringify({ loggedOut: true }), {
      status: 200,
      headers: { "set-cookie": buildClearSessionCookie({ secure: false }) },
    });
    const afterLogout = attachRolledSessionCookie(
      logoutResponse,
      { token: "sess_abc", rolled: true },
      { secure: false },
    );
    expect(afterLogout.headers.getSetCookie()).toEqual([
      "team_chat_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    ]);

    // 401 responses never receive a refreshed session cookie.
    const unauthorized = new Response(JSON.stringify({ error: { code: "unauthenticated" } }), {
      status: 401,
    });
    const after401 = attachRolledSessionCookie(
      unauthorized,
      { token: "sess_abc", rolled: true },
      { secure: false },
    );
    expect(after401.headers.get("set-cookie")).toBeNull();
  });
  it("builds an HttpOnly, SameSite=Lax, root-scoped 30-day cookie", () => {
    const cookie = buildSessionCookie("sess_abc", { secure: false });
    expect(cookie).toBe(
      "team_chat_session=sess_abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000",
    );
    expect(cookie).not.toContain("Secure");
  });

  it("adds Secure and the __Host- prefix in production configuration", () => {
    const cookie = buildSessionCookie("sess_abc", { secure: true });
    expect(cookie.startsWith("__Host-team_chat_session=sess_abc; Path=/;")).toBe(true);
    expect(cookie).not.toContain("Domain=");
    expect(cookie).toContain("; Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("builds a cookie-clearing header for logout or revocation", () => {
    expect(buildClearSessionCookie({ secure: false })).toBe(
      "team_chat_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    );
    expect(buildClearSessionCookie({ secure: true })).toBe(
      "__Host-team_chat_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
    );
  });
});

describe("cookie header parsing", () => {
  const SESSION_COOKIE_NAME = "team_chat_session";

  it("finds a named cookie among multiple cookies", () => {
    expect(parseCookieValue("team_chat_session=sess_abc", SESSION_COOKIE_NAME)).toBe("sess_abc");
    expect(
      parseCookieValue("theme=dark; team_chat_session=sess_abc; other=1", SESSION_COOKIE_NAME),
    ).toBe("sess_abc");
    expect(
      parseCookieValue("  team_chat_session = sess_abc  ; theme=dark", SESSION_COOKIE_NAME),
    ).toBe("sess_abc");
  });

  it("returns null when the cookie is absent, empty, or the header is malformed", () => {
    expect(parseCookieValue(null, SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("", SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("theme=dark", SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("team_chat_session=", SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("team_chat_session", SESSION_COOKIE_NAME)).toBeNull();
    expect(parseCookieValue("team_chat_session_x=abc", SESSION_COOKIE_NAME)).toBeNull();
  });
});
