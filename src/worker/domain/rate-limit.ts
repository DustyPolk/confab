/**
 * Fixed-window rate-limit arithmetic, partitioned bucket naming, SQLite
 * consumption/reset helpers, and maintenance expiry pruning.
 *
 * Pure window math accepts time explicitly so boundaries and `Retry-After`
 * behavior are unit-testable without a production clock.
 */
import {
  RATE_LIMIT_POLICIES,
  resolveRateLimit,
  type ConfigEnv,
  type RateLimitPolicyName,
} from "../config";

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

/** Fixed-window bucket key builders partitioned by client IP, normalized email, or User ID. */
export function setupRateLimitBucket(clientIp: string): string {
  return `setup:${clientIp}`;
}

export function signInIpRateLimitBucket(clientIp: string): string {
  return `sign_in_ip:${clientIp}`;
}

export function signInEmailRateLimitBucket(normalizedEmail: string): string {
  return `sign_in_email:${normalizedEmail}`;
}

export function inviteInspectRateLimitBucket(clientIp: string): string {
  return `invite_inspect:${clientIp}`;
}

export function inviteAcceptRateLimitBucket(clientIp: string): string {
  return `invite_accept:${clientIp}`;
}

export function passwordResetInspectRateLimitBucket(clientIp: string): string {
  return `password_reset_inspect:${clientIp}`;
}

export function passwordResetAcceptRateLimitBucket(clientIp: string): string {
  return `password_reset_accept:${clientIp}`;
}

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

/** Channel creation is throttled per Member to curb slug probing and immutable Channel spam. */
export function channelCreateRateLimitBucket(userId: string): string {
  return `channel_create:${userId}`;
}

/** Attachment uploads are throttled per Member to protect the shared local R2 volume. */
export function attachmentUploadRateLimitBucket(userId: string): string {
  return `attachment_upload:${userId}`;
}

/** Avatar uploads are throttled per Member to protect the shared local R2 volume. */
export function avatarUploadRateLimitBucket(userId: string): string {
  return `avatar_upload:${userId}`;
}

const BUCKET_PREFIX_POLICY: ReadonlyArray<readonly [string, RateLimitPolicyName]> = [
  ["setup:", "setup"],
  ["sign_in_ip:", "signInIp"],
  ["sign_in_email:", "signIn"],
  ["password_change:", "passwordChange"],
  ["invite_inspect:", "inviteInspect"],
  ["invite_accept:", "inviteAccept"],
  ["admin_invite:", "adminInvite"],
  ["password_reset_inspect:", "passwordResetInspect"],
  ["password_reset_accept:", "passwordResetAccept"],
  ["admin_member:", "adminMember"],
  ["admin_workspace:", "adminWorkspace"],
  ["channel_create:", "channelCreate"],
  ["attachment_upload:", "attachmentUpload"],
  ["avatar_upload:", "avatarUpload"],
];

const LEGACY_EXACT_BUCKET_POLICY: Readonly<Record<string, RateLimitPolicyName>> = {
  setup: "setup",
  sign_in: "signIn",
  invite_inspect: "inviteInspect",
  invite_accept: "inviteAccept",
  password_reset_inspect: "passwordResetInspect",
  password_reset_accept: "passwordResetAccept",
};

/**
 * Resolves the configured window length (in seconds) that governs a persisted
 * bucket row. Unknown keys fall back to the maximum window across all policies
 * so active windows are never pruned early.
 */
export function resolveRateLimitBucketWindowSeconds(bucket: string, env: ConfigEnv): number {
  for (const [prefix, policy] of BUCKET_PREFIX_POLICY) {
    if (bucket.startsWith(prefix)) {
      return resolveRateLimit(env, policy).windowSeconds;
    }
  }
  const legacyPolicy = LEGACY_EXACT_BUCKET_POLICY[bucket];
  if (legacyPolicy !== undefined) {
    return resolveRateLimit(env, legacyPolicy).windowSeconds;
  }
  let maxWindowSeconds = 1;
  for (const policy of Object.keys(RATE_LIMIT_POLICIES) as RateLimitPolicyName[]) {
    const { windowSeconds } = resolveRateLimit(env, policy);
    if (windowSeconds > maxWindowSeconds) {
      maxWindowSeconds = windowSeconds;
    }
  }
  return maxWindowSeconds;
}

