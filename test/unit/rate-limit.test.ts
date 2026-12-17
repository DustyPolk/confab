import { describe, expect, it } from "vitest";

import {
  attachmentUploadRateLimitBucket,
  avatarUploadRateLimitBucket,
  channelCreateRateLimitBucket,
  evaluateRateLimit,
  inviteAcceptRateLimitBucket,
  inviteInspectRateLimitBucket,
  isRateLimitBucketExpired,
  passwordResetAcceptRateLimitBucket,
  passwordResetInspectRateLimitBucket,
  resolveRateLimitBucketWindowSeconds,
  setupRateLimitBucket,
  signInEmailRateLimitBucket,
  signInIpRateLimitBucket,
  type RateLimitWindow,
} from "../../src/worker/domain/rate-limit";

const LIMITS = { maxAttempts: 3, windowMs: 60_000 };
const WINDOW_START = Date.UTC(2026, 11, 16, 12, 0, 0);
const WINDOW_START_ISO = new Date(WINDOW_START).toISOString();

function existing(attempts: number): RateLimitWindow {
  return { windowStartedAtIso: WINDOW_START_ISO, attempts };
}

describe("evaluateRateLimit", () => {
  it("starts a new window and allows the first attempt", () => {
    const decision = evaluateRateLimit(null, WINDOW_START, LIMITS);
    expect(decision).toEqual({
      allowed: true,
      attempts: 1,
      windowStartedAtIso: WINDOW_START_ISO,
      retryAfterSeconds: 0,
    });
  });

  it("increments attempts within the active window", () => {
    const decision = evaluateRateLimit(existing(1), WINDOW_START + 10_000, LIMITS);
    expect(decision).toEqual({
      allowed: true,
      attempts: 2,
      windowStartedAtIso: WINDOW_START_ISO,
      retryAfterSeconds: 0,
    });
  });

  it("allows the attempt that reaches the limit and denies the next one", () => {
    const atLimit = evaluateRateLimit(existing(2), WINDOW_START + 10_000, LIMITS);
    expect(atLimit.allowed).toBe(true);
    expect(atLimit.attempts).toBe(3);

    const denied = evaluateRateLimit(existing(3), WINDOW_START + 10_000, LIMITS);
    expect(denied).toEqual({
      allowed: false,
      attempts: 3,
      windowStartedAtIso: WINDOW_START_ISO,
      retryAfterSeconds: 50,
    });
  });

  it("rounds Retry-After up to whole seconds", () => {
    expect(evaluateRateLimit(existing(3), WINDOW_START + 58_500, LIMITS).retryAfterSeconds).toBe(2);
    expect(evaluateRateLimit(existing(3), WINDOW_START + 59_999, LIMITS).retryAfterSeconds).toBe(1);
    expect(evaluateRateLimit(existing(3), WINDOW_START + 60_000, LIMITS)).toEqual({
      allowed: true,
      attempts: 1,
      windowStartedAtIso: new Date(WINDOW_START + 60_000).toISOString(),
      retryAfterSeconds: 0,
    });
  });

  it("starts a fresh window at the exact boundary and after it", () => {
    const atBoundary = evaluateRateLimit(null, WINDOW_START, LIMITS);
    expect(atBoundary.attempts).toBe(1);
    const afterBoundary = evaluateRateLimit(existing(3), WINDOW_START + 120_000, LIMITS);
    expect(afterBoundary.allowed).toBe(true);
    expect(afterBoundary.attempts).toBe(1);
    expect(afterBoundary.windowStartedAtIso).toBe(new Date(WINDOW_START + 120_000).toISOString());
  });

  it("keeps the window anchored when attempts are allowed", () => {
    const second = evaluateRateLimit(existing(1), WINDOW_START + 5_000, LIMITS);
    const third = evaluateRateLimit(
      { windowStartedAtIso: second.windowStartedAtIso, attempts: second.attempts },
      WINDOW_START + 20_000,
      LIMITS,
    );
    expect(third.windowStartedAtIso).toBe(WINDOW_START_ISO);
    expect(third.attempts).toBe(3);
  });

  it("rejects invalid limits instead of silently disabling throttling", () => {
    expect(() =>
      evaluateRateLimit(null, WINDOW_START, { maxAttempts: 0, windowMs: 60_000 }),
    ).toThrow(RangeError);
    expect(() => evaluateRateLimit(null, WINDOW_START, { maxAttempts: 3, windowMs: 0 })).toThrow(
      RangeError,
    );
    expect(() =>
      evaluateRateLimit(null, WINDOW_START, { maxAttempts: 3, windowMs: Number.NaN }),
    ).toThrow(RangeError);
  });
});

