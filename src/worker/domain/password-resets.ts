/**
 * Password-reset link state against the Workspace DO database.
 *
 * Reset links are bound to one User and single-use. An Admin-issued link
 * lives seven days and revokes any older pending link for the Member. A
 * self-service link, which the Member requests from the sign-in page, lives one
 * hour and revokes nothing, so a stranger who keeps requesting resets cannot
 * invalidate a link the Member already has; the per-address cap bounds how
 * many can be pending at once. Only the SHA-256 hash of the raw token is
 * stored. Accepting a link installs a new password, consumes the link, revokes
 * every other pending link, and revokes every session for the User inside one
 * transaction.
 * Callers must run these inside a DO transaction.
 */
import { isBot } from "../../shared/bots";
import type { AdminResetNotice, MemberSummary, PasswordResetSummary } from "../../shared/api";
import {
  computeOneTimeTokenExpiry,
  computeSelfServiceResetExpiry,
  isOneTimeTokenPending,
  type OneTimeTokenTiming,
} from "../auth/one-time-token";
import { isActiveAdmin, revokeSessionsForUser } from "./auth";
import { readMemberSummary } from "./members";
import type { DomainSqlStorage } from "./sql-storage";
import {
  adminMemberRateLimitBucket,
  consumeRateLimit,
  consumeRateLimits,
  memberRateLimitBucket,
  passwordResetRequestEmailRateLimitBucket,
  passwordResetRequestGlobalRateLimitBucket,
  passwordResetRequestIpRateLimitBucket,
  passwordResetAcceptRateLimitBucket,
  passwordResetInspectRateLimitBucket,
  wouldAllowRateLimits,
  type RateLimitOptions,
} from "./rate-limit";

type PasswordResetLookupRow = {
  id: string;
  user_id: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  email: string;
  membership_status: string;
};

function timingFromRow(row: {
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}): OneTimeTokenTiming {
  return { expiresAt: row.expires_at, usedAt: row.used_at, revokedAt: row.revoked_at };
}

function readResetByTokenHash(
  sql: DomainSqlStorage,
  tokenHash: string,
): PasswordResetLookupRow | undefined {
  return sql
    .exec<PasswordResetLookupRow>(
      `SELECT
          pr.id,
          pr.user_id,
          pr.expires_at,
          pr.used_at,
          pr.revoked_at,
          u.email,
          m.status AS membership_status
        FROM password_resets pr
        JOIN users u ON u.id = pr.user_id
        JOIN memberships m ON m.user_id = pr.user_id
       WHERE pr.token_hash = ?`,
      tokenHash,
    )
    .toArray()[0];
}

/** A reset link is usable only while pending and while its User is an active Member. */
function isUsableLookup(row: PasswordResetLookupRow | undefined, nowMs: number): row is PasswordResetLookupRow {
  return (
    row !== undefined &&
    isOneTimeTokenPending(timingFromRow(row), nowMs) &&
    row.membership_status === "active"
  );
}

