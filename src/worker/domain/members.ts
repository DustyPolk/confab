/**
 * Member administration and picker directory against the Workspace DO database.
 *
 * Users are never deleted and handle/email are immutable: deactivation flips
 * the Membership status and removes the User from private Channels,
 * preserving the User, authored Messages, and attribution while immediately
 * revoking sessions and pending reset links.
 * The at-least-one-active-Admin invariant is enforced inside updateMember's
 * transaction. Callers must run these inside a DO transaction.
 */
import { deriveAvatar } from "../../shared/avatar";
import { isBot } from "../../shared/bots";
import type {
  MemberDirectoryEntry,
  MemberSummary,
  MembershipStatus,
  PasswordResetSummary,
  Role,
} from "../../shared/api";
import { deriveOneTimeTokenStatus } from "../auth/one-time-token";
import { isActiveAdmin, isActiveMember, revokeSessionsForUser } from "./auth";
import { listJoinedChannels, removeFromPrivateChannels } from "./channels";
import { readCustomStatus } from "./custom-status";
import { ensureConversationReadPosition } from "./read-state";
import { adminMemberRateLimitBucket, consumeRateLimit } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

/** One reset link's columns, selected under a prefix (`reset_` or `admin_reset_`). */
type ResetColumns<P extends string> = {
  [K in `${P}id` | `${P}user_id` | `${P}created_by` | `${P}creator_handle` | `${P}creator_display_name` | `${P}created_at` | `${P}expires_at` | `${P}used_at` | `${P}revoked_at`]: string | null;
};

type MemberSummaryRow = {
  id: string;
  email: string;
  handle: string;
  display_name: string;
  avatar_id: string | null;
  user_created_at: string;
  role: string;
  status: string;
  membership_created_at: string;
  membership_updated_at: string;
} & ResetColumns<"reset_"> &
  ResetColumns<"admin_reset_">;

function resetColumns(alias: string, creatorAlias: string, prefix: string): string {
  return [
    `${alias}.id AS ${prefix}id`,
    `${alias}.user_id AS ${prefix}user_id`,
    `${alias}.created_by AS ${prefix}created_by`,
    `${creatorAlias}.handle AS ${prefix}creator_handle`,
    `${creatorAlias}.display_name AS ${prefix}creator_display_name`,
    `${alias}.created_at AS ${prefix}created_at`,
    `${alias}.expires_at AS ${prefix}expires_at`,
    `${alias}.used_at AS ${prefix}used_at`,
    `${alias}.revoked_at AS ${prefix}revoked_at`,
  ].join(",\n    ");
}

/**
 * One row per User with their Membership, their latest password-reset link,
 * and their latest Admin-issued link (if any). The second exists because a
 * self-service request, which anyone who knows the address can make, never
 * revokes an Admin-issued link, so the latest link alone would hide a pending
 * Admin-issued one from the Admin. Raw reset tokens and hashes are never
 * selected.
 */
const MEMBER_SUMMARY_SELECT = `SELECT
    u.id,
    u.email,
    u.handle,
    u.display_name,
    u.avatar_id,
    u.created_at AS user_created_at,
    m.role,
    m.status,
    m.created_at AS membership_created_at,
    m.updated_at AS membership_updated_at,
    ${resetColumns("latest", "reset_creator", "reset_")},
    ${resetColumns("admin_latest", "admin_reset_creator", "admin_reset_")}
  FROM users u
  JOIN memberships m ON m.user_id = u.id
  LEFT JOIN password_resets latest ON latest.id = (
    SELECT pr.id
      FROM password_resets pr
     WHERE pr.user_id = u.id
     ORDER BY pr.created_at DESC, pr.rowid DESC
     LIMIT 1
  )
  LEFT JOIN users reset_creator ON reset_creator.id = latest.created_by
  LEFT JOIN password_resets admin_latest ON admin_latest.id = (
    SELECT pr.id
      FROM password_resets pr
     WHERE pr.user_id = u.id AND pr.created_by <> pr.user_id
     ORDER BY pr.created_at DESC, pr.rowid DESC
     LIMIT 1
  )
  LEFT JOIN users admin_reset_creator ON admin_reset_creator.id = admin_latest.created_by`;

