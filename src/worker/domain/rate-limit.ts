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
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

/** Maximum expired or legacy rate-limit rows processed in one maintenance sweep. */
export const RATE_LIMIT_PRUNE_BATCH_SIZE = 500;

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

/**
 * Exhaustive mapping from each Abuse-Control policy to its persisted bucket
 * key prefix. Every prefix ends with `:` so prefixes are mutually disjoint.
 */
const POLICY_BUCKET_PREFIX: Readonly<Record<RateLimitPolicyName, string>> = {
  setup: "setup:",
  signIn: "sign_in_ip_email:",
  signInIp: "sign_in_ip:",
  signInEmailGlobal: "sign_in_email_global:",
  passwordChange: "password_change:",
  twoFactorCode: "two_factor_code:",
  inviteInspect: "invite_inspect:",
  inviteAccept: "invite_accept:",
  adminInvite: "admin_invite:",
  adminInviteResend: "admin_invite_resend:",
  adminEmailTest: "admin_email_test:",
  passwordResetInspect: "password_reset_inspect:",
  passwordResetAccept: "password_reset_accept:",
  passwordResetRequestIp: "password_reset_request_ip:",
  passwordResetRequestEmail: "password_reset_request_email:",
  passwordResetRequestGlobal: "password_reset_request_global:",
  adminMember: "admin_member:",
  adminWorkspace: "admin_workspace:",
  channelCreate: "channel_create:",
  attachmentUpload: "attachment_upload:",
  attachmentPreviewUpload: "attachment_preview_upload:",
  avatarUpload: "avatar_upload:",
  customEmojiWrite: "custom_emoji_write:",
  messageSend: "message_send:",
  messageEdit: "message_edit:",
  reactionToggle: "reaction_toggle:",
  profileUpdate: "profile_update:",
  sessionEnd: "session_end:",
  adminResetCancel: "admin_reset_cancel:",
  realtimeUpgrade: "realtime_upgrade:",
  realtimeUpgradeIp: "realtime_upgrade_ip:",
  search: "search:",
  channelTopic: "channel_topic:",
  pinToggle: "pin_toggle:",
  projectWrite: "project_write:",
  whiteboardWrite: "whiteboard_write:",
  noteWrite: "note_write:",
  laterWrite: "later_write:",
  laterRead: "later_read:",
  threadList: "thread_list:",
  channelMembership: "channel_membership:",
  readMark: "read_mark:",
  notificationPreference: "notification_preference:",
  messageDelete: "message_delete:",
  pushSubscription: "push_subscription:",
  backupStatus: "backup_status:",
  slackImport: "slack_import:",
  webhookWrite: "webhook_write:",
  webhookPost: "webhook_post:",
  webhookUnknown: "webhook_unknown:",
  botWrite: "bot_write:",
  botPost: "bot_post:",
  botRead: "bot_read:",
};

/** Policies whose budget belongs to one signed-in Member. */
export type MemberRateLimitPolicyName = {
  [Name in RateLimitPolicyName]: (typeof RATE_LIMIT_POLICIES)[Name]["partition"] extends "user"
    ? Name
    : never;
}[RateLimitPolicyName];

/** Fixed-window bucket key builders partitioned by IP, (IP, email), email, or User ID. */
export function setupRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.setup}${clientIp}`;
}

export function signInIpRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.signInIp}${clientIp}`;
}

/**
 * Targeted sign-in bucket partitioned by `(clientIp, normalizedEmail)` so
 * failed guesses from one IP cannot lock a User out from another IP.
 */
export function signInRateLimitBucket(clientIp: string, normalizedEmail: string): string {
  return `${POLICY_BUCKET_PREFIX.signIn}${clientIp}|${normalizedEmail}`;
}

/** High-threshold global per-email circuit breaker against distributed credential stuffing. */
export function signInEmailGlobalRateLimitBucket(normalizedEmail: string): string {
  return `${POLICY_BUCKET_PREFIX.signInEmailGlobal}${normalizedEmail}`;
}

