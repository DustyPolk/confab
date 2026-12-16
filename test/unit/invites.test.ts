import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  ADMIN_INVITES_PATH,
  INVITE_PATH,
  inviteLinkFragment,
  parseInviteTokenFromFragment,
} from "../../src/shared/invite-link";
import {
  computeInviteExpiry,
  deriveInviteStatus,
  INVITE_TTL_DAYS,
  INVITE_TTL_MS,
  INVITE_TTL_SECONDS,
  isInviteExpired,
  isInvitePending,
} from "../../src/worker/auth/invite";
import {
  generateInviteToken,
  hashInviteToken,
  INVITE_TOKEN_PREFIX,
} from "../../src/worker/security/tokens";

const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);
const NOW_ISO = new Date(NOW_MS).toISOString();

describe("invite lifetime constants", () => {
  it("expire invites after exactly 7 days", () => {
    expect(INVITE_TTL_DAYS).toBe(7);
    expect(INVITE_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(INVITE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe("computeInviteExpiry", () => {
  it("returns an ISO timestamp exactly 7 days after the supplied time", () => {
    expect(NOW_ISO).toBe("2026-01-15T12:00:00.000Z");
    expect(computeInviteExpiry(NOW_MS)).toBe("2026-01-22T12:00:00.000Z");
    expect(computeInviteExpiry(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe("2027-01-07T23:59:59.000Z");
  });

  it("uses the injected time rather than the system clock", () => {
    const past = Date.UTC(2020, 0, 1, 0, 0, 0);
    expect(computeInviteExpiry(past)).toBe("2020-01-08T00:00:00.000Z");
  });
});

describe("isInviteExpired", () => {
  const expiresAt = "2026-01-22T12:00:00.000Z";
  const expiresAtMs = Date.parse(expiresAt);

  it("is false before the expiry instant and true at or after it", () => {
    expect(isInviteExpired(expiresAt, expiresAtMs - 1)).toBe(false);
    expect(isInviteExpired(expiresAt, expiresAtMs)).toBe(true);
    expect(isInviteExpired(expiresAt, expiresAtMs + 1)).toBe(true);
  });

  it("treats unparseable expiry values as expired", () => {
    expect(isInviteExpired("not-a-date", NOW_MS)).toBe(true);
    expect(isInviteExpired("", NOW_MS)).toBe(true);
  });
});

describe("deriveInviteStatus", () => {
  const pending = { expiresAt: "2026-01-22T12:00:00.000Z", usedAt: null, revokedAt: null };

  it("derives pending, expired, used, and revoked states from timestamps", () => {
    expect(deriveInviteStatus(pending, NOW_MS)).toBe("pending");
    expect(deriveInviteStatus(pending, Date.parse("2026-01-22T12:00:00.000Z"))).toBe("expired");
    expect(
      deriveInviteStatus({ ...pending, usedAt: "2026-01-16T00:00:00.000Z" }, NOW_MS),
    ).toBe("used");
    expect(
      deriveInviteStatus({ ...pending, revokedAt: "2026-01-16T00:00:00.000Z" }, NOW_MS),
    ).toBe("revoked");
  });

  it("keeps consumption and revocation as terminal states after expiry", () => {
    const afterExpiry = Date.parse("2026-02-01T00:00:00.000Z");
    expect(
      deriveInviteStatus(
        {
          expiresAt: pending.expiresAt,
          usedAt: "2026-01-16T00:00:00.000Z",
          revokedAt: null,
        },
        afterExpiry,
      ),
    ).toBe("used");
    expect(
      deriveInviteStatus(
        {
          expiresAt: pending.expiresAt,
          usedAt: null,
          revokedAt: "2026-01-16T00:00:00.000Z",
        },
        afterExpiry,
      ),
    ).toBe("revoked");
  });

  it("prefers used over revoked if both timestamps are present", () => {
    expect(
      deriveInviteStatus(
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
      deriveInviteStatus({ expiresAt: "bogus", usedAt: null, revokedAt: null }, NOW_MS),
    ).toBe("expired");
  });
});

describe("isInvitePending", () => {
  it("is true only for an unused, unrevoked invite before its expiry", () => {
    const expiresAt = "2026-01-22T12:00:00.000Z";
    expect(isInvitePending({ expiresAt, usedAt: null, revokedAt: null }, NOW_MS)).toBe(true);
    expect(
      isInvitePending({ expiresAt, usedAt: "2026-01-16T00:00:00.000Z", revokedAt: null }, NOW_MS),
    ).toBe(false);
    expect(
      isInvitePending({ expiresAt, usedAt: null, revokedAt: "2026-01-16T00:00:00.000Z" }, NOW_MS),
    ).toBe(false);
    expect(isInvitePending({ expiresAt, usedAt: null, revokedAt: null }, Date.parse(expiresAt))).toBe(
      false,
    );
  });
});

describe("invite tokens", () => {
  it("generates 256-bit opaque tokens with the invite prefix", () => {
    expect(INVITE_TOKEN_PREFIX).toBe("inv_");
    const token = generateInviteToken();
    expect(token).toMatch(/^inv_[A-Za-z0-9_-]{43}$/);
    expect(generateInviteToken()).not.toBe(token);
  });

  it("hashes tokens with SHA-256 for at-rest storage", async () => {
    const token = "inv_known_test_token";
    const expected = createHash("sha256").update(token, "utf8").digest("hex");
    const hash = await hashInviteToken(token);
    expect(hash).toBe(expected);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
  });
});

describe("invite link fragments", () => {
  it("uses the /invite and /admin/invites SPA paths", () => {
    expect(INVITE_PATH).toBe("/invite");
    expect(ADMIN_INVITES_PATH).toBe("/admin/invites");
  });

  it("builds the raw token as a URL fragment", () => {
    expect(inviteLinkFragment("inv_abc")).toBe("#inv_abc");
  });

  it("reads the token from the URL fragment", () => {
    expect(parseInviteTokenFromFragment("#inv_abc")).toBe("inv_abc");
    expect(parseInviteTokenFromFragment("#inv_a%2Db")).toBe("inv_a-b");
    expect(parseInviteTokenFromFragment("inv_abc")).toBe("inv_abc");
    expect(parseInviteTokenFromFragment("#  inv_abc  ")).toBe("inv_abc");
  });

  it("returns null for missing, blank, or malformed fragments", () => {
    expect(parseInviteTokenFromFragment("")).toBeNull();
    expect(parseInviteTokenFromFragment("#")).toBeNull();
    expect(parseInviteTokenFromFragment("#   ")).toBeNull();
    expect(parseInviteTokenFromFragment("#%20%20")).toBeNull();
    expect(parseInviteTokenFromFragment("#inv_bad\u0007token")).toBeNull();
  });
});