function toPasswordResetSummary(
  row: MemberSummaryRow,
  prefix: "reset_" | "admin_reset_",
  nowMs: number,
): PasswordResetSummary | null {
  const column = (name: keyof ResetColumns<"">): string | null => row[`${prefix}${name}`];
  const id = column("id");
  const userId = column("user_id");
  const createdBy = column("created_by");
  const creatorHandle = column("creator_handle");
  const creatorDisplayName = column("creator_display_name");
  const createdAt = column("created_at");
  const expiresAt = column("expires_at");
  if (
    id === null ||
    userId === null ||
    createdBy === null ||
    creatorHandle === null ||
    creatorDisplayName === null ||
    createdAt === null ||
    expiresAt === null
  ) {
    return null;
  }
  const usedAt = column("used_at");
  const revokedAt = column("revoked_at");
  return {
    id,
    userId,
    status: deriveOneTimeTokenStatus({ expiresAt, usedAt, revokedAt }, nowMs),
    createdBy: { id: createdBy, handle: creatorHandle, displayName: creatorDisplayName },
    createdAt,
    expiresAt,
    usedAt,
    revokedAt,
  };
}

function toMemberSummary(row: MemberSummaryRow, nowMs: number): MemberSummary {
  const role: Role = row.role === "admin" ? "admin" : "member";
  const status: MembershipStatus = row.status === "deactivated" ? "deactivated" : "active";
  return {
    id: row.id,
    email: row.email,
    handle: row.handle,
    displayName: row.display_name,
    avatar: deriveAvatar(row.handle, row.display_name, row.avatar_id),
    role,
    status,
    createdAt: row.user_created_at,
    joinedAt: row.membership_created_at,
    updatedAt: row.membership_updated_at,
    passwordReset: toPasswordResetSummary(row, "reset_", nowMs),
    adminIssuedReset: toPasswordResetSummary(row, "admin_reset_", nowMs),
  };
}

/** Reads one Admin-facing Member summary, including latest reset metadata. */
export function readMemberSummary(
  sql: DomainSqlStorage,
  userId: string,
  nowMs: number = Date.now(),
): MemberSummary | null {
  const row = sql
    .exec<MemberSummaryRow>(`${MEMBER_SUMMARY_SELECT} WHERE u.id = ?`, userId)
    .toArray()[0];
  return row === undefined ? null : toMemberSummary(row, nowMs);
}

export interface ListAdminMembersInput {
  actingUserId: string;
}

export type ListAdminMembersResult =
  | { status: "ok"; members: MemberSummary[] }
  | { status: "forbidden" };

/**
 * Lists every Member (active and deactivated) with email, role, status,
 * timestamps, Avatar, and latest reset-link metadata, oldest Membership first.
 * Admin-only; this is the only email-bearing member surface.
 */
export function listAdminMembers(
  sql: DomainSqlStorage,
  input: ListAdminMembersInput,
  nowMs: number = Date.now(),
): ListAdminMembersResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rows = sql
    .exec<MemberSummaryRow>(
      `${MEMBER_SUMMARY_SELECT}
        WHERE u.id NOT IN (SELECT id FROM bots)
        ORDER BY m.created_at ASC, u.rowid ASC`,
    )
    .toArray();
  return { status: "ok", members: rows.map((row) => toMemberSummary(row, nowMs)) };
}

export interface ListDirectoryMembersInput {
  actingUserId: string;
}

export type ListDirectoryMembersResult =
  | { status: "ok"; members: MemberDirectoryEntry[] }
  | { status: "forbidden" };