export interface CreatePasswordResetInput {
  actingUserId: string;
  targetUserId: string;
  resetId: string;
  /** SHA-256 hash of the raw reset token; the raw token never reaches storage. */
  tokenHash: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type CreatePasswordResetResult =
  | {
      status: "created";
      reset: PasswordResetSummary;
      /** Who the link is for, so the Worker can mail it to them. */
      recipient: { email: string; displayName: string };
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_deactivated" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Creates a single-use 7-day reset link for an active Member. Admin authority
 * is re-checked inside the transaction and the Admin's member-mutation
 * throttle is consumed (never reset on success, bounding append-only
 * `password_resets` growth). Any older pending reset link for the same Member
 * is revoked so only the newest link can work. Deactivated Members cannot
 * receive reset links.
 */
export function createPasswordReset(
  sql: DomainSqlStorage,
  input: CreatePasswordResetInput,
  nowMs: number = Date.now(),
): CreatePasswordResetResult {
  const creator = sql
    .exec<{ id: string; handle: string; display_name: string }>(
      `SELECT u.id, u.handle, u.display_name
         FROM users u
         JOIN memberships m ON m.user_id = u.id
        WHERE u.id = ? AND m.role = 'admin' AND m.status = 'active'`,
      input.actingUserId,
    )
    .toArray()[0];
  if (creator === undefined) {
    return { status: "forbidden" };
  }

  const bucket = adminMemberRateLimitBucket(input.actingUserId);
  const rate = consumeRateLimit(
    sql,
    {
      bucket,
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const target = sql
    .exec<{ id: string; email: string; display_name: string; status: string }>(
      `SELECT u.id, u.email, u.display_name, m.status
         FROM users u
         JOIN memberships m ON m.user_id = u.id
        WHERE u.id = ?`,
      input.targetUserId,
    )
    .toArray()[0];
  if (target === undefined || isBot(target.id)) {
    return { status: "not_found" };
  }
  if (target.status !== "active") {
    return { status: "member_deactivated" };
  }

  const now = new Date(nowMs).toISOString();
  const expiresAt = computeOneTimeTokenExpiry(nowMs);
  sql.exec(
    `UPDATE password_resets
        SET revoked_at = ?, revoked_by = ?
      WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    now,
    input.actingUserId,
    input.targetUserId,
    now,
  );
  sql.exec(
    `INSERT INTO password_resets
       (id, user_id, token_hash, created_by, created_at, expires_at, used_at, revoked_at, revoked_by)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    input.resetId,
    input.targetUserId,
    input.tokenHash,
    input.actingUserId,
    now,
    expiresAt,
  );

  return {
    status: "created",
    reset: {
      id: input.resetId,
      userId: input.targetUserId,
      status: "pending",
      createdBy: {
        id: creator.id,
        handle: creator.handle,
        displayName: creator.display_name,
      },
      createdAt: now,
      expiresAt,
      usedAt: null,
      revokedAt: null,
    },
    recipient: { email: target.email, displayName: target.display_name },
  };
}

/**
 * The pending reset link an Admin made for this Member, or null. At most one
 * exists, because each new one revokes the one before. A link the Member
 * requested or made for themself is theirs and needs no warning.
 */
export function readAdminResetNotice(
  sql: DomainSqlStorage,
  userId: string,
  nowMs: number = Date.now(),
): AdminResetNotice | null {
  const row = sql
    .exec<{
      id: string;
      created_at: string;
      expires_at: string;
      creator_id: string;
      handle: string;
      display_name: string;
    }>(
      `SELECT pr.id, pr.created_at, pr.expires_at, u.id AS creator_id, u.handle, u.display_name
         FROM password_resets pr
         JOIN users u ON u.id = pr.created_by
        WHERE pr.user_id = ? AND pr.created_by <> pr.user_id
          AND pr.used_at IS NULL AND pr.revoked_at IS NULL AND pr.expires_at > ?
        ORDER BY pr.created_at DESC
        LIMIT 1`,
      userId,
      new Date(nowMs).toISOString(),
    )
    .toArray()[0];
  return row === undefined
    ? null
    : {
        id: row.id,
        createdBy: { id: row.creator_id, handle: row.handle, displayName: row.display_name },
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      };
}

function revokeReset(sql: DomainSqlStorage, resetId: string, revokedBy: string, nowMs: number): void {
  sql.exec(
    "UPDATE password_resets SET revoked_at = ?, revoked_by = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
    new Date(nowMs).toISOString(),
    revokedBy,
    resetId,
  );
}

export interface CancelOwnAdminResetInput {
  userId: string;
  resetId: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type CancelOwnAdminResetResult =
  | { status: "cancelled" }
  | { status: "not_found" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Cancels the pending link an Admin made for the acting Member. Any other id,
 * another Member's included, is `not_found`. Attempts have a window of their own,
 * so nothing else the Member does can keep them from cancelling.
 */
export function cancelOwnAdminReset(
  sql: DomainSqlStorage,
  input: CancelOwnAdminResetInput,
  nowMs: number = Date.now(),
): CancelOwnAdminResetResult {
  const rate = consumeRateLimit(
    sql,
    {
      bucket: memberRateLimitBucket("adminResetCancel", input.userId),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  if (readAdminResetNotice(sql, input.userId, nowMs)?.id !== input.resetId) {
    return { status: "not_found" };
  }
  revokeReset(sql, input.resetId, input.userId, nowMs);
  return { status: "cancelled" };
}

export interface CancelPasswordResetInput {
  actingUserId: string;
  targetUserId: string;
  resetId: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type CancelPasswordResetResult =
  | { status: "cancelled"; member: MemberSummary }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "not_pending" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/** Lets an Admin cancel any pending reset link of a Member, whoever made it. */
export function cancelPasswordReset(
  sql: DomainSqlStorage,
  input: CancelPasswordResetInput,
  nowMs: number = Date.now(),
): CancelPasswordResetResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: adminMemberRateLimitBucket(input.actingUserId),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  const reset = sql
    .exec<{ expires_at: string; used_at: string | null; revoked_at: string | null }>(
      "SELECT expires_at, used_at, revoked_at FROM password_resets WHERE id = ? AND user_id = ?",
      input.resetId,
      input.targetUserId,
    )
    .toArray()[0];
  if (reset === undefined) {
    return { status: "not_found" };
  }
  if (!isOneTimeTokenPending(timingFromRow(reset), nowMs)) {
    return { status: "not_pending" };
  }
  revokeReset(sql, input.resetId, input.actingUserId, nowMs);
  const member = readMemberSummary(sql, input.targetUserId, nowMs);
  if (member === null) {
    throw new Error("Member was not readable after cancelling a reset link.");
  }
  return { status: "cancelled", member };
}

export interface InspectPasswordResetInput {
  /** SHA-256 hash of the raw token submitted in the inspection body. */
  tokenHash: string;
  /** Trusted client IP key (or "direct" when proxy IP forwarding is disabled). */
  clientIp: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type InspectPasswordResetResult =
  | { status: "valid"; email: string; workspaceName: string; expiresAt: string }
  | { status: "unavailable" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Gate for POST /api/password-resets/inspect: consumes a per-IP inspection
 * attempt and returns the bound email, Workspace name, and expiry only for a
 * pending link whose Member is active. Unknown, malformed, used, revoked,
 * expired, and deactivated-Member links all share the same `unavailable`
 * outcome, and valid inspections never reset the IP bucket.
 */
export function inspectPasswordReset(
  sql: DomainSqlStorage,
  input: InspectPasswordResetInput,
  nowMs: number = Date.now(),
): InspectPasswordResetResult {
  const rate = consumeRateLimit(
    sql,
    {
      bucket: passwordResetInspectRateLimitBucket(input.clientIp),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const reset = readResetByTokenHash(sql, input.tokenHash);
  if (!isUsableLookup(reset, nowMs)) {
    return { status: "unavailable" };
  }
  const workspace = sql
    .exec<{ name: string }>("SELECT name FROM workspace WHERE singleton = 1")
    .toArray()[0];
  if (workspace === undefined) {
    return { status: "unavailable" };
  }

  return {
    status: "valid",
    email: reset.email,
    workspaceName: workspace.name,
    expiresAt: reset.expires_at,
  };
}

export interface BeginPasswordResetAcceptInput {
  /** SHA-256 hash of the raw token submitted in the acceptance body. */
  tokenHash: string;
  /** Trusted client IP key (or "direct" when proxy IP forwarding is disabled). */
  clientIp: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type BeginPasswordResetAcceptResult =
  | { status: "ok" }
  | { status: "unavailable" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Gate for POST /api/password-resets/accept, executed before any password KDF
 * work: consumes an acceptance attempt and requires a pending reset link whose
 * Member is active. Nothing clears the window here; only completing the reset
 * does.
 */
export function beginPasswordResetAccept(
  sql: DomainSqlStorage,
  input: BeginPasswordResetAcceptInput,
  nowMs: number = Date.now(),
): BeginPasswordResetAcceptResult {
  const rate = consumeRateLimit(
    sql,
    {
      bucket: passwordResetAcceptRateLimitBucket(input.clientIp),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  const reset = readResetByTokenHash(sql, input.tokenHash);
  if (!isUsableLookup(reset, nowMs)) {
    return { status: "unavailable" };
  }
  return { status: "ok" };
}

export interface CompletePasswordResetAcceptInput {
  tokenHash: string;
  /** PBKDF2 encoded password hash computed by the Worker; the raw password never reaches the DO. */
  newPasswordHash: string;
  /**
   * SHA-256 hash of any session cookie presented on the accepting request.
   * Used only to decide whether the response should clear that cookie: every
   * session of the reset's User is revoked, so a cookie belonging to that User
   * is stale, while another signed-in visitor's cookie is left alone.
   */
  presentedSessionTokenHash: string | null;
}

export type CompletePasswordResetAcceptResult =
  | { status: "changed"; clearSessionCookie: boolean; userId: string }
  | { status: "unavailable" };

/**
 * Atomically accepts a pending reset link: re-checks that it is still pending
 * and its Member still active, installs the new salted password hash,
 * consumes the link, revokes every session for the User, and clears the
 * acceptance throttle window. Any failure returns before writing, and a thrown
 * error rolls the whole transaction back.
 */
export function completePasswordResetAccept(
  sql: DomainSqlStorage,
  input: CompletePasswordResetAcceptInput,
  nowMs: number = Date.now(),
): CompletePasswordResetAcceptResult {
  const reset = readResetByTokenHash(sql, input.tokenHash);
  if (!isUsableLookup(reset, nowMs)) {
    return { status: "unavailable" };
  }

  const now = new Date(nowMs).toISOString();
  sql.exec(
    "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
    input.newPasswordHash,
    now,
    reset.user_id,
  );
  sql.exec(
    "UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
    now,
    reset.id,
  );
  // Every other link for this Member dies with the password it was meant to replace.
  sql.exec(
    `UPDATE password_resets
        SET revoked_at = ?, revoked_by = ?
      WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    now,
    reset.user_id,
    reset.user_id,
    now,
  );
  revokeSessionsForUser(sql, reset.user_id, { nowMs });
  let clearSessionCookie = false;
  if (input.presentedSessionTokenHash !== null) {
    const matching = sql
      .exec<{ present: number }>(
        "SELECT 1 AS present FROM sessions WHERE token_hash = ? AND user_id = ?",
        input.presentedSessionTokenHash,
        reset.user_id,
      )
      .toArray();
    clearSessionCookie = matching.length > 0;
  }
  return { status: "changed", clearSessionCookie, userId: reset.user_id };
}

export interface ThrottlePasswordResetRequestInput {
  /** Trusted client IP key (or "direct" when proxy IP forwarding is disabled). */
  clientIp: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type ThrottlePasswordResetRequestResult =
  | { status: "ok" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * The only throttle that runs before the public request endpoint answers. It
 * is keyed by the caller's address and consumed for every well-formed request
 * whatever email it names, so its outcome says nothing about any account.
 */
export function throttlePasswordResetRequest(
  sql: DomainSqlStorage,
  input: ThrottlePasswordResetRequestInput,
  nowMs: number = Date.now(),
): ThrottlePasswordResetRequestResult {
  const rate = consumeRateLimit(
    sql,
    {
      bucket: passwordResetRequestIpRateLimitBucket(input.clientIp),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  return rate.allowed ? { status: "ok" } : { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
}

export interface CheckPasswordResetRequestInput {
  /** The address as validated and normalized (trimmed, lowercase). */
  email: string;
  /** SHA-256 hex of the normalized address, used only as the per-address limiter key. */
  emailHash: string;
  emailMaxAttempts: number;
  emailWindowSeconds: number;
  globalMaxAttempts: number;
  globalWindowSeconds: number;
}

export interface RequestPasswordResetInput extends CheckPasswordResetRequestInput {
  resetId: string;
  /** SHA-256 hash of the raw reset token; the raw token never reaches storage. */
  tokenHash: string;
}

/** Whether a mail would go out. Nothing the caller of the public endpoint ever sees. */
export type CheckPasswordResetRequestResult =
  | { status: "will_send" }
  /** No active Member has this address: unknown, or the Membership is deactivated. */
  | { status: "no_active_member" }
  /** The address cap or the Workspace-wide cap is spent. */
  | { status: "rate_limited" };

/**
 * What the Worker needs to write the mail, and nothing the caller of the
 * public endpoint ever sees. Only `created` leads to a send.
 */
export type RequestPasswordResetResult =
  | {
      status: "created";
      workspaceName: string;
      memberName: string;
      expiresAt: string;
    }
  /** No active Member has this address: unknown, or the Membership is deactivated. Nothing was written. */
  | { status: "no_active_member" }
  /** The address cap or the Workspace-wide cap is spent. Nothing was written and neither counter moved. */
  | { status: "rate_limited" };

function readActiveMemberByEmail(
  sql: DomainSqlStorage,
  email: string,
): { id: string; displayName: string; workspaceName: string } | undefined {
  const member = sql
    .exec<{ id: string; display_name: string; status: string }>(
      `SELECT u.id, u.display_name, m.status
         FROM users u
         JOIN memberships m ON m.user_id = u.id
        WHERE u.email = ?`,
      email,
    )
    .toArray()[0];
  if (member === undefined || member.status !== "active" || isBot(member.id)) {
    return undefined;
  }
  const workspace = sql
    .exec<{ name: string }>("SELECT name FROM workspace WHERE singleton = 1")
    .toArray()[0];
  if (workspace === undefined) {
    return undefined;
  }
  return { id: member.id, displayName: member.display_name, workspaceName: workspace.name };
}

/** The address cap and the Workspace-wide cap, checked and consumed together. */
function requestRateLimits(input: CheckPasswordResetRequestInput): RateLimitOptions[] {
  return [
    {
      bucket: passwordResetRequestEmailRateLimitBucket(input.emailHash),
      maxAttempts: input.emailMaxAttempts,
      windowSeconds: input.emailWindowSeconds,
    },
    {
      bucket: passwordResetRequestGlobalRateLimitBucket(),
      maxAttempts: input.globalMaxAttempts,
      windowSeconds: input.globalWindowSeconds,
    },
  ];
}

/**
 * Says whether `requestPasswordReset` would create a link right now, and
 * writes nothing. The Worker asks this before it takes a send slot, so an
 * address that will get no mail (unknown, deactivated, or over a cap) never
 * holds one. `requestPasswordReset` checks everything again when it writes.
 */
export function checkPasswordResetRequest(
  sql: DomainSqlStorage,
  input: CheckPasswordResetRequestInput,
  nowMs: number = Date.now(),
): CheckPasswordResetRequestResult {
  if (readActiveMemberByEmail(sql, input.email) === undefined) {
    return { status: "no_active_member" };
  }
  return wouldAllowRateLimits(sql, requestRateLimits(input), nowMs) ? { status: "will_send" } : { status: "rate_limited" };
}

/**
 * Creates a one-hour, single-use reset link the Member requested for
 * themself, recorded with the Member as its own creator. Runs after the
 * public endpoint has already answered.
 *
 * The Member is looked up first and the address and Workspace caps are
 * consumed only for an active Member. A probe for unknown addresses therefore
 * writes nothing: it cannot grow the limiter table and cannot spend the
 * Workspace-wide budget a real Member needs. Both caps are checked together so
 * a spent address cap does not drain the Workspace budget. No existing link is
 * revoked: a self-service request never touches an Admin-issued link.
 */
export function requestPasswordReset(
  sql: DomainSqlStorage,
  input: RequestPasswordResetInput,
  nowMs: number = Date.now(),
): RequestPasswordResetResult {
  const member = readActiveMemberByEmail(sql, input.email);
  if (member === undefined) {
    return { status: "no_active_member" };
  }
  if (!consumeRateLimits(sql, requestRateLimits(input), nowMs).allowed) {
    return { status: "rate_limited" };
  }

  const expiresAt = computeSelfServiceResetExpiry(nowMs);
  sql.exec(
    `INSERT INTO password_resets
       (id, user_id, token_hash, created_by, created_at, expires_at, used_at, revoked_at, revoked_by)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    input.resetId,
    member.id,
    input.tokenHash,
    member.id,
    new Date(nowMs).toISOString(),
    expiresAt,
  );
  return {
    status: "created",
    workspaceName: member.workspaceName,
    memberName: member.displayName,
    expiresAt,
  };
}
