/**
 * User Avatar metadata updates, authenticated download resolution, and async
 * R2 cleanup bookkeeping against the Workspace DO SQLite database.
 *
 * Avatar bytes live in local R2 (`FILES`) under an opaque `avatar_object_key`;
 * SQLite holds only metadata and an async `avatar_cleanup` queue so no R2 I/O
 * ever runs inside a SQLite transaction.
 */
import type { AvatarContentType } from "../../shared/avatar";
import { isActiveMember, readUserIdentity, type SessionIdentity } from "./auth";
import { queryInBatches } from "./sql-batch";

export interface SetUserAvatarInput {
  userId: string;
  avatarId: string;
  objectKey: string;
  contentType: AvatarContentType;
  byteSize: number;
}

export type SetUserAvatarResult =
  | { status: "updated"; identity: SessionIdentity; queuedCleanup: boolean }
  | { status: "unauthenticated" };

export interface RemoveUserAvatarInput {
  userId: string;
}

export type RemoveUserAvatarResult =
  | { status: "updated"; identity: SessionIdentity; queuedCleanup: boolean }
  | { status: "unauthenticated" };

export interface ResolveAvatarDownloadInput {
  actingUserId: string;
  avatarId: string;
}

export type ResolveAvatarDownloadResult =
  | { status: "ok"; objectKey: string; contentType: string }
  | { status: "not_found" }
  | { status: "forbidden" };

export type AvatarCleanupRow = {
  object_key: string;
  avatar_id: string;
  reason: string;
  queued_at: string;
};

type ExistingAvatarRow = {
  avatar_id: string | null;
  avatar_object_key: string | null;
};

/**
 * Installs a newly uploaded Avatar for an active Member and queues any
 * superseded R2 object key for asynchronous cleanup.
 */
export function setUserAvatar(
  sql: SqlStorage,
  input: SetUserAvatarInput,
  nowMs: number = Date.now(),
): SetUserAvatarResult {
  if (!isActiveMember(sql, input.userId)) {
    return { status: "unauthenticated" };
  }

  const existing = sql
    .exec<ExistingAvatarRow>(
      "SELECT avatar_id, avatar_object_key FROM users WHERE id = ?",
      input.userId,
    )
    .toArray()[0];
  if (existing === undefined) {
    return { status: "unauthenticated" };
  }

  const now = new Date(nowMs).toISOString();
  sql.exec(
    `UPDATE users
        SET avatar_id = ?,
            avatar_object_key = ?,
            avatar_content_type = ?,
            avatar_byte_size = ?,
            avatar_updated_at = ?,
            updated_at = ?
      WHERE id = ?`,
    input.avatarId,
    input.objectKey,
    input.contentType,
    input.byteSize,
    now,
    now,
    input.userId,
  );

  let queuedCleanup = false;
  if (
    existing.avatar_object_key !== null &&
    existing.avatar_id !== null &&
    existing.avatar_object_key !== input.objectKey
  ) {
    sql.exec(
      `INSERT OR IGNORE INTO avatar_cleanup (object_key, avatar_id, reason, queued_at)
       VALUES (?, ?, 'replaced', ?)`,
      existing.avatar_object_key,
      existing.avatar_id,
      now,
    );
    queuedCleanup = true;
  }

  const identity = readUserIdentity(sql, input.userId);
  if (identity === null) {
    return { status: "unauthenticated" };
  }
  return { status: "updated", identity, queuedCleanup };
}

/**
 * Removes an active Member's custom Avatar so they fall back to generated
 * initials, queueing the removed R2 object key for asynchronous cleanup.
 */
export function removeUserAvatar(
  sql: SqlStorage,
  input: RemoveUserAvatarInput,
  nowMs: number = Date.now(),
): RemoveUserAvatarResult {
  if (!isActiveMember(sql, input.userId)) {
    return { status: "unauthenticated" };
  }

  const existing = sql
    .exec<ExistingAvatarRow>(
      "SELECT avatar_id, avatar_object_key FROM users WHERE id = ?",
      input.userId,
    )
    .toArray()[0];
  if (existing === undefined) {
    return { status: "unauthenticated" };
  }

  const now = new Date(nowMs).toISOString();
  let queuedCleanup = false;
  if (existing.avatar_object_key !== null && existing.avatar_id !== null) {
    sql.exec(
      `UPDATE users
          SET avatar_id = NULL,
              avatar_object_key = NULL,
              avatar_content_type = NULL,
              avatar_byte_size = NULL,
              avatar_updated_at = NULL,
              updated_at = ?
        WHERE id = ?`,
      now,
      input.userId,
    );
    sql.exec(
      `INSERT OR IGNORE INTO avatar_cleanup (object_key, avatar_id, reason, queued_at)
       VALUES (?, ?, 'removed', ?)`,
      existing.avatar_object_key,
      existing.avatar_id,
      now,
    );
    queuedCleanup = true;
  }

  const identity = readUserIdentity(sql, input.userId);
  if (identity === null) {
    return { status: "unauthenticated" };
  }
  return { status: "updated", identity, queuedCleanup };
}

/**
 * Resolves an Avatar image for download by an active Workspace Member.
 * Deactivated Users keep their uploaded Avatar visible on historical Messages,
 * so the owner's Membership status is intentionally not restricted here — only
 * the requesting Member must be active.
 */
export function resolveAvatarDownload(
  sql: SqlStorage,
  input: ResolveAvatarDownloadInput,
): ResolveAvatarDownloadResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const row = sql
    .exec<{ avatar_object_key: string | null; avatar_content_type: string | null }>(
      `SELECT avatar_object_key, avatar_content_type
         FROM users
        WHERE avatar_id = ?`,
      input.avatarId,
    )
    .toArray()[0];
  if (
    row === undefined ||
    row.avatar_object_key === null ||
    row.avatar_content_type === null
  ) {
    return { status: "not_found" };
  }
  return {
    status: "ok",
    objectKey: row.avatar_object_key,
    contentType: row.avatar_content_type,
  };
}

/** Whether any superseded or removed Avatar objects await R2 deletion. */
export function hasAvatarCleanupWork(sql: SqlStorage): boolean {
  const rows = sql.exec<{ present: number }>("SELECT 1 AS present FROM avatar_cleanup LIMIT 1").toArray();
  return rows.length > 0;
}

/** Lists up to `limit` queued Avatar object keys oldest-first for R2 deletion. */
export function listAvatarCleanupRows(sql: SqlStorage, limit: number = 100): AvatarCleanupRow[] {
  return sql
    .exec<AvatarCleanupRow>(
      `SELECT object_key, avatar_id, reason, queued_at
         FROM avatar_cleanup
        ORDER BY queued_at ASC, object_key ASC
        LIMIT ?`,
      limit,
    )
    .toArray();
}

/** Removes successfully deleted Avatar object keys from the cleanup queue. */
export function removeAvatarCleanupRows(sql: SqlStorage, objectKeys: readonly string[]): void {
  if (objectKeys.length === 0) {
    return;
  }
  queryInBatches<Record<string, never>, string>(sql, objectKeys, (placeholders, batch) => ({
    query: `DELETE FROM avatar_cleanup WHERE object_key IN (${placeholders})`,
    params: batch,
  }));
}
