import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  buildOneTimeTokenLink,
  INVITE_PATH,
  oneTimeTokenFragment,
  parseOneTimeTokenFromFragment,
  RESET_PATH,
} from "../../src/shared/one-time-token-link";
import {
  computeOneTimeTokenExpiry,
  deriveOneTimeTokenStatus,
  isOneTimeTokenExpired,
  isOneTimeTokenPending,
  TOKEN_LINK_TTL_DAYS,
  TOKEN_LINK_TTL_MS,
  TOKEN_LINK_TTL_SECONDS,
} from "../../src/worker/auth/one-time-token";
import {
  generateInviteToken,
  generatePasswordResetToken,
  hashInviteToken,
  hashPasswordResetToken,
  INVITE_TOKEN_PREFIX,
  PASSWORD_RESET_TOKEN_PREFIX,
} from "../../src/worker/security/tokens";

const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);
const NOW_ISO = new Date(NOW_MS).toISOString();

describe("one-time token link lifetime constants", () => {
  it("expire one-time token links after exactly 7 days", () => {
    expect(TOKEN_LINK_TTL_DAYS).toBe(7);
    expect(TOKEN_LINK_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(TOKEN_LINK_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe("computeOneTimeTokenExpiry", () => {
  it("returns an ISO timestamp exactly 7 days after the supplied time", () => {
    expect(NOW_ISO).toBe("2026-01-15T12:00:00.000Z");
    expect(computeOneTimeTokenExpiry(NOW_MS)).toBe("2026-01-22T12:00:00.000Z");
    expect(computeOneTimeTokenExpiry(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe(
      "2027-01-07T23:59:59.000Z",
    );
  });

  it("uses the injected time rather than the system clock", () => {
    const past = Date.UTC(2020, 0, 1, 0, 0, 0);
    expect(computeOneTimeTokenExpiry(past)).toBe("2020-01-08T00:00:00.000Z");
  });
});

describe("isOneTimeTokenExpired", () => {
  const expiresAt = "2026-01-22T12:00:00.000Z";
  const expiresAtMs = Date.parse(expiresAt);

  it("is false before the expiry instant and true at or after it", () => {
    expect(isOneTimeTokenExpired(expiresAt, expiresAtMs - 1)).toBe(false);
    expect(isOneTimeTokenExpired(expiresAt, expiresAtMs)).toBe(true);
    expect(isOneTimeTokenExpired(expiresAt, expiresAtMs + 1)).toBe(true);
  });

  it("treats unparseable expiry values as expired", () => {
    expect(isOneTimeTokenExpired("not-a-date", NOW_MS)).toBe(true);
    expect(isOneTimeTokenExpired("", NOW_MS)).toBe(true);
  });
});

describe("deriveOneTimeTokenStatus", () => {
  const pending = { expiresAt: "2026-01-22T12:00:00.000Z", usedAt: null, revokedAt: null };

  it("derives pending, expired, used, and revoked states from timestamps", () => {
    expect(deriveOneTimeTokenStatus(pending, NOW_MS)).toBe("pending");
    expect(deriveOneTimeTokenStatus(pending, Date.parse("2026-01-22T12:00:00.000Z"))).toBe(
      "expired",
    );
    expect(
      deriveOneTimeTokenStatus({ ...pending, usedAt: "2026-01-16T00:00:00.000Z" }, NOW_MS),
    ).toBe("used");
    expect(
      deriveOneTimeTokenStatus({ ...pending, revokedAt: "2026-01-16T00:00:00.000Z" }, NOW_MS),
    ).toBe("revoked");
  });

  it("keeps consumption and revocation as terminal states after expiry", () => {
    const afterExpiry = Date.parse("2026-02-01T00:00:00.000Z");
    expect(
      deriveOneTimeTokenStatus(
        { expiresAt: pending.expiresAt, usedAt: "2026-01-16T00:00:00.000Z", revokedAt: null },
        afterExpiry,
      ),
    ).toBe("used");
    expect(
      deriveOneTimeTokenStatus(
        { expiresAt: pending.expiresAt, usedAt: null, revokedAt: "2026-01-16T00:00:00.000Z" },
        afterExpiry,
      ),
    ).toBe("revoked");
  });

  it("prefers used over revoked if both timestamps are present", () => {
    expect(
      deriveOneTimeTokenStatus(
        {
          expiresAt: pending.expiresAt,
          usedAt: "2026-01-16T00:00:00.000Z",
          revokedAt: "2026-01-17T00:00:00.000Z",
        },
        NOW_MS,
      ),
    ).toBe("used");
  });

  it("treats unparseable expiry timestamps as expired", () => {
    expect(
      deriveOneTimeTokenStatus({ expiresAt: "bogus", usedAt: null, revokedAt: null }, NOW_MS),
    ).toBe("expired");
  });
});

describe("isOneTimeTokenPending", () => {
  it("is true only for an unused, unrevoked token link before its expiry", () => {
    const expiresAt = "2026-01-22T12:00:00.000Z";
    expect(isOneTimeTokenPending({ expiresAt, usedAt: null, revokedAt: null }, NOW_MS)).toBe(true);
    expect(
      isOneTimeTokenPending(
        { expiresAt, usedAt: "2026-01-16T00:00:00.000Z", revokedAt: null },
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      isOneTimeTokenPending(
        { expiresAt, usedAt: null, revokedAt: "2026-01-16T00:00:00.000Z" },
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      isOneTimeTokenPending({ expiresAt, usedAt: null, revokedAt: null }, Date.parse(expiresAt)),
    ).toBe(false);
  });
});

describe("one-time tokens", () => {
  it("generates 256-bit opaque Invite and password-reset tokens with distinct prefixes", () => {
    expect(INVITE_TOKEN_PREFIX).toBe("inv_");
    const inviteToken = generateInviteToken();
    expect(inviteToken).toMatch(/^inv_[A-Za-z0-9_-]{43}$/);
    expect(generateInviteToken()).not.toBe(inviteToken);

    expect(PASSWORD_RESET_TOKEN_PREFIX).toBe("rst_");
    const resetToken = generatePasswordResetToken();
    expect(resetToken).toMatch(/^rst_[A-Za-z0-9_-]{43}$/);
    expect(generatePasswordResetToken()).not.toBe(resetToken);
  });

  it("hashes Invite and password-reset tokens with SHA-256 for at-rest storage", async () => {
    const inviteToken = "inv_known_test_token";
    const expectedInviteHash = createHash("sha256").update(inviteToken, "utf8").digest("hex");
    const inviteHash = await hashInviteToken(inviteToken);
    expect(inviteHash).toBe(expectedInviteHash);
    expect(inviteHash).toMatch(/^[0-9a-f]{64}$/);
    expect(inviteHash).not.toContain(inviteToken);

    const resetToken = "rst_known_test_token";
    const expectedResetHash = createHash("sha256").update(resetToken, "utf8").digest("hex");
    const resetHash = await hashPasswordResetToken(resetToken);
    expect(resetHash).toBe(expectedResetHash);
    expect(resetHash).toMatch(/^[0-9a-f]{64}$/);
    expect(resetHash).not.toContain(resetToken);
  });
});

describe("one-time token link fragments", () => {
  it("builds URL fragments and full Invite and password-reset links from SPA routes", () => {
    expect(INVITE_PATH).toBe("/invite");
    expect(RESET_PATH).toBe("/reset");
    expect(oneTimeTokenFragment("inv_abc")).toBe("#inv_abc");
    expect(oneTimeTokenFragment("rst_abc")).toBe("#rst_abc");
    expect(buildOneTimeTokenLink("https://chat.example.com", INVITE_PATH, "inv_abc")).toBe(
      "https://chat.example.com/invite#inv_abc",
    );
    expect(buildOneTimeTokenLink("https://chat.example.com", RESET_PATH, "rst_abc")).toBe(
      "https://chat.example.com/reset#rst_abc",
    );
  });

  it("reads tokens from URL fragments with or without leading hash and percent-encoding", () => {
    expect(parseOneTimeTokenFromFragment("#inv_abc")).toBe("inv_abc");
    expect(parseOneTimeTokenFromFragment("#inv_a%2Db")).toBe("inv_a-b");
    expect(parseOneTimeTokenFromFragment("rst_abc")).toBe("rst_abc");
    expect(parseOneTimeTokenFromFragment("#  rst_abc  ")).toBe("rst_abc");
    expect(parseOneTimeTokenFromFragment("#%E0%A4%A")).toBe("%E0%A4%A");
  });

  it("returns null for missing, blank, or control-character fragments", () => {
    expect(parseOneTimeTokenFromFragment("")).toBeNull();
    expect(parseOneTimeTokenFromFragment("#")).toBeNull();
    expect(parseOneTimeTokenFromFragment("#   ")).toBeNull();
    expect(parseOneTimeTokenFromFragment("#%20%20")).toBeNull();
    expect(parseOneTimeTokenFromFragment("#inv_bad\u0007token")).toBeNull();
    expect(parseOneTimeTokenFromFragment("#rst_bad\u001ftoken")).toBeNull();
    expect(parseOneTimeTokenFromFragment("#rst_bad\u007ftoken")).toBeNull();
  });
});
