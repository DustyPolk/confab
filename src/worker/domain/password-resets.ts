/**
 * Password-reset link state against the Workspace DO database.
 *
 * Reset links are bound to one User, single-use, and expire after seven days.
 * Only the SHA-256 hash of the raw token is stored. Creating a new link
 * revokes any older pending link for the same User, so at most one pending
 * link exists per Member. Accepting a link installs a new password, consumes
 * the link, and revokes every session for the User inside one transaction.
 * Callers must run these inside a DO transaction.
 */
import type { PasswordResetSummary } from "../../shared/api";
import {
  computePasswordResetExpiry,
  derivePasswordResetStatus,
  isPasswordResetPending,
  type PasswordResetTiming,
} from "../auth/password-reset";
import { isActiveAdmin, revokeSessionsForUser } from "./auth";
import {
  adminMemberRateLimitBucket,
  consumeRateLimit,
  passwordResetAcceptRateLimitBucket,
  passwordResetInspectRateLimitBucket,
  resetRateLimitBucket,
} from "./rate-limit";

type PasswordResetRow = {
  id: string;
  user_id: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
};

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
}): PasswordResetTiming {
  return { expiresAt: row.expires_at, usedAt: row.used_at, revokedAt: row.revoked_at };
}

function toPasswordResetSummary(row: PasswordResetRow, nowMs: number): PasswordResetSummary {
  return {
    id: row.id,
    userId: row.user_id,
    status: derivePasswordResetStatus(timingFromRow(row), nowMs),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
  };
}

function readResetByTokenHash(
  sql: SqlStorage,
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
    isPasswordResetPending(timingFromRow(row), nowMs) &&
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
  | { status: "created"; reset: PasswordResetSummary }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_deactivated" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Creates a single-use 7-day reset link for an active Member. Admin authority
 * is re-checked inside the transaction and the Admin's member-mutation
 * throttle is consumed. Any older pending reset link for the same Member is
 * revoked so only the newest link can work; a successful creation clears the
 * throttle window. Deactivated Members cannot receive reset links.
 */
export function createPasswordReset(
  sql: SqlStorage,
  input: CreatePasswordResetInput,
  nowMs: number = Date.now(),
): CreatePasswordResetResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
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
    .exec<{ id: string; status: string }>(
      `SELECT u.id, m.status
         FROM users u
         JOIN memberships m ON m.user_id = u.id
        WHERE u.id = ?`,
      input.targetUserId,
    )
    .toArray()[0];
  if (target === undefined) {
    return { status: "not_found" };
  }
  if (target.status !== "active") {
    return { status: "member_deactivated" };
  }

  const now = new Date(nowMs).toISOString();
  const expiresAt = computePasswordResetExpiry(nowMs);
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
  resetRateLimitBucket(sql, bucket);

  return {
    status: "created",
    reset: {
      id: input.resetId,
      userId: input.targetUserId,
      status: "pending",
      createdAt: now,
      expiresAt,
      usedAt: null,
      revokedAt: null,
    },
  };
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
  sql: SqlStorage,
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
  sql: SqlStorage,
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
  sql: SqlStorage,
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
