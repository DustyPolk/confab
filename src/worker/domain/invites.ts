/**
 * Invitation state against the Workspace DO database.
 *
 * Invites are email-bound, single-use, and expire after seven days. Only the
 * SHA-256 hash of the raw token is stored. All functions here expect to run
 * inside a Workspace DO transaction so throttling, uniqueness checks, and
 * invite consumption serialize with other mutations.
 */
import type { InviteStatus, InviteSummary } from "../../shared/api";
import {
  computeOneTimeTokenExpiry,
  deriveOneTimeTokenStatus,
  isOneTimeTokenPending,
  type OneTimeTokenTiming,
} from "../auth/one-time-token";
import type { SessionDevice } from "../auth/device";
import { insertSession, isActiveAdmin, readUserIdentity, type SessionIdentity } from "./auth";
import { ensureConversationReadPosition } from "./read-state";
import {
  adminInviteRateLimitBucket,
  adminInviteResendRateLimitBucket,
  consumeRateLimit,
  inviteAcceptRateLimitBucket,
  inviteInspectRateLimitBucket,
} from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

type InviteSummaryRow = {
  id: string;
  email: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  used_by: string | null;
  revoked_at: string | null;
  creator_handle: string;
  creator_display_name: string;
  used_by_handle: string | null;
  used_by_display_name: string | null;
};

const INVITE_SUMMARY_SELECT = `SELECT
    i.id,
    i.email,
    i.created_by,
    i.created_at,
    i.expires_at,
    i.used_at,
    i.used_by,
    i.revoked_at,
    creator.handle AS creator_handle,
    creator.display_name AS creator_display_name,
    consumer.handle AS used_by_handle,
    consumer.display_name AS used_by_display_name
  FROM invites i
  JOIN users creator ON creator.id = i.created_by
  LEFT JOIN users consumer ON consumer.id = i.used_by`;

function timingFromRow(row: {
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}): OneTimeTokenTiming {
  return { expiresAt: row.expires_at, usedAt: row.used_at, revokedAt: row.revoked_at };
}

function toInviteSummary(row: InviteSummaryRow, nowMs: number): InviteSummary {
  return {
    id: row.id,
    email: row.email,
    status: deriveOneTimeTokenStatus(timingFromRow(row), nowMs),
    createdBy: {
      id: row.created_by,
      handle: row.creator_handle,
      displayName: row.creator_display_name,
    },
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    usedBy:
      row.used_by === null || row.used_by_handle === null
        ? null
        : {
            id: row.used_by,
            handle: row.used_by_handle,
            displayName: row.used_by_display_name ?? "",
          },
    revokedAt: row.revoked_at,
  };
}

function readInviteSummaryById(
  sql: SqlStorage,
  inviteId: string,
  nowMs: number,
): InviteSummary | null {
  const rows = sql
    .exec<InviteSummaryRow>(`${INVITE_SUMMARY_SELECT} WHERE i.id = ?`, inviteId)
    .toArray();
  const row = rows[0];
  return row === undefined ? null : toInviteSummary(row, nowMs);
}

/** Whether any User (active or deactivated) already owns this normalized email. */
export function userEmailExists(sql: SqlStorage, email: string): boolean {
  return (
    sql.exec<{ present: number }>("SELECT 1 AS present FROM users WHERE email = ?", email).toArray()
      .length > 0
  );
}

/** Whether any User (active or deactivated) already owns this Handle. */
export function userHandleExists(sql: DomainSqlStorage, handle: string): boolean {
  return (
    sql.exec<{ present: number }>("SELECT 1 AS present FROM users WHERE handle = ?", handle).toArray()
      .length > 0
  );
}