/**
 * Lists active Members for pickers: ID, Handle, display name, and derived
 * Avatar only, sorted case-insensitively by display name then Handle. Emails
 * are never selected, so they cannot leak through picker responses. Requires
 * an active Membership for `actingUserId` inside the DO transaction.
 */
export function listDirectoryMembers(
  sql: DomainSqlStorage,
  input: ListDirectoryMembersInput,
): ListDirectoryMembersResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rows = sql
    .exec<{ id: string; handle: string; display_name: string; avatar_id: string | null }>(
      `SELECT u.id, u.handle, u.display_name, u.avatar_id
         FROM users u
         JOIN memberships m ON m.user_id = u.id
        WHERE m.status = 'active'
        ORDER BY u.display_name COLLATE NOCASE ASC, u.handle ASC`,
    )
    .toArray();
  return {
    status: "ok",
    members: rows.map((row) => ({
      id: row.id,
      handle: row.handle,
      displayName: row.display_name,
      avatar: deriveAvatar(row.handle, row.display_name, row.avatar_id),
    })),
  };
}

export interface UpdateMemberInput {
  actingUserId: string;
  targetUserId: string;
  /** New role, or null to leave the role unchanged. */
  role: Role | null;
  /** New status, or null to leave the status unchanged. */
  status: MembershipStatus | null;
  maxAttempts: number;
  windowSeconds: number;
}

export type UpdateMemberResult =
  | {
      status: "updated";
      member: MemberSummary;
      /**
       * Every Channel whose member list changed with the Member's status,
       * including private ones. Only for telling those Channels' members: never
       * show it to the Admin (ADR-0003).
       */
      changedChannelIds: string[];
      /** Members whose pending reset link ended because the Admin who made it lost that role. */
      endedResetUserIds: string[];
      /** Deactivating the Member took a Custom status away that others may still show. */
      clearedCustomStatus: boolean;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "last_admin" }
  | { status: "rate_limited"; retryAfterSeconds: number };

export function joinedChannelIds(sql: DomainSqlStorage, userId: string): string[] {
  return listJoinedChannels(sql, userId).map((channel) => channel.id);
}

/**
 * Updates a Membership's role and/or status for an active Admin.
 *
 * - The last active Admin cannot be demoted or deactivated (`last_admin`); the
 *   count is checked inside this transaction, so concurrent updates serialize.
 * - Deactivation revokes every session for the User and every pending reset
 *   link, and removes the User from every private Channel, in the same
 *   transaction. It preserves the User, Membership row, authored content,
 *   DMs, and public Channel memberships, `#general` included.
 * - Deactivation or demotion from Admin revokes every pending invite and reset
 *   link the target created, in the same transaction.
 * - Reactivation restores the active status and ensures `#general` membership.
 *   It restores no private Channel: their members add the Member again.
 * - Role changes take effect immediately because every request re-reads the
 *   Membership and Admin transactions re-check `isActiveAdmin`.
 * - Every attempt consumes the Admin's member-mutation throttle window (never
 *   reset on success), while rejected origins and validation errors never reach
 *   this function.
 */
