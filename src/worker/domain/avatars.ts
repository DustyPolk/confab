/**
 * User Avatar upload reservations, metadata updates, authenticated download
 * resolution, expiry, and async R2 cleanup bookkeeping against the Workspace
 * DO SQLite database.
 *
 * Avatar bytes live in local R2 (`FILES`) under an opaque `avatar_object_key`;
 * SQLite holds only metadata, in-flight reservations (`pending_avatars`), and
 * an async `avatar_cleanup` queue so no R2 I/O ever runs inside a SQLite
 * transaction and interrupted uploads cannot leak permanent R2 orphans.
 */
import { MAX_AVATAR_BYTES, type AvatarContentType } from "../../shared/avatar";
import type { RateLimitConfig } from "../config";
import { isActiveMember, readUserIdentity, type SessionIdentity } from "./auth";
import {
  CLEANUP_QUEUE_BATCH_LIMIT,
  hasWorkspaceStorageCapacity,
  listCleanupQueueRows,
  removeCleanupQueueRows,
  type CleanupQueueRowMap,
} from "./local-r2";
import { avatarUploadRateLimitBucket, consumeRateLimit } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

/**
 * Provisional content type written to `pending_avatars.content_type` when
 * pre-body admission runs before magic-byte detection. Migration 14 enforces
 * `CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp'))` on the
 * reservation table; `setUserAvatar` always overwrites `users.avatar_content_type`
 * with the authoritative magic-byte-detected content type on commit.
 */
const PROVISIONAL_PENDING_AVATAR_CONTENT_TYPE: AvatarContentType = "image/png";

export interface BeginAvatarUploadInput {
  userId: string;
  avatarId: string;
  objectKey: string;
  contentType?: AvatarContentType;
  byteSize: number;
}

export interface BeginAvatarUploadLimits {
  pendingTtlSeconds: number;
  uploadRateLimit: RateLimitConfig;
  maxPendingCount: number;
  maxWorkspaceBytes: number;
}

export type BeginAvatarUploadResult =
  | { status: "reserved"; expiresAt: string }
  | { status: "unauthenticated" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "too_many_pending_avatars" }
  | { status: "workspace_storage_quota_exceeded" };

export interface DiscardPendingAvatarInput {
  avatarId: string;
  userId: string;
  /**
   * Whether bytes may already have been written to local R2 for this
   * reservation (default true). Pass false when rejecting pre-R2 (e.g., body
   * read failure or invalid image bytes) to release the reservation without
   * queueing a non-existent R2 object for deletion.
   */
  objectWritten?: boolean;
}

export type DiscardPendingAvatarResult =
  | { status: "discarded"; queuedCleanup: boolean }
  | { status: "not_found" };

export interface SetUserAvatarInput {
  userId: string;
  avatarId: string;
  objectKey: string;
  contentType: AvatarContentType;
  byteSize: number;
}

export type SetUserAvatarResult =
  | { status: "updated"; identity: SessionIdentity; queuedCleanup: boolean }
  | { status: "expired"; queuedCleanup: boolean }
  | { status: "unauthenticated"; queuedCleanup: boolean };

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

export type AvatarCleanupRow = CleanupQueueRowMap["avatar_cleanup"];

type ExistingAvatarRow = {
  avatar_id: string | null;
  avatar_object_key: string | null;
  avatar_byte_size: number | null;
};

/** Queues an Avatar object for the grace-delayed delete; `byteSize` keeps it counted in the storage quota until then. */
function queueAvatarCleanup(
  sql: DomainSqlStorage,
  object: { objectKey: string; avatarId: string; byteSize: number },
  reason: "replaced" | "removed" | "abandoned",
  queuedAtIso: string,
): void {
  sql.exec(
    `INSERT OR IGNORE INTO avatar_cleanup (object_key, avatar_id, reason, queued_at, byte_size)
     VALUES (?, ?, ?, ?, ?)`,
    object.objectKey,
    object.avatarId,
    reason,
    queuedAtIso,
    object.byteSize,
  );
}

/**
 * Atomically checks active Membership, consumes the Member's Avatar upload
 * rate-limit bucket, enforces the per-Member concurrent pending-Avatar cap and
 * the unified Workspace local-R2 byte quota, and records a `pending_avatars`
 * reservation before the Worker buffers request bytes or writes to local R2.
 */
