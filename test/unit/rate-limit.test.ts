import { describe, expect, it } from "vitest";

import { evaluateRateLimit, type RateLimitWindow } from "../../src/worker/rate-limit";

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
    expect(() => evaluateRateLimit(null, WINDOW_START, { maxAttempts: 0, windowMs: 60_000 })).toThrow(
      RangeError,
    );
    expect(() => evaluateRateLimit(null, WINDOW_START, { maxAttempts: 3, windowMs: 0 })).toThrow(
      RangeError,
    );
    expect(() =>
      evaluateRateLimit(null, WINDOW_START, { maxAttempts: 3, windowMs: Number.NaN }),
    ).toThrow(RangeError);
  });
});
