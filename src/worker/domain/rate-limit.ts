import { evaluateRateLimit } from "../rate-limit";

/** Fixed-window bucket names used by throttled endpoints. */
export const SETUP_RATE_LIMIT_BUCKET = "setup";
export const SIGN_IN_RATE_LIMIT_BUCKET = "sign_in";
export const INVITE_INSPECT_RATE_LIMIT_BUCKET = "invite_inspect";
export const INVITE_ACCEPT_RATE_LIMIT_BUCKET = "invite_accept";
export const PASSWORD_RESET_INSPECT_RATE_LIMIT_BUCKET = "password_reset_inspect";
export const PASSWORD_RESET_ACCEPT_RATE_LIMIT_BUCKET = "password_reset_accept";

/**
 * Password-change attempts are throttled per User so one Member's failed
 * guesses cannot lock every Member out of changing their password.
 */
export function passwordChangeRateLimitBucket(userId: string): string {
  return `password_change:${userId}`;
}

/**
 * Admin invite creation and revocation are throttled per Admin so one Admin's
 * failed attempts cannot lock another Admin out of managing invitations.
 */
export function adminInviteRateLimitBucket(userId: string): string {
  return `admin_invite:${userId}`;
}

/**
 * Admin Member-management mutations (role/status updates and reset-link
 * creation) are throttled per Admin.
 */
export function adminMemberRateLimitBucket(userId: string): string {
  return `admin_member:${userId}`;
}

/** Admin Workspace renames are throttled per Admin. */
export function adminWorkspaceRateLimitBucket(userId: string): string {
  return `admin_workspace:${userId}`;
}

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

/**
 * Clears a bucket after a successful credential check so successful use does
 * not accumulate against the guessing budget. Must run inside the Workspace DO
 * transaction that completes the operation.
 */
export function resetRateLimitBucket(sql: SqlStorage, bucket: string): void {
  sql.exec("DELETE FROM rate_limit_buckets WHERE bucket = ?", bucket);
}
