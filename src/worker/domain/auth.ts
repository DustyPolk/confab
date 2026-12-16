/**
 * Session authentication and identity reads against the Workspace DO database.
 * Callers must run these inside a DO transaction so the rolling session update
 * and identity read are consistent.
 */
import type { ChannelVisibility, MembershipStatus, Role } from "../../shared/api";
import { isSessionActive, rollSession } from "../auth/session";

export interface SessionIdentity {
  user: {
    id: string;
    email: string;
    handle: string;
    displayName: string;
    createdAt: string;
  };
  membership: {
    role: Role;
    status: MembershipStatus;
    createdAt: string;
  };
  workspace: {
    id: string;
    name: string;
    createdAt: string;
  };
  generalChannel: {
    id: string;
    slug: string;
    visibility: ChannelVisibility;
    isGeneral: boolean;
    joined: boolean;
  };
}

/**
 * Reads the fixed public #general Channel and whether the given User belongs
 * to it. Returns null only if the Workspace has no #general Channel (which
 * cannot happen after setup).
 */
export function readGeneralChannel(
  sql: SqlStorage,
  userId: string,
): SessionIdentity["generalChannel"] | null {
  const rows = sql
    .exec<{ id: string; slug: string; visibility: string; is_general: number }>(
      "SELECT conversation_id AS id, slug, visibility, is_general FROM channels WHERE is_general = 1",
    )
    .toArray();
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const joinedRows = sql
    .exec<{ present: number }>(
      "SELECT 1 AS present FROM channel_members WHERE conversation_id = ? AND user_id = ?",
      row.id,
      userId,
    )
    .toArray();
  return {
    id: row.id,
    slug: row.slug,
    visibility: row.visibility === "private" ? "private" : "public",
    isGeneral: row.is_general === 1,
    joined: joinedRows.length > 0,
  };
}

/**
 * Validates an opaque session token hash, checks the Membership is active,
 * rolls the session's 30-day expiry forward, and returns the acting identity.
 * Returns null for unknown, expired, revoked, or deactivated sessions.
 */
export function authenticateSession(
  sql: SqlStorage,
  tokenHash: string,
  nowMs: number = Date.now(),
): SessionIdentity | null {
  const rows = sql
    .exec<{
      session_id: string;
      expires_at: string;
      revoked_at: string | null;
      user_id: string;
      email: string;
      handle: string;
      display_name: string;
      user_created_at: string;
      role: string;
      status: string;
      membership_created_at: string;
      workspace_id: string;
      workspace_name: string;
      workspace_created_at: string;
    }>(
      `SELECT
         s.id AS session_id,
         s.expires_at,
         s.revoked_at,
         u.id AS user_id,
         u.email,
         u.handle,
         u.display_name,
         u.created_at AS user_created_at,
         m.role,
         m.status,
         m.created_at AS membership_created_at,
         w.id AS workspace_id,
         w.name AS workspace_name,
         w.created_at AS workspace_created_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN memberships m ON m.user_id = s.user_id
       JOIN workspace w ON w.id = m.workspace_id
       WHERE s.token_hash = ?`,
      tokenHash,
    )
    .toArray();
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  if (!isSessionActive({ expiresAt: row.expires_at, revokedAt: row.revoked_at }, nowMs)) {
    return null;
  }
  if (row.status !== "active") {
    return null;
  }
  if (row.role !== "admin" && row.role !== "member") {
    return null;
  }

  const generalChannel = readGeneralChannel(sql, row.user_id);
  if (generalChannel === null) {
    return null;
  }

  const rolled = rollSession(nowMs);
  sql.exec(
    "UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?",
    rolled.lastUsedAt,
    rolled.expiresAt,
    row.session_id,
  );

  return {
    user: {
      id: row.user_id,
      email: row.email,
      handle: row.handle,
      displayName: row.display_name,
      createdAt: row.user_created_at,
    },
    membership: {
      role: row.role,
      status: "active",
      createdAt: row.membership_created_at,
    },
    workspace: {
      id: row.workspace_id,
      name: row.workspace_name,
      createdAt: row.workspace_created_at,
    },
    generalChannel,
  };
}