export function beginAvatarUpload(
  sql: DomainSqlStorage,
  input: BeginAvatarUploadInput,
  limits: BeginAvatarUploadLimits,
  nowMs: number = Date.now(),
): BeginAvatarUploadResult {
  if (!isActiveMember(sql, input.userId)) {
    return { status: "unauthenticated" };
  }
  if (
    !Number.isInteger(input.byteSize) ||
    input.byteSize <= 0 ||
    input.byteSize > MAX_AVATAR_BYTES
  ) {
    throw new RangeError("Avatar byte size is outside the allowed range.");
  }

  const rateLimit = consumeRateLimit(
    sql,
    {
      bucket: avatarUploadRateLimitBucket(input.userId),
      maxAttempts: limits.uploadRateLimit.maxAttempts,
      windowSeconds: limits.uploadRateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rateLimit.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rateLimit.retryAfterSeconds };
  }

  const pendingRow = sql
    .exec<{ pending_count: number }>(
      "SELECT COUNT(*) AS pending_count FROM pending_avatars WHERE user_id = ?",
      input.userId,
    )
    .one();
  if (Number(pendingRow.pending_count) + 1 > limits.maxPendingCount) {
    return { status: "too_many_pending_avatars" };
  }

  if (!hasWorkspaceStorageCapacity(sql, input.byteSize, limits.maxWorkspaceBytes)) {
    return { status: "workspace_storage_quota_exceeded" };
  }

  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + limits.pendingTtlSeconds * 1000).toISOString();
  sql.exec(
    `INSERT INTO pending_avatars (
       avatar_id, user_id, object_key, content_type, byte_size, created_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.avatarId,
    input.userId,
    input.objectKey,
    input.contentType ?? PROVISIONAL_PENDING_AVATAR_CONTENT_TYPE,
    input.byteSize,
    createdAt,
    expiresAt,
  );
  return { status: "reserved", expiresAt };
}

/**
 * Removes an in-flight `pending_avatars` reservation after a failed validation,
 * aborted upload, or failed R2 write, and queues its R2 object key for cleanup
 * when bytes may already have been written (`objectWritten !== false`).
 */
export function discardPendingAvatar(
  sql: DomainSqlStorage,
  input: DiscardPendingAvatarInput,
  nowMs: number = Date.now(),
): DiscardPendingAvatarResult {
  const row = sql
    .exec<{ object_key: string; byte_size: number }>(
      `SELECT object_key, byte_size
         FROM pending_avatars
        WHERE avatar_id = ? AND user_id = ?`,
      input.avatarId,
      input.userId,
    )
    .toArray()[0];
  if (row === undefined) {
    return { status: "not_found" };
  }
  const queuedCleanup = input.objectWritten !== false;
  if (queuedCleanup) {
    const nowIso = new Date(nowMs).toISOString();
    // The reservation's size: at least what the failed put can have written.
    queueAvatarCleanup(
      sql,
      { objectKey: row.object_key, avatarId: input.avatarId, byteSize: Number(row.byte_size) },
      "abandoned",
      nowIso,
    );
  }
  sql.exec("DELETE FROM pending_avatars WHERE avatar_id = ?", input.avatarId);
  return { status: "discarded", queuedCleanup };
}

/**
 * Promotes a reserved Avatar upload onto an active Member's `users` row,
 * removes its `pending_avatars` reservation, and queues any superseded R2
 * object key for asynchronous cleanup. If the Member was deactivated or the
 * reservation expired while the R2 write was in flight, refuses to activate
 * the Avatar and queues the candidate object key as `abandoned`.
 */
export function setUserAvatar(
  sql: DomainSqlStorage,
  input: SetUserAvatarInput,
  nowMs: number = Date.now(),
): SetUserAvatarResult {
  if (
    !Number.isInteger(input.byteSize) ||
    input.byteSize <= 0 ||
    input.byteSize > MAX_AVATAR_BYTES
  ) {
    throw new RangeError("Avatar byte size is outside the allowed range.");
  }
  const now = new Date(nowMs).toISOString();
  const pending = sql
    .exec<{ avatar_id: string }>(
      `SELECT avatar_id
         FROM pending_avatars
        WHERE avatar_id = ? AND user_id = ? AND object_key = ?`,
      input.avatarId,
      input.userId,
      input.objectKey,
    )
    .toArray()[0];

  if (!isActiveMember(sql, input.userId)) {
    if (pending !== undefined) {
      sql.exec("DELETE FROM pending_avatars WHERE avatar_id = ?", input.avatarId);
    }
    queueAvatarCleanup(sql, input, "abandoned", now);
    return { status: "unauthenticated", queuedCleanup: true };
  }

  if (pending === undefined) {
    queueAvatarCleanup(sql, input, "abandoned", now);
    return { status: "expired", queuedCleanup: true };
  }

  const existing = sql
    .exec<ExistingAvatarRow>(
      "SELECT avatar_id, avatar_object_key, avatar_byte_size FROM users WHERE id = ?",
      input.userId,
    )
    .toArray()[0];
  if (existing === undefined) {
    sql.exec("DELETE FROM pending_avatars WHERE avatar_id = ?", input.avatarId);
    queueAvatarCleanup(sql, input, "abandoned", now);
    return { status: "unauthenticated", queuedCleanup: true };
  }

  sql.exec("DELETE FROM pending_avatars WHERE avatar_id = ?", input.avatarId);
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
    queueAvatarCleanup(
      sql,
      {
        objectKey: existing.avatar_object_key,
        avatarId: existing.avatar_id,
        byteSize: Number(existing.avatar_byte_size ?? 0),
      },
      "replaced",
      now,
    );
    queuedCleanup = true;
  }

  const identity = readUserIdentity(sql, input.userId);
  if (identity === null) {
    return { status: "unauthenticated", queuedCleanup };
  }
  return { status: "updated", identity, queuedCleanup };
}

/**
 * Removes an active Member's custom Avatar so they fall back to generated
 * initials, queueing the removed R2 object key for asynchronous cleanup.
 */
export function removeUserAvatar(
  sql: DomainSqlStorage,
  input: RemoveUserAvatarInput,
  nowMs: number = Date.now(),
): RemoveUserAvatarResult {
  if (!isActiveMember(sql, input.userId)) {
    return { status: "unauthenticated" };
  }

  const existing = sql
    .exec<ExistingAvatarRow>(
      "SELECT avatar_id, avatar_object_key, avatar_byte_size FROM users WHERE id = ?",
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
    queueAvatarCleanup(
      sql,
      {
        objectKey: existing.avatar_object_key,
        avatarId: existing.avatar_id,
        byteSize: Number(existing.avatar_byte_size ?? 0),
      },
      "removed",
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
  sql: DomainSqlStorage,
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

/**
 * Moves expired `pending_avatars` reservations into `avatar_cleanup` with
 * reason `abandoned` and deletes the pending rows. Returns the number of
 * expired reservations swept.
 */
export function expirePendingAvatars(sql: DomainSqlStorage, nowMs: number): number {
  const nowIso = new Date(nowMs).toISOString();
  const expired = sql
    .exec<{ avatar_id: string; object_key: string; byte_size: number }>(
      `SELECT avatar_id, object_key, byte_size
         FROM pending_avatars
        WHERE expires_at <= ?`,
      nowIso,
    )
    .toArray();
  for (const row of expired) {
    queueAvatarCleanup(
      sql,
      { objectKey: row.object_key, avatarId: row.avatar_id, byteSize: Number(row.byte_size) },
      "abandoned",
      nowIso,
    );
    sql.exec("DELETE FROM pending_avatars WHERE avatar_id = ?", row.avatar_id);
  }
  return expired.length;
}

/** Whether any pending Avatar reservation still waits for its expiry sweep. */
export function hasPendingAvatarReservations(sql: DomainSqlStorage): boolean {
  return sql.exec<{ present: number }>("SELECT 1 AS present FROM pending_avatars LIMIT 1").toArray().length > 0;
}

/** Lists up to `limit` queued Avatar object keys oldest-first for R2 deletion. */
export function listAvatarCleanupRows(
  sql: DomainSqlStorage,
  limit: number = CLEANUP_QUEUE_BATCH_LIMIT,
): AvatarCleanupRow[] {
  return listCleanupQueueRows(sql, "avatar_cleanup", limit);
}

/** Removes successfully deleted Avatar object keys from the cleanup queue. */
export function removeAvatarCleanupRows(
  sql: DomainSqlStorage,
  objectKeys: readonly string[],
): void {
  removeCleanupQueueRows(sql, "avatar_cleanup", objectKeys);
}