export interface CreateInviteInput {
  inviteId: string;
  /** SHA-256 hash of the raw invite token; the raw token never reaches storage. */
  tokenHash: string;
  /** Normalized lowercase bound email. */
  email: string;
  createdBy: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type CreateInviteResult =
  | { status: "created"; invite: InviteSummary }
  | { status: "forbidden" }
  | { status: "email_taken" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Creates a single-use 7-day invite bound to `email`. Admin authority is
 * re-checked inside the transaction, and the Admin's mutation throttle is
 * consumed before the email-uniqueness check; every attempt counts against the
 * window (never reset on success) to bound append-only `invites` growth.
 */
export function createInvite(
  sql: SqlStorage,
  input: CreateInviteInput,
  nowMs: number = Date.now(),
): CreateInviteResult {
  if (!isActiveAdmin(sql, input.createdBy)) {
    return { status: "forbidden" };
  }

  const bucket = adminInviteRateLimitBucket(input.createdBy);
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

  if (userEmailExists(sql, input.email)) {
    return { status: "email_taken" };
  }

  const now = new Date(nowMs).toISOString();
  const expiresAt = computeOneTimeTokenExpiry(nowMs);
  sql.exec(
    `INSERT INTO invites (id, email, token_hash, created_by, created_at, expires_at, used_at, used_by, revoked_at, revoked_by)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
    input.inviteId,
    input.email,
    input.tokenHash,
    input.createdBy,
    now,
    expiresAt,
  );

  const invite = readInviteSummaryById(sql, input.inviteId, nowMs);
  if (invite === null) {
    throw new Error("Invite was not readable after creation.");
  }
  return { status: "created", invite };
}

export interface ResendInviteInput {
  inviteId: string;
  newInviteId: string;
  /** SHA-256 hash of the replacement's raw token; the raw token never reaches storage. */
  newTokenHash: string;
  actingUserId: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type ResendInviteResult =
  | { status: "resent"; invite: InviteSummary; revokedInvite: InviteSummary }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "not_pending"; inviteStatus: InviteStatus }
  | { status: "email_taken" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Replaces a pending invite with a fresh one for the same email, atomically:
 * the old row is revoked and the new row inserted in one transaction, so there
 * is never a moment with two live links from one resend, and two concurrent
 * resends of the same invite cannot both succeed (the second finds the old
 * invite already revoked). Raw tokens are not stored, so a resend cannot
 * re-deliver the old link; it issues a new one. Admin authority is re-checked
 * here, and the attempt counts against the resend bucket before anything else,
 * whatever happens to the email afterwards.
 */
export function resendInvite(
  sql: SqlStorage,
  input: ResendInviteInput,
  nowMs: number = Date.now(),
): ResendInviteResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }

  const rate = consumeRateLimit(
    sql,
    {
      bucket: adminInviteResendRateLimitBucket(input.actingUserId),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const old = sql
    .exec<{
      id: string;
      email: string;
      expires_at: string;
      used_at: string | null;
      revoked_at: string | null;
    }>("SELECT id, email, expires_at, used_at, revoked_at FROM invites WHERE id = ?", input.inviteId)
    .toArray()[0];
  if (old === undefined) {
    return { status: "not_found" };
  }
  const inviteStatus = deriveOneTimeTokenStatus(timingFromRow(old), nowMs);
  if (inviteStatus !== "pending") {
    return { status: "not_pending", inviteStatus };
  }
  // The address may have joined through another invite since this one was made.
  if (userEmailExists(sql, old.email)) {
    return { status: "email_taken" };
  }

  const now = new Date(nowMs).toISOString();
  sql.exec(
    `UPDATE invites
        SET revoked_at = ?, revoked_by = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`,
    now,
    input.actingUserId,
    old.id,
  );
  sql.exec(
    `INSERT INTO invites (id, email, token_hash, created_by, created_at, expires_at, used_at, used_by, revoked_at, revoked_by)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
    input.newInviteId,
    old.email,
    input.newTokenHash,
    input.actingUserId,
    now,
    computeOneTimeTokenExpiry(nowMs),
  );

  const invite = readInviteSummaryById(sql, input.newInviteId, nowMs);
  const revokedInvite = readInviteSummaryById(sql, old.id, nowMs);
  if (invite === null || revokedInvite === null) {
    throw new Error("Invites were not readable after a resend.");
  }
  return { status: "resent", invite, revokedInvite };
}

export interface ListInvitesInput {
  actingUserId: string;
}

export type ListInvitesResult =
  | { status: "ok"; invites: InviteSummary[] }
  | { status: "forbidden" };

/**
 * Lists invite metadata and derived statuses newest-first. Never returns raw
 * tokens or token hashes; the one-time invite URL is only returned by creation.
 */
export function listInvites(
  sql: SqlStorage,
  input: ListInvitesInput,
  nowMs: number = Date.now(),
): ListInvitesResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rows = sql
    .exec<InviteSummaryRow>(
      `${INVITE_SUMMARY_SELECT} ORDER BY i.created_at DESC, i.rowid DESC`,
    )
    .toArray();
  return { status: "ok", invites: rows.map((row) => toInviteSummary(row, nowMs)) };
}

export interface RevokeInviteInput {
  inviteId: string;
  actingUserId: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type RevokeInviteResult =
  | { status: "revoked"; invite: InviteSummary }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "not_pending"; inviteStatus: InviteStatus }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Revokes a pending invite. Admin authority is re-checked in the transaction
 * and a used, revoked, or expired invite is rejected with its derived status.
 */
export function revokeInvite(
  sql: SqlStorage,
  input: RevokeInviteInput,
  nowMs: number = Date.now(),
): RevokeInviteResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }

  const bucket = adminInviteRateLimitBucket(input.actingUserId);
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

  const rows = sql
    .exec<{ id: string; expires_at: string; used_at: string | null; revoked_at: string | null }>(
      "SELECT id, expires_at, used_at, revoked_at FROM invites WHERE id = ?",
      input.inviteId,
    )
    .toArray();
  const row = rows[0];
  if (row === undefined) {
    return { status: "not_found" };
  }
  const inviteStatus = deriveOneTimeTokenStatus(timingFromRow(row), nowMs);
  if (inviteStatus !== "pending") {
    return { status: "not_pending", inviteStatus };
  }

  const now = new Date(nowMs).toISOString();
  sql.exec(
    `UPDATE invites
        SET revoked_at = ?, revoked_by = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`,
    now,
    input.actingUserId,
    input.inviteId,
  );

  const invite = readInviteSummaryById(sql, input.inviteId, nowMs);
  if (invite === null) {
    throw new Error("Invite was not readable after revocation.");
  }
  return { status: "revoked", invite };
}

