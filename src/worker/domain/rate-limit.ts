import { evaluateRateLimit } from "../rate-limit";

/** Fixed-window bucket names used by throttled endpoints. */
export const SETUP_RATE_LIMIT_BUCKET = "setup";

export interface RateLimitOptions {
  bucket: string;
  maxAttempts: number;
  windowSeconds: number;
}

export interface RateLimitOutcome {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * Consumes one attempt from a persisted fixed-window bucket. Must be called
 * inside the Workspace DO transaction so concurrent attempts serialize.
 */
export function consumeRateLimit(
  sql: SqlStorage,
  options: RateLimitOptions,
  nowMs: number = Date.now(),
): RateLimitOutcome {
  const rows = sql
    .exec<{ window_started_at: string; attempts: number }>(
      "SELECT window_started_at, attempts FROM rate_limit_buckets WHERE bucket = ?",
      options.bucket,
    )
    .toArray();
  const row = rows[0];
  const decision = evaluateRateLimit(
    row === undefined
      ? null
      : { windowStartedAtIso: row.window_started_at, attempts: Number(row.attempts) },
    nowMs,
    { maxAttempts: options.maxAttempts, windowMs: options.windowSeconds * 1000 },
  );

  sql.exec(
    `INSERT INTO rate_limit_buckets (bucket, window_started_at, attempts, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       window_started_at = excluded.window_started_at,
       attempts = excluded.attempts,
       updated_at = excluded.updated_at`,
    options.bucket,
    decision.windowStartedAtIso,
    decision.attempts,
    new Date(nowMs).toISOString(),
  );

  return { allowed: decision.allowed, retryAfterSeconds: decision.retryAfterSeconds };
}