export function inviteInspectRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.inviteInspect}${clientIp}`;
}

export function inviteAcceptRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.inviteAccept}${clientIp}`;
}

export function passwordResetInspectRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.passwordResetInspect}${clientIp}`;
}

export function passwordResetAcceptRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.passwordResetAccept}${clientIp}`;
}

export function passwordResetRequestIpRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.passwordResetRequestIp}${clientIp}`;
}

/** Keyed by the SHA-256 of the normalized address, so the table never holds an address list to probe. */
export function passwordResetRequestEmailRateLimitBucket(emailHash: string): string {
  return `${POLICY_BUCKET_PREFIX.passwordResetRequestEmail}${emailHash}`;
}

export function passwordResetRequestGlobalRateLimitBucket(): string {
  return `${POLICY_BUCKET_PREFIX.passwordResetRequestGlobal}all`;
}

/**
 * Password-change attempts are throttled per User so one Member's failed
 * guesses cannot lock every Member out of changing their password.
 */
export function passwordChangeRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.passwordChange}${userId}`;
}

/**
 * Admin invite creation and revocation are throttled per Admin so one Admin's
 * attempts cannot lock another Admin out of managing Invites.
 */
export function adminInviteRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.adminInvite}${userId}`;
}

export function adminInviteResendRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.adminInviteResend}${userId}`;
}

export function adminEmailTestRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.adminEmailTest}${userId}`;
}

/**
 * Admin Member-management mutations (role/status updates and reset-link
 * creation) are throttled per Admin.
 */
export function adminMemberRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.adminMember}${userId}`;
}

/** Admin Workspace renames are throttled per Admin. */
export function adminWorkspaceRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.adminWorkspace}${userId}`;
}

/** Channel creation and renaming are throttled together per Member, to curb slug probing and Channel spam. */
export function channelCreateRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.channelCreate}${userId}`;
}

/** Attachment uploads are throttled per Member to protect the shared local R2 volume. */
export function attachmentUploadRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.attachmentUpload}${userId}`;
}

/** Avatar uploads are throttled per Member to protect the shared local R2 volume. */
export function avatarUploadRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.avatarUpload}${userId}`;
}

/** Message and Thread Reply creation is throttled per Member. */
export function messageSendRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.messageSend}${userId}`;
}

/** Message editing is throttled per Member. */
export function messageEditRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.messageEdit}${userId}`;
}

/** Reaction toggling is throttled per Member. */
export function reactionToggleRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.reactionToggle}${userId}`;
}

/** Display name updates are throttled per Member. */
export function profileUpdateRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.profileUpdate}${userId}`;
}

/** Authenticated WebSocket upgrades are throttled per User. */
export function realtimeUpgradeRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.realtimeUpgrade}${userId}`;
}

/** Unauthenticated WebSocket upgrades are throttled per client IP. */
export function realtimeUpgradeIpRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.realtimeUpgradeIp}${clientIp}`;
}

/** Full-text Message search queries are throttled per Member. */
export function searchRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.search}${userId}`;
}

/** Channel topic updates are throttled per Member. */
export function channelTopicRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.channelTopic}${userId}`;
}

/** Conversation Pin additions and removals are throttled per Member. */
export function pinToggleRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.pinToggle}${userId}`;
}

/** Project and Task mutations are throttled per Member. */
export function projectWriteRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.projectWrite}${userId}`;
}

/** Whiteboard mutations, saves of a drawing included, are throttled per Member. */
export function whiteboardWriteRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.whiteboardWrite}${userId}`;
}

/** Note mutations, saves of the text included, are throttled per Member. */
export function noteWriteRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.noteWrite}${userId}`;
}

/** Saves that merge the whole text of a Note count here too. */
export function noteMergeRateLimitBucket(userId: string): string {
  return `${noteWriteRateLimitBucket(userId)}:merge`;
}