/** Whether a persisted rate-limit bucket window has elapsed at `nowMs`. */
export function isRateLimitBucketExpired(
  windowStartedAtIso: string,
  windowSeconds: number,
  nowMs: number,
): boolean {
  const windowStartMs = Date.parse(windowStartedAtIso);
  if (!Number.isFinite(windowStartMs)) {
    return true;
  }
  return nowMs >= windowStartMs + windowSeconds * 1000;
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

type SqlValue = ArrayBuffer | string | number | null;

/** Structural subset of Durable Object `SqlStorage` so unit tests do not require Workers globals. */
export interface RateLimitSqlStorage {
  exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[] };
}

function readBucketWindow(sql: RateLimitSqlStorage, bucket: string): RateLimitWindow | null {
  const row = sql
    .exec<{ window_started_at: string; attempts: number }>(
      "SELECT window_started_at, attempts FROM rate_limit_buckets WHERE bucket = ?",
      bucket,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : { windowStartedAtIso: row.window_started_at, attempts: Number(row.attempts) };
}

function persistBucketDecision(
  sql: RateLimitSqlStorage,
  bucket: string,
  decision: RateLimitDecision,
  nowIso: string,
): void {
  sql.exec(
    `INSERT INTO rate_limit_buckets (bucket, window_started_at, attempts, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       window_started_at = excluded.window_started_at,
       attempts = excluded.attempts,
       updated_at = excluded.updated_at`,
    bucket,
    decision.windowStartedAtIso,
    decision.attempts,
    nowIso,
  );
}

/**
 * Consumes one attempt from a persisted fixed-window bucket. Must be called
 * inside the Workspace DO transaction so concurrent attempts serialize.
 */
export function consumeRateLimit(
  sql: RateLimitSqlStorage,
  options: RateLimitOptions,
  nowMs: number = Date.now(),
): RateLimitOutcome {
  return consumeRateLimits(sql, [options], nowMs);
}

/**
 * Atomically evaluates multiple fixed-window buckets together (for example,
 * dual `(sign_in_ip, clientIp)` + `(sign_in_email, normalizedEmail)` sign-in
 * checks). When any bucket is exhausted, returns denied with the longest
 * `Retry-After` without incrementing any other bucket.
 */
export function consumeRateLimits(
  sql: RateLimitSqlStorage,
  entries: readonly RateLimitOptions[],
  nowMs: number = Date.now(),
): RateLimitOutcome {
  const evaluated = entries.map((options) => ({
    options,
    decision: evaluateRateLimit(readBucketWindow(sql, options.bucket), nowMs, {
      maxAttempts: options.maxAttempts,
      windowMs: options.windowSeconds * 1000,
    }),
  }));

  let maxRetryAfter = 0;
  for (const { decision } of evaluated) {
    if (!decision.allowed && decision.retryAfterSeconds > maxRetryAfter) {
      maxRetryAfter = decision.retryAfterSeconds;
    }
  }
  if (maxRetryAfter > 0) {
    return { allowed: false, retryAfterSeconds: maxRetryAfter };
  }

  const nowIso = new Date(nowMs).toISOString();
  for (const { options, decision } of evaluated) {
    persistBucketDecision(sql, options.bucket, decision, nowIso);
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * Clears a bucket after a successful credential check so successful use does
 * not accumulate against the guessing budget. Must run inside the Workspace DO
 * transaction that completes the operation.
 */
export function resetRateLimitBucket(sql: RateLimitSqlStorage, bucket: string): void {
  sql.exec("DELETE FROM rate_limit_buckets WHERE bucket = ?", bucket);
}

/**
 * Deletes every rate-limit bucket row whose fixed window has elapsed at
 * `nowMs`, leaving active windows untouched. Returns the number of pruned rows.
 */
export function pruneExpiredRateLimitBuckets(
  sql: RateLimitSqlStorage,
  env: ConfigEnv,
  nowMs: number,
): number {
  const rows = sql
    .exec<{ bucket: string; window_started_at: string }>(
      "SELECT bucket, window_started_at FROM rate_limit_buckets",
    )
    .toArray();
  let pruned = 0;
  for (const row of rows) {
    const windowSeconds = resolveRateLimitBucketWindowSeconds(row.bucket, env);
    if (isRateLimitBucketExpired(row.window_started_at, windowSeconds, nowMs)) {
      sql.exec("DELETE FROM rate_limit_buckets WHERE bucket = ?", row.bucket);
      pruned += 1;
    }
  }
  return pruned;
}

/** Whether any rate-limit bucket row currently exists and will eventually need pruning. */
export function hasRateLimitBuckets(sql: RateLimitSqlStorage): boolean {
  return (
    sql
      .exec<{ present: number }>("SELECT 1 AS present FROM rate_limit_buckets LIMIT 1")
      .toArray().length > 0
  );
}
