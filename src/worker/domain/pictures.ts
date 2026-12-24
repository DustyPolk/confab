/**
 * What the uploads of Avatars and Custom emoji, and the pictures of Link previews, share. An upload is reserved in
 * `pending_avatars` before its bytes are written to local R2, so one that breaks
 * off leaves nothing: its row expires, and its object is deleted. Objects no
 * longer used wait in `avatar_cleanup`. Both tables are named after the Avatars
 * that they were made for.
 */
import type { AvatarContentType } from "../../shared/avatar";
import { hasWorkspaceStorageCapacity } from "./local-r2";
import type { DomainSqlStorage } from "./sql-storage";

/**
 * Written to `pending_avatars.content_type` until the first bytes are read. Its
 * CHECK knows no GIF, and nothing reads the column.
 */
export const PROVISIONAL_CONTENT_TYPE: AvatarContentType = "image/png";

/** An Avatar, Custom emoji, or Link preview, by its own ID. */
export interface StoredPicture {
  objectKey: string;
  pictureId: string;
  byteSize: number;
}

/** Queues an object for the grace-delayed delete; `byteSize` keeps it counted in the storage quota until then. */
export function queuePictureCleanup(
  sql: DomainSqlStorage,
  picture: StoredPicture,
  reason: "replaced" | "removed" | "abandoned",
  queuedAtIso: string,
): void {
  sql.exec(
    `INSERT OR IGNORE INTO avatar_cleanup (object_key, avatar_id, reason, queued_at, byte_size)
     VALUES (?, ?, ?, ?, ?)`,
    picture.objectKey,
    picture.pictureId,
    reason,
    queuedAtIso,
    picture.byteSize,
  );
}

export interface PictureReservationLimits {
  pendingTtlSeconds: number;
  /** Uploads that one Member may have in progress, of both kinds together. */
  maxPendingCount: number;
  maxWorkspaceBytes: number;
}

export type ReservePictureResult =
  | { status: "reserved"; expiresAt: string }
  | { status: "too_many_pending" }
  | { status: "workspace_storage_quota_exceeded" };

export function reservePicture(
  sql: DomainSqlStorage,
  input: StoredPicture & { userId: string; maxBytes: number; contentType?: AvatarContentType },
  limits: PictureReservationLimits,
  nowMs: number,
): ReservePictureResult {
  assertPictureSize(input.byteSize, input.maxBytes);
  const pending = sql
    .exec<{ pending_count: number }>(
      "SELECT COUNT(*) AS pending_count FROM pending_avatars WHERE user_id = ?",
      input.userId,
    )
    .one();
  if (Number(pending.pending_count) + 1 > limits.maxPendingCount) {
    return { status: "too_many_pending" };
  }
  if (!hasWorkspaceStorageCapacity(sql, input.byteSize, limits.maxWorkspaceBytes)) {
    return { status: "workspace_storage_quota_exceeded" };
  }
  const expiresAt = new Date(nowMs + limits.pendingTtlSeconds * 1000).toISOString();
  sql.exec(
    `INSERT INTO pending_avatars (
       avatar_id, user_id, object_key, content_type, byte_size, created_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.pictureId,
    input.userId,
    input.objectKey,
    input.contentType ?? PROVISIONAL_CONTENT_TYPE,
    input.byteSize,
    new Date(nowMs).toISOString(),
    expiresAt,
  );
  return { status: "reserved", expiresAt };
}

export function assertPictureSize(byteSize: number, maxBytes: number): void {
  if (!Number.isInteger(byteSize) || byteSize <= 0 || byteSize > maxBytes) {
    throw new RangeError("Picture byte size is outside the allowed range.");
  }
}

/** Ends the reservation of an upload whose bytes are written. False when it had expired. */
export function takePictureReservation(
  sql: DomainSqlStorage,
  { pictureId, objectKey, userId }: Omit<StoredPicture, "byteSize"> & { userId: string },
): boolean {
  const reserved =
    sql
      .exec(
        "SELECT 1 FROM pending_avatars WHERE avatar_id = ? AND user_id = ? AND object_key = ?",
        pictureId,
        userId,
        objectKey,
      )
      .toArray().length > 0;
  if (reserved) {
    sql.exec("DELETE FROM pending_avatars WHERE avatar_id = ?", pictureId);
  }
  return reserved;
}
