import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { ADMIN_MEMBERS_PATH, ADMIN_WORKSPACE_PATH } from "../../src/shared/admin-routes";
import {
  parseResetTokenFromFragment,
  RESET_PATH,
  resetLinkFragment,
} from "../../src/shared/reset-link";
import {
  computePasswordResetExpiry,
  derivePasswordResetStatus,
  isPasswordResetExpired,
  isPasswordResetPending,
  PASSWORD_RESET_TTL_DAYS,
  PASSWORD_RESET_TTL_MS,
  PASSWORD_RESET_TTL_SECONDS,
} from "../../src/worker/auth/password-reset";
import {
  generatePasswordResetToken,
  hashPasswordResetToken,
  PASSWORD_RESET_TOKEN_PREFIX,
} from "../../src/worker/security/tokens";

const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);
const NOW_ISO = new Date(NOW_MS).toISOString();

describe("password reset lifetime constants", () => {
  it("expire reset links after exactly 7 days", () => {
    expect(PASSWORD_RESET_TTL_DAYS).toBe(7);
    expect(PASSWORD_RESET_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(PASSWORD_RESET_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe("computePasswordResetExpiry", () => {
  it("returns an ISO timestamp exactly 7 days after the supplied time", () => {
    expect(NOW_ISO).toBe("2026-01-15T12:00:00.000Z");
    expect(computePasswordResetExpiry(NOW_MS)).toBe("2026-01-22T12:00:00.000Z");
    expect(computePasswordResetExpiry(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe(
      "2027-01-07T23:59:59.000Z",
    );
  });

  it("uses the injected time rather than the system clock", () => {
    const past = Date.UTC(2020, 0, 1, 0, 0, 0);
    expect(computePasswordResetExpiry(past)).toBe("2020-01-08T00:00:00.000Z");
  });
});

describe("isPasswordResetExpired", () => {
  const expiresAt = "2026-01-22T12:00:00.000Z";
  const expiresAtMs = Date.parse(expiresAt);

  it("is false before the expiry instant and true at or after it", () => {
    expect(isPasswordResetExpired(expiresAt, expiresAtMs - 1)).toBe(false);
    expect(isPasswordResetExpired(expiresAt, expiresAtMs)).toBe(true);
    expect(isPasswordResetExpired(expiresAt, expiresAtMs + 1)).toBe(true);
  });

  it("treats unparseable expiry values as expired", () => {
    expect(isPasswordResetExpired("not-a-date", NOW_MS)).toBe(true);
    expect(isPasswordResetExpired("", NOW_MS)).toBe(true);
  });
});

describe("derivePasswordResetStatus", () => {
  const pending = { expiresAt: "2026-01-22T12:00:00.000Z", usedAt: null, revokedAt: null };

  it("derives pending, expired, used, and revoked states from timestamps", () => {
    expect(derivePasswordResetStatus(pending, NOW_MS)).toBe("pending");
    expect(derivePasswordResetStatus(pending, Date.parse("2026-01-22T12:00:00.000Z"))).toBe(
      "expired",
    );
    expect(
      derivePasswordResetStatus({ ...pending, usedAt: "2026-01-16T00:00:00.000Z" }, NOW_MS),
    ).toBe("used");
    expect(
      derivePasswordResetStatus({ ...pending, revokedAt: "2026-01-16T00:00:00.000Z" }, NOW_MS),
    ).toBe("revoked");
  });

  it("keeps consumption and revocation terminal after expiry", () => {
    const afterExpiry = Date.parse("2026-02-01T00:00:00.000Z");
    expect(
      derivePasswordResetStatus(
        { expiresAt: pending.expiresAt, usedAt: "2026-01-16T00:00:00.000Z", revokedAt: null },
        afterExpiry,
      ),
    ).toBe("used");
    expect(
      derivePasswordResetStatus(
        { expiresAt: pending.expiresAt, usedAt: null, revokedAt: "2026-01-16T00:00:00.000Z" },
        afterExpiry,
      ),
    ).toBe("revoked");
  });

  it("prefers used over revoked if both timestamps are present", () => {
    expect(
      derivePasswordResetStatus(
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
      derivePasswordResetStatus({ expiresAt: "bogus", usedAt: null, revokedAt: null }, NOW_MS),
    ).toBe("expired");
  });
});

describe("isPasswordResetPending", () => {
  it("is true only for an unused, unrevoked reset link before its expiry", () => {
    const expiresAt = "2026-01-22T12:00:00.000Z";
    expect(isPasswordResetPending({ expiresAt, usedAt: null, revokedAt: null }, NOW_MS)).toBe(true);
    expect(
      isPasswordResetPending(
        { expiresAt, usedAt: "2026-01-16T00:00:00.000Z", revokedAt: null },
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      isPasswordResetPending(
        { expiresAt, usedAt: null, revokedAt: "2026-01-16T00:00:00.000Z" },
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      isPasswordResetPending({ expiresAt, usedAt: null, revokedAt: null }, Date.parse(expiresAt)),
    ).toBe(false);
  });
});

describe("password reset tokens", () => {
  it("generates 256-bit opaque tokens with the reset prefix", () => {
    expect(PASSWORD_RESET_TOKEN_PREFIX).toBe("rst_");
    const token = generatePasswordResetToken();
    expect(token).toMatch(/^rst_[A-Za-z0-9_-]{43}$/);
    expect(generatePasswordResetToken()).not.toBe(token);
  });

  it("hashes reset tokens with SHA-256 for at-rest storage", async () => {
    const token = "rst_known_test_token";
    const expected = createHash("sha256").update(token, "utf8").digest("hex");
    const hash = await hashPasswordResetToken(token);
    expect(hash).toBe(expected);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
  });
});

describe("password reset link fragments", () => {
  it("uses the /reset, /admin/members, and /admin/workspace SPA paths", () => {
    expect(RESET_PATH).toBe("/reset");
    expect(ADMIN_MEMBERS_PATH).toBe("/admin/members");
    expect(ADMIN_WORKSPACE_PATH).toBe("/admin/workspace");
  });

  it("builds the raw token as a URL fragment", () => {
    expect(resetLinkFragment("rst_abc")).toBe("#rst_abc");
  });

  it("reads the token from the URL fragment", () => {
    expect(parseResetTokenFromFragment("#rst_abc")).toBe("rst_abc");
    expect(parseResetTokenFromFragment("#rst_a%2Db")).toBe("rst_a-b");
    expect(parseResetTokenFromFragment("rst_abc")).toBe("rst_abc");
    expect(parseResetTokenFromFragment("#  rst_abc  ")).toBe("rst_abc");
  });

  it("returns null for missing, blank, or malformed fragments", () => {
    expect(parseResetTokenFromFragment("")).toBeNull();
    expect(parseResetTokenFromFragment("#")).toBeNull();
    expect(parseResetTokenFromFragment("#   ")).toBeNull();
    expect(parseResetTokenFromFragment("#%20%20")).toBeNull();
    expect(parseResetTokenFromFragment("#rst_bad\u0007token")).toBeNull();
  });
});