type InviteTokenRow = {
  id: string;
  email: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
};

function readInviteByTokenHash(sql: SqlStorage, tokenHash: string): InviteTokenRow | undefined {
  return sql
    .exec<InviteTokenRow>(
      "SELECT id, email, expires_at, used_at, revoked_at FROM invites WHERE token_hash = ?",
      tokenHash,
    )
    .toArray()[0];
}

export interface InspectInviteInput {
  /** SHA-256 hash of the raw token submitted in the inspection body. */
  tokenHash: string;
  /** Trusted client IP key (or "direct" when proxy IP forwarding is disabled). */
  clientIp: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type InspectInviteResult =
  | { status: "valid"; email: string; workspaceName: string; expiresAt: string }
  | { status: "unavailable" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Gate for POST /api/invites/inspect, executed in one DO transaction: consumes
 * a per-IP fixed-window inspection attempt, then returns the bound email,
 * Workspace name, and expiry only for a valid pending invite. Unknown, used,
 * revoked, and expired tokens all produce the same `unavailable` outcome, and
 * valid inspections never reset the IP bucket so a known token cannot clear
 * failed-guess budgets.
 */
export function inspectInvite(
  sql: SqlStorage,
  input: InspectInviteInput,
  nowMs: number = Date.now(),
): InspectInviteResult {
  const rate = consumeRateLimit(
    sql,
    {
      bucket: inviteInspectRateLimitBucket(input.clientIp),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const invite = readInviteByTokenHash(sql, input.tokenHash);
  if (invite === undefined || !isOneTimeTokenPending(timingFromRow(invite), nowMs)) {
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
    email: invite.email,
    workspaceName: workspace.name,
    expiresAt: invite.expires_at,
  };
}

export interface BeginInviteAcceptInput {
  /** SHA-256 hash of the raw token submitted in the acceptance body. */
  tokenHash: string;
  /** Chosen lowercase Handle, validated by the Worker before this call. */
  handle: string;
  /** Trusted client IP key (or "direct" when proxy IP forwarding is disabled). */
  clientIp: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type BeginInviteAcceptResult =
  | { status: "ok"; email: string }
  | { status: "unavailable" }
  | { status: "email_taken" }
  | { status: "handle_taken" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Gate for POST /api/invites/accept, executed in one DO transaction before any
 * password KDF work: consumes an acceptance attempt, requires a pending invite,
 * and checks that the bound email and chosen Handle are still free. The bind
 * email is returned so the caller never accepts an invitee-supplied email.
 * None of these outcomes clear the throttle window; only a completed
 * acceptance does.
 */
export function beginInviteAccept(
  sql: SqlStorage,
  input: BeginInviteAcceptInput,
  nowMs: number = Date.now(),
): BeginInviteAcceptResult {
  const rate = consumeRateLimit(
    sql,
    {
      bucket: inviteAcceptRateLimitBucket(input.clientIp),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const invite = readInviteByTokenHash(sql, input.tokenHash);
  if (invite === undefined || !isOneTimeTokenPending(timingFromRow(invite), nowMs)) {
    return { status: "unavailable" };
  }
  if (userEmailExists(sql, invite.email)) {
    return { status: "email_taken" };
  }
  if (userHandleExists(sql, input.handle)) {
    return { status: "handle_taken" };
  }
  return { status: "ok", email: invite.email };
}

export interface CompleteInviteAcceptInput {
  tokenHash: string;
  handle: string;
  displayName: string;
  /** PBKDF2 encoded password hash computed by the Worker; the raw password never reaches the DO. */
  passwordHash: string;
  userId: string;
  sessionId: string;
  /** SHA-256 hash of the fresh raw session token; the raw token only goes in the response cookie. */
  sessionTokenHash: string;
  /** Hash of any session cookie presented on the accepting request, rotated out on success. */
  previousSessionTokenHash: string | null;
  /** Browser and system names for the Member's list of signed-in devices. */
  device: SessionDevice;
}

export type CompleteInviteAcceptResult =
  | {
      status: "created";
      identity: SessionIdentity;
      /** Session rotated out by presenting an existing cookie, or null. */
      revokedSessionId: string | null;
    }
  | { status: "unavailable" }
  | { status: "email_taken" }
  | { status: "handle_taken" };

/**
 * Atomically accepts a pending invite: re-checks the invite is still pending,
 * the bound email and chosen Handle are still free, then creates the User with
 * the invite's email and an active Member Membership, joins `#general`, starts
 * a fresh session (rotating out any presented session), consumes the invite,
 * and clears the acceptance throttle window. Any failure returns before
 * writing, and a thrown error rolls the whole transaction back.
 */
export function completeInviteAccept(
  sql: SqlStorage,
  input: CompleteInviteAcceptInput,
  nowMs: number = Date.now(),
): CompleteInviteAcceptResult {
  const invite = readInviteByTokenHash(sql, input.tokenHash);
  if (invite === undefined || !isOneTimeTokenPending(timingFromRow(invite), nowMs)) {
    return { status: "unavailable" };
  }
  if (userEmailExists(sql, invite.email)) {
    return { status: "email_taken" };
  }
  if (userHandleExists(sql, input.handle)) {
    return { status: "handle_taken" };
  }

  const workspace = sql
    .exec<{ id: string }>("SELECT id FROM workspace WHERE singleton = 1")
    .toArray()[0];
  const general = sql
    .exec<{ id: string }>("SELECT conversation_id AS id FROM channels WHERE is_general = 1")
    .toArray()[0];
  if (workspace === undefined || general === undefined) {
    return { status: "unavailable" };
  }

  const now = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.userId,
    invite.email,
    input.handle,
    input.displayName,
    input.passwordHash,
    now,
    now,
  );
  sql.exec(
    `INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
     VALUES (?, ?, 'member', 'active', ?, ?)`,
    input.userId,
    workspace.id,
    now,
    now,
  );
  sql.exec(
    "INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)",
    general.id,
    input.userId,
    now,
  );
  // A newly invited Member auto-joins #general at its newest sequence so prior
  // Channel history is visible but not Unread.
  ensureConversationReadPosition(sql, general.id, input.userId, nowMs);
  insertSession(
    sql,
    {
      sessionId: input.sessionId,
      userId: input.userId,
      tokenHash: input.sessionTokenHash,
      device: input.device,
      keepsDeviceCopy: true,
    },
    nowMs,
  );
  let revokedSessionId: string | null = null;
  if (input.previousSessionTokenHash !== null) {
    const previous = sql
      .exec<{ id: string }>(
        "SELECT id FROM sessions WHERE token_hash = ? AND revoked_at IS NULL",
        input.previousSessionTokenHash,
      )
      .toArray()[0];
    revokedSessionId = previous?.id ?? null;
    sql.exec(
      "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
      now,
      input.previousSessionTokenHash,
    );
  }
  sql.exec(
    `UPDATE invites
        SET used_at = ?, used_by = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`,
    now,
    input.userId,
    invite.id,
  );

  const identity = readUserIdentity(sql, input.userId);
  if (identity === null) {
    throw new Error("Invite acceptance did not produce an active identity.");
  }
  return { status: "created", identity, revokedSessionId };
}