/** Making, changing, and deleting webhooks is throttled per Member. */
export function webhookWriteRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.webhookWrite}${userId}`;
}

/** What tools post is throttled per webhook. */
export function webhookPostRateLimitBucket(webhookId: string): string {
  return `${POLICY_BUCKET_PREFIX.webhookPost}${webhookId}`;
}

/** Making and stopping bots and giving them new keys are throttled per Member. */
export function botWriteRateLimitBucket(userId: string): string {
  return `${POLICY_BUCKET_PREFIX.botWrite}${userId}`;
}

/** What bots post is throttled per bot. */
export function botPostRateLimitBucket(botId: string): string {
  return `${POLICY_BUCKET_PREFIX.botPost}${botId}`;
}

/** How often bots ask for Messages is throttled per bot. */
export function botReadRateLimitBucket(botId: string): string {
  return `${POLICY_BUCKET_PREFIX.botRead}${botId}`;
}

/** Posts to an address that leads nowhere are throttled per client IP. */
export function webhookUnknownRateLimitBucket(clientIp: string): string {
  return `${POLICY_BUCKET_PREFIX.webhookUnknown}${clientIp}`;
}

/** Backup status posts share one window: there is one reporter, the host's backup script. */
export function backupStatusRateLimitBucket(): string {
  return `${POLICY_BUCKET_PREFIX.backupStatus}all`;
}

const BUCKET_PREFIX_POLICY: ReadonlyArray<readonly [string, RateLimitPolicyName]> = [
  ...(Object.entries(POLICY_BUCKET_PREFIX) as Array<[RateLimitPolicyName, string]>).map(
    ([policy, prefix]): readonly [string, RateLimitPolicyName] => [prefix, policy],
  ),
  // Legacy pre-Migration-15 global email sign-in bucket prefix.
  ["sign_in_email:", "signIn"],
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

function readBucketWindow(sql: DomainSqlStorage, bucket: string): RateLimitWindow | null {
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
  sql: DomainSqlStorage,
  options: RateLimitOptions,
  decision: RateLimitDecision,
  nowIso: string,
): void {
  const windowStartMs = Date.parse(decision.windowStartedAtIso);
  const expiresAtIso = new Date(windowStartMs + options.windowSeconds * 1000).toISOString();
  sql.exec(
    `INSERT INTO rate_limit_buckets (bucket, window_started_at, attempts, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       window_started_at = excluded.window_started_at,
       attempts = excluded.attempts,
       updated_at = excluded.updated_at,
       expires_at = excluded.expires_at`,
    options.bucket,
    decision.windowStartedAtIso,
    decision.attempts,
    nowIso,
    expiresAtIso,
  );
}

/**
 * Consumes one attempt from a persisted fixed-window bucket. Must be called
 * inside the Workspace DO transaction so concurrent attempts serialize.
 */
export function consumeRateLimit(
  sql: DomainSqlStorage,
  options: RateLimitOptions,
  nowMs: number = Date.now(),
): RateLimitOutcome {
  return consumeRateLimits(sql, [options], nowMs);
}

/** Bucket names of the policies that count each Member apart and need no builder of their own. */
export function memberRateLimitBucket(policy: MemberRateLimitPolicyName, userId: string): string {
  return `${POLICY_BUCKET_PREFIX[policy]}${userId}`;
}

/** Whether `consumeRateLimits` would allow these buckets now. Writes nothing. */
export function wouldAllowRateLimits(
  sql: DomainSqlStorage,
  entries: readonly RateLimitOptions[],
  nowMs: number = Date.now(),
): boolean {
  return entries.every(
    (options) =>
      evaluateRateLimit(readBucketWindow(sql, options.bucket), nowMs, {
        maxAttempts: options.maxAttempts,
        windowMs: options.windowSeconds * 1000,
      }).allowed,
  );
}

/**
 * Atomically evaluates multiple fixed-window buckets together (for example,
 * sign-in's coordinated per-IP, per-`(clientIp, email)`, and global per-email
 * checks). When any bucket is exhausted, returns denied with the longest
 * `Retry-After` without incrementing any other bucket.
 */
export function consumeRateLimits(
  sql: DomainSqlStorage,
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
    persistBucketDecision(sql, options, decision, nowIso);
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * Clears a bucket after a successful credential check so successful use does
 * not accumulate against the guessing budget. Must run inside the Workspace DO
 * transaction that completes the operation.
 */
export function resetRateLimitBucket(sql: DomainSqlStorage, bucket: string): void {
  sql.exec("DELETE FROM rate_limit_buckets WHERE bucket = ?", bucket);
}

/**
 * Policy-driven success reset: deletes `bucket` if and only if the policy
 * declares `resetOnSuccess: true` in `RATE_LIMIT_POLICIES`. Returns whether
 * the bucket was cleared.
 */
export function resetRateLimitBucketIfConfigured(
  sql: DomainSqlStorage,
  policy: RateLimitPolicyName,
  bucket: string,
): boolean {
  if (!RATE_LIMIT_POLICIES[policy].resetOnSuccess) {
    return false;
  }
  resetRateLimitBucket(sql, bucket);
  return true;
}

function deleteBucketsInBatches(sql: DomainSqlStorage, buckets: readonly string[]): void {
  queryInBatches<Record<string, never>, string>(sql, buckets, (placeholders, batch) => ({
    query: `DELETE FROM rate_limit_buckets WHERE bucket IN (${placeholders})`,
    params: batch,
  }));
}

/**
 * Deletes expired rate-limit bucket rows in indexed, bounded batches (default
 * `LIMIT 500`), leaving active windows untouched. Legacy pre-Migration-15 rows
 * with `expires_at IS NULL` are lazily pruned if expired or backfilled with
 * their computed `expires_at` if still active, within the same batch budget so
 * sweeps never scan unboundedly or starve. Returns the number of deleted rows.
 */
export function pruneExpiredRateLimitBuckets(
  sql: DomainSqlStorage,
  env: ConfigEnv,
  nowMs: number,
  batchSize: number = RATE_LIMIT_PRUNE_BATCH_SIZE,
): number {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(
      `batchSize must be a positive integer; received ${String(batchSize)}.`,
    );
  }

  const nowIso = new Date(nowMs).toISOString();
  const expiredIndexed = sql
    .exec<{ bucket: string }>(
      `SELECT bucket
         FROM rate_limit_buckets
        WHERE expires_at IS NOT NULL AND expires_at <= ?
        ORDER BY expires_at ASC
        LIMIT ?`,
      nowIso,
      batchSize,
    )
    .toArray()
    .map((row) => row.bucket);

  if (expiredIndexed.length > 0) {
    deleteBucketsInBatches(sql, expiredIndexed);
  }

  let deleted = expiredIndexed.length;
  const remainingBudget = batchSize - deleted;
  if (remainingBudget > 0) {
    const legacyRows = sql
      .exec<{ bucket: string; window_started_at: string }>(
        `SELECT bucket, window_started_at
           FROM rate_limit_buckets
          WHERE expires_at IS NULL
          LIMIT ?`,
        remainingBudget,
      )
      .toArray();
    const expiredLegacy: string[] = [];
    for (const row of legacyRows) {
      const windowSeconds = resolveRateLimitBucketWindowSeconds(row.bucket, env);
      if (isRateLimitBucketExpired(row.window_started_at, windowSeconds, nowMs)) {
        expiredLegacy.push(row.bucket);
      } else {
        const windowStartMs = Date.parse(row.window_started_at);
        const expiresAtIso = new Date(windowStartMs + windowSeconds * 1000).toISOString();
        sql.exec(
          "UPDATE rate_limit_buckets SET expires_at = ? WHERE bucket = ? AND expires_at IS NULL",
          expiresAtIso,
          row.bucket,
        );
      }
    }
    if (expiredLegacy.length > 0) {
      deleteBucketsInBatches(sql, expiredLegacy);
      deleted += expiredLegacy.length;
    }
  }

  return deleted;
}

/** Whether any rate-limit bucket row currently exists and will eventually need pruning. */
export function hasRateLimitBuckets(sql: DomainSqlStorage): boolean {
  return (
    sql
      .exec<{ present: number }>("SELECT 1 AS present FROM rate_limit_buckets LIMIT 1")
      .toArray().length > 0
  );
}