describe("partitioned rate-limit bucket keys and expiry math", () => {
  it("builds distinct composite keys for IP, email, and Member-scoped buckets", () => {
    expect(setupRateLimitBucket("203.0.113.10")).toBe("setup:203.0.113.10");
    expect(signInIpRateLimitBucket("203.0.113.10")).toBe("sign_in_ip:203.0.113.10");
    expect(signInEmailRateLimitBucket("admin@example.test")).toBe(
      "sign_in_email:admin@example.test",
    );
    expect(inviteInspectRateLimitBucket("2001:db8::1")).toBe("invite_inspect:2001:db8::1");
    expect(inviteAcceptRateLimitBucket("direct")).toBe("invite_accept:direct");
    expect(passwordResetInspectRateLimitBucket("203.0.113.10")).toBe(
      "password_reset_inspect:203.0.113.10",
    );
    expect(passwordResetAcceptRateLimitBucket("203.0.113.10")).toBe(
      "password_reset_accept:203.0.113.10",
    );
    expect(channelCreateRateLimitBucket("usr_123")).toBe("channel_create:usr_123");
    expect(attachmentUploadRateLimitBucket("usr_123")).toBe("attachment_upload:usr_123");
    expect(avatarUploadRateLimitBucket("usr_123")).toBe("avatar_upload:usr_123");
  });

  it("resolves per-bucket expiry windows from configuration and falls back safely for legacy/unknown keys", () => {
    const env = {
      SETUP_RATE_LIMIT_WINDOW_SECONDS: "120",
      SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: "60",
      SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS: "300",
      CHANNEL_CREATE_RATE_LIMIT_WINDOW_SECONDS: "180",
      ATTACHMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "240",
      AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "360",
    };

    expect(resolveRateLimitBucketWindowSeconds("setup:203.0.113.1", env)).toBe(120);
    expect(resolveRateLimitBucketWindowSeconds("sign_in_email:a@b.test", env)).toBe(60);
    expect(resolveRateLimitBucketWindowSeconds("sign_in_ip:203.0.113.1", env)).toBe(300);
    expect(resolveRateLimitBucketWindowSeconds("channel_create:usr_1", env)).toBe(180);
    expect(resolveRateLimitBucketWindowSeconds("attachment_upload:usr_1", env)).toBe(240);
    expect(resolveRateLimitBucketWindowSeconds("avatar_upload:usr_1", env)).toBe(360);
    // Legacy V1 unpartitioned bucket names map to their matching policy or max window.
    expect(resolveRateLimitBucketWindowSeconds("setup", env)).toBe(120);
    expect(resolveRateLimitBucketWindowSeconds("sign_in", env)).toBe(60);
    // Unknown buckets stay bounded by the maximum policy window so active unknown rows aren't dropped early.
    expect(resolveRateLimitBucketWindowSeconds("unknown_bucket:x", env)).toBe(900);
  });

  it("marks a bucket expired at and after its window boundary, or when its timestamp is invalid", () => {
    expect(isRateLimitBucketExpired(WINDOW_START_ISO, 60, WINDOW_START + 59_999)).toBe(false);
    expect(isRateLimitBucketExpired(WINDOW_START_ISO, 60, WINDOW_START + 60_000)).toBe(true);
    expect(isRateLimitBucketExpired(WINDOW_START_ISO, 60, WINDOW_START + 120_000)).toBe(true);
    expect(isRateLimitBucketExpired("not-a-date", 60, WINDOW_START)).toBe(true);
  });
});
