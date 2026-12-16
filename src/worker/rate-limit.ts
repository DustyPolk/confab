/**
 * Pure fixed-window rate-limit arithmetic. Time is passed in explicitly so the
 * window and Retry-After behavior are unit-testable without a production clock.
 */

export interface RateLimitLimits {
  maxAttempts: number;
  windowMs: number;
}

export interface RateLimitWindow {
  /** ISO 8601 timestamp when the current window started. */
  windowStartedAtIso: string;
  attempts: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Attempt count to persist after this decision (unchanged when denied). */
  attempts: number;
  windowStartedAtIso: string;
  retryAfterSeconds: number;
}

/**
 * Evaluates one attempt against a fixed window. The first `maxAttempts`
 * attempts in a window are allowed; further attempts are denied until the
 * window expires, with Retry-After rounded up to whole seconds.
 */
export function evaluateRateLimit(
  current: RateLimitWindow | null,
  nowMs: number,
  limits: RateLimitLimits,
): RateLimitDecision {
  if (!Number.isInteger(limits.maxAttempts) || limits.maxAttempts < 1) {
    throw new RangeError(
      `maxAttempts must be a positive integer; received ${String(limits.maxAttempts)}.`,
    );
  }
  if (!Number.isFinite(limits.windowMs) || limits.windowMs < 1) {
    throw new RangeError(`windowMs must be a positive number; received ${String(limits.windowMs)}.`);
  }
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`nowMs must be finite; received ${String(nowMs)}.`);
  }

  const windowStartMs = current === null ? Number.NaN : Date.parse(current.windowStartedAtIso);
  const windowActive =
    current !== null && Number.isFinite(windowStartMs) && nowMs < windowStartMs + limits.windowMs;

  if (!windowActive) {
    return {
      allowed: true,
      attempts: 1,
      windowStartedAtIso: new Date(nowMs).toISOString(),
      retryAfterSeconds: 0,
    };
  }

  if (current.attempts >= limits.maxAttempts) {
    const remainingMs = windowStartMs + limits.windowMs - nowMs;
    return {
      allowed: false,
      attempts: current.attempts,
      windowStartedAtIso: current.windowStartedAtIso,
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    };
  }

  return {
    allowed: true,
    attempts: current.attempts + 1,
    windowStartedAtIso: current.windowStartedAtIso,
    retryAfterSeconds: 0,
  };
}