export function updateMember(
  sql: DomainSqlStorage,
  input: UpdateMemberInput,
  nowMs: number = Date.now(),
): UpdateMemberResult {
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

  const membership = sql
    .exec<{ role: string; status: string }>(
      "SELECT role, status FROM memberships WHERE user_id = ?",
      input.targetUserId,
    )
    .toArray()[0];
  if (membership === undefined || isBot(input.targetUserId)) {
    return { status: "not_found" };
  }
  const currentRole: Role = membership.role === "admin" ? "admin" : "member";
  const currentStatus: MembershipStatus =
    membership.status === "deactivated" ? "deactivated" : "active";
  const newRole = input.role ?? currentRole;
  const newStatus = input.status ?? currentStatus;

  const removesActiveAdmin =
    currentRole === "admin" &&
    currentStatus === "active" &&
    (newRole !== "admin" || newStatus !== "active");
  if (removesActiveAdmin) {
    const activeAdmins = sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM memberships WHERE role = 'admin' AND status = 'active'",
      )
      .one();
    if (Number(activeAdmins.count) <= 1) {
      return { status: "last_admin" };
    }
  }

  const roleChanged = newRole !== currentRole;
  const statusChanged = newStatus !== currentStatus;
  let changedChannelIds: string[] = [];
  let endedResetUserIds: string[] = [];
  let clearedCustomStatus = false;
  if (roleChanged || statusChanged) {
    const now = new Date(nowMs).toISOString();
    if (roleChanged) {
      sql.exec(
        "UPDATE memberships SET role = ?, updated_at = ? WHERE user_id = ?",
        newRole,
        now,
        input.targetUserId,
      );
    }
    if (statusChanged) {
      if (newStatus === "deactivated") {
        // A trigger clears it with the Membership.
        clearedCustomStatus = readCustomStatus(sql, input.targetUserId, nowMs) !== null;
        sql.exec(
          "UPDATE memberships SET status = 'deactivated', updated_at = ? WHERE user_id = ?",
          now,
          input.targetUserId,
        );
        revokeSessionsForUser(sql, input.targetUserId, { nowMs });
        // Read before the private Channel memberships go. The Channel memberships
        // that stay, in public Channels, leave their lists too: a list shows
        // active Members only.
        changedChannelIds = joinedChannelIds(sql, input.targetUserId);
        removeFromPrivateChannels(sql, input.targetUserId);
        // Pending reset links are revoked together with the deactivation so a
        // link cannot change the password while access is suspended.
        sql.exec(
          `UPDATE password_resets
              SET revoked_at = ?, revoked_by = ?
            WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
          now,
          input.actingUserId,
          input.targetUserId,
          now,
        );
      } else {
        sql.exec(
          "UPDATE memberships SET status = 'active', updated_at = ? WHERE user_id = ?",
          now,
          input.targetUserId,
        );
        const general = sql
          .exec<{ id: string }>("SELECT conversation_id AS id FROM channels WHERE is_general = 1")
          .toArray()[0];
        if (general !== undefined) {
          sql.exec(
            `INSERT OR IGNORE INTO channel_members (conversation_id, user_id, joined_at)
             VALUES (?, ?, ?)`,
            general.id,
            input.targetUserId,
            now,
          );
          // Reactivation ensures #general membership without reinitializing the
          // Member's read position: a preserved position keeps catching up on
          // Messages that arrived while deactivated, while a missing position
          // (or a membership restored here) starts at the newest sequence so
          // old history is not counted as Unread.
          ensureConversationReadPosition(sql, general.id, input.targetUserId, nowMs);
        }
        changedChannelIds = joinedChannelIds(sql, input.targetUserId);
      }
    }
    if (newRole !== "admin" || newStatus !== "active") {
      // A link outlives the Admin power that minted it, so losing that power
      // revokes every pending invite and reset link the target created.
      endedResetUserIds = sql
        .exec<{ user_id: string }>(
          `SELECT DISTINCT user_id FROM password_resets
            WHERE created_by = ? AND user_id <> created_by
              AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
          input.targetUserId,
          now,
        )
        .toArray()
        .map((row) => row.user_id);
      for (const table of ["invites", "password_resets"] as const) {
        sql.exec(
          `UPDATE ${table}
              SET revoked_at = ?, revoked_by = ?
            WHERE created_by = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
          now,
          input.actingUserId,
          input.targetUserId,
          now,
        );
      }
    }
  }

  const member = readMemberSummary(sql, input.targetUserId, nowMs);
  if (member === null) {
    return { status: "not_found" };
  }
  return { status: "updated", member, changedChannelIds, endedResetUserIds, clearedCustomStatus };
}
