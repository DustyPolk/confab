import { describe, expect, it } from "vitest";

import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_DAYS,
  SESSION_TTL_MS,
  SESSION_TTL_SECONDS,
  buildClearSessionCookie,
  buildSessionCookie,
  computeSessionExpiry,
  isSessionActive,
  isSessionExpired,
  parseCookieValue,
  rollSession,
} from "../../src/worker/auth/session";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const NOW_ISO = new Date(NOW).toISOString();
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

describe("session lifetime helpers", () => {
  it("defines a 30-day rolling session lifetime", () => {
    expect(SESSION_TTL_DAYS).toBe(30);
    expect(SESSION_TTL_SECONDS).toBe(2_592_000);
    expect(SESSION_TTL_MS).toBe(THIRTY_DAYS_MS);
    expect(SESSION_COOKIE_NAME).toBe("team_chat_session");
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
});

describe("session cookie helpers", () => {
  it("builds an HttpOnly, SameSite=Lax, root-scoped 30-day cookie", () => {
    const cookie = buildSessionCookie("sess_abc", { secure: false });
    expect(cookie).toBe(
      "team_chat_session=sess_abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000",
    );
    expect(cookie).not.toContain("Secure");
  });

  it("adds Secure in production configuration", () => {
    const cookie = buildSessionCookie("sess_abc", { secure: true });
    expect(cookie).toContain("; Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("builds a cookie-clearing header for logout or revocation", () => {
    expect(buildClearSessionCookie({ secure: false })).toBe(
      "team_chat_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    );
    expect(buildClearSessionCookie({ secure: true })).toContain("; Secure");
  });
});

describe("cookie header parsing", () => {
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
