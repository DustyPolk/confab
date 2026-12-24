/**
 * Attachment metadata, claim, download-authorization, expiry, and cleanup
 * bookkeeping against the Workspace DO database.
 *
 * Bytes live only in local R2 under an opaque random object key; SQLite stores
 * metadata only. Lifecycle:
 * - `createPendingAttachment` stores an uploader-owned pending row with a
 *   24-hour (configurable deployment TTL) expiry before the bytes are written;
 *   pending rows are invisible to other Members and cannot be downloaded.
 * - `markAttachmentStored` records that the Worker's put succeeded. Only then
 *   does the upload answer 201, and only then may a Message claim the row.
 * - `beginAttachmentPreview` / `addAttachmentPreview` give a pending photo the
 *   small picture that Conversations show. It lives and goes with its row.
 * - `checkPendingAttachmentsForClaim` / `claimPendingAttachments` validate all
 *   referenced IDs (count, ownership, pending state, expiry, stored) before writing, then
 *   link them to the new Message with their 0-9 display positions inside the
 *   same DO transaction as the Message insert. Any failure rolls the claim back
 *   with the Message, so a claim is atomic.
 * - `discardPendingAttachment` removes an abandoned upload and queues its R2
 *   object for the grace-delayed delete.
 * - `resolveAttachmentDownload` authorizes a download against current
 *   Conversation membership and live Message state; pending, expired, deleted,
 *   unknown, and inaccessible Attachments are indistinguishable (`not_found`).
 * - `removeMessageAttachments` runs inside the Tombstone transaction: it deletes
 *   metadata and queues R2 object keys for deletion.
 * - `expirePendingAttachments` runs inside a maintenance transaction: it removes
 *   expired pending metadata and queues their R2 keys. The Workspace DO alarm
 *   deletes a queued object once it has waited out the R2 delete grace and
 *   retries a failed delete later.
 */
import type { Attachment } from "../../shared/api";
import {
  ATTACHMENT_MAX_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  ATTACHMENT_PREVIEW_MAX_BYTES,
  attachmentExpiresAt,
  isAttachmentExpired,
  isInlinePreviewContentType,
} from "../../shared/attachments";
import type { PictureSize } from "../../shared/picture-bytes";
import type { AttachmentQuotas, RateLimitConfig } from "../config";
import { isActiveMember } from "./auth";
import { checkConversationAccess } from "./conversation-access";
import {
  CLEANUP_QUEUE_BATCH_LIMIT,
  hasWorkspaceStorageCapacity,
  listCleanupQueueRows,
  removeCleanupQueueRows,
  type CleanupQueueRowMap,
} from "./local-r2";
import {
  queuePictureCleanup,
  reservePicture,
  takePictureReservation,
  type PictureReservationLimits,
  type ReservePictureResult,
} from "./pictures";
import { attachmentUploadRateLimitBucket, consumeRateLimit } from "./rate-limit";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

export type AttachmentRow = {
  id: string;
  uploader_id: string;
  object_key: string;
  filename: string;
  content_type: string;
  byte_size: number;
  voice_duration_ms: number | null;
  /** The preview's columns are all set or all null. */
  preview_object_key: string | null;
  preview_content_type: string | null;
  preview_byte_size: number | null;
  preview_width: number | null;
  preview_height: number | null;
  status: "pending" | "attached";
  /** 1 once the upload's bytes are in R2 (`markAttachmentStored`); always 1 on an attached row. */
  stored: number;
  conversation_id: string | null;
  message_id: string | null;
  position: number | null;
  created_at: string;
  expires_at: string;
  attached_at: string | null;
};

type AttachmentMetadataRow = Pick<
  AttachmentRow,
  "id" | "filename" | "content_type" | "byte_size" | "voice_duration_ms" | "preview_width" | "preview_height"
>;

export const ATTACHMENT_SELECT = `SELECT
    id,
    uploader_id,
    object_key,
    filename,
    content_type,
    byte_size,
    voice_duration_ms,
    preview_object_key,
    preview_content_type,
    preview_byte_size,
    preview_width,
    preview_height,
    status,
    stored,
    conversation_id,
    message_id,
    position,
    created_at,
    expires_at,
    attached_at
  FROM attachments`;

/** Maps an Attachment row to the public DTO (never exposes the R2 object key or uploader). */
export function toAttachment(row: AttachmentMetadataRow): Attachment {
  return {
    id: row.id,
    filename: row.filename,
    contentType: row.content_type,
    byteSize: Number(row.byte_size),
    ...(row.voice_duration_ms === null ? {} : { voiceDurationMs: Number(row.voice_duration_ms) }),
    ...(row.preview_width === null || row.preview_height === null
      ? {}
      : { preview: { width: Number(row.preview_width), height: Number(row.preview_height) } }),
  };
}

type MessageAttachmentMetadataRow = AttachmentMetadataRow & {
  message_id: string;
};

/** Loads attached Attachments for a set of Messages in batched queries, preserving display order per Message. */
export function listAttachmentsByMessage(
  sql: DomainSqlStorage,
  messageIds: readonly string[],
): Map<string, Attachment[]> {
  const attachmentsByMessage = new Map<string, Attachment[]>();
  const rows = queryInBatches<MessageAttachmentMetadataRow, string>(
    sql,
    messageIds,
    (placeholders, batch) => ({
      query: `SELECT id, message_id, filename, content_type, byte_size, voice_duration_ms, preview_width, preview_height
                FROM attachments
               WHERE message_id IN (${placeholders})
               ORDER BY position ASC`,
      params: batch,
    }),
  );
  for (const row of rows) {
    const list = attachmentsByMessage.get(row.message_id);
    if (list === undefined) {
      attachmentsByMessage.set(row.message_id, [toAttachment(row)]);
    } else {
      list.push(toAttachment(row));
    }
  }
  return attachmentsByMessage;
}

/** Loads one Message's attached Attachments in display order. */
export function listMessageAttachments(sql: DomainSqlStorage, messageId: string): Attachment[] {
  return listAttachmentsByMessage(sql, [messageId]).get(messageId) ?? [];
}

/** Whether a Message currently has at least one Attachment (used by edit body rules). */
export function messageHasAttachments(sql: DomainSqlStorage, messageId: string): boolean {
  const rows = sql
    .exec<{ present: number }>(
      "SELECT 1 AS present FROM attachments WHERE message_id = ? LIMIT 1",
      messageId,
    )
    .toArray();
  return rows.length > 0;
}

export interface CreatePendingAttachmentInput {
  id: string;
  uploaderId: string;
  objectKey: string;
  filename: string;
  contentType: string;
  byteSize: number;
  /** Set for a Voice message. */
  voiceDurationMs: number | null;
}

export interface CreatePendingAttachmentLimits {
  pendingTtlSeconds: number;
  uploadRateLimit: RateLimitConfig;
  quotas: AttachmentQuotas;
}

export type CreatePendingAttachmentResult =
  | { status: "created"; attachment: Attachment; expiresAt: string }
  | { status: "forbidden" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "pending_limit_exceeded" }
  | { status: "workspace_quota_exceeded" };

/**
 * Atomically checks active Membership, consumes the uploader's upload
 * rate-limit bucket, enforces per-Member pending count/byte caps and the
 * Workspace-wide total Attachment byte quota, and reserves a pending
 * Attachment row before the Worker streams bytes into R2. Because this runs in
 * one serialized DO transaction, concurrent uploads cannot race past any cap.
 */
export function createPendingAttachment(
  sql: DomainSqlStorage,
  input: CreatePendingAttachmentInput,
  limits: CreatePendingAttachmentLimits,
  nowMs: number,
): CreatePendingAttachmentResult {
  if (!isActiveMember(sql, input.uploaderId)) {
    return { status: "forbidden" };
  }
  if (
    !Number.isInteger(input.byteSize) ||
    input.byteSize <= 0 ||
    input.byteSize > ATTACHMENT_MAX_BYTES
  ) {
    throw new RangeError("Attachment byte size is outside the allowed range.");
  }

  const rateLimit = consumeRateLimit(
    sql,
    {
      bucket: attachmentUploadRateLimitBucket(input.uploaderId),
      maxAttempts: limits.uploadRateLimit.maxAttempts,
      windowSeconds: limits.uploadRateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rateLimit.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rateLimit.retryAfterSeconds };
  }

  const pendingTotals = sql
    .exec<{ pending_count: number; pending_bytes: number }>(
      `SELECT COUNT(*) AS pending_count, COALESCE(SUM(byte_size), 0) AS pending_bytes
         FROM attachments
        WHERE uploader_id = ? AND status = 'pending'`,
      input.uploaderId,
    )
    .one();
  if (
    Number(pendingTotals.pending_count) + 1 > limits.quotas.maxPendingCount ||
    Number(pendingTotals.pending_bytes) + input.byteSize > limits.quotas.maxPendingBytes
  ) {
    return { status: "pending_limit_exceeded" };
  }

  if (!hasWorkspaceStorageCapacity(sql, input.byteSize, limits.quotas.maxWorkspaceBytes)) {
    return { status: "workspace_quota_exceeded" };
  }

  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = attachmentExpiresAt(nowMs, limits.pendingTtlSeconds);
  sql.exec(
    `INSERT INTO attachments (
       id, uploader_id, object_key, filename, content_type, byte_size, voice_duration_ms, status, stored,
       conversation_id, message_id, position, created_at, expires_at, attached_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, ?, ?, NULL)`,
    input.id,
    input.uploaderId,
    input.objectKey,
    input.filename,
    input.contentType,
    input.byteSize,
    input.voiceDurationMs,
    createdAt,
    expiresAt,
  );
  return {
    status: "created",
    attachment: {
      id: input.id,
      filename: input.filename,
      contentType: input.contentType,
      byteSize: input.byteSize,
      ...(input.voiceDurationMs === null ? {} : { voiceDurationMs: input.voiceDurationMs }),
    },
    expiresAt,
  };
}

export interface MarkAttachmentStoredInput {
  attachmentId: string;
  actingUserId: string;
}

export type MarkAttachmentStoredResult = { status: "stored" } | { status: "not_found" };

/**
 * Records that a pending Attachment's bytes are in R2, after the Worker's put
 * succeeded. A Message may claim it from then on, and `r2_object_references`
 * marks its object required. `not_found` means the row is gone (it expired or
 * was discarded while the bytes streamed); its object key was queued then.
 */
export function markAttachmentStored(
  sql: DomainSqlStorage,
  input: MarkAttachmentStoredInput,
): MarkAttachmentStoredResult {
  const row = sql
    .exec<{ id: string }>(
      "SELECT id FROM attachments WHERE id = ? AND uploader_id = ? AND status = 'pending'",
      input.attachmentId,
      input.actingUserId,
    )
    .toArray()[0];
  if (row === undefined) {
    return { status: "not_found" };
  }
  sql.exec("UPDATE attachments SET stored = 1 WHERE id = ?", input.attachmentId);
  return { status: "stored" };
}

export interface AttachmentPreviewUpload {
  id: string;
  objectKey: string;
  attachmentId: string;
  userId: string;
}

/** Whether the Member uploaded the photo, nobody sent it yet, and it has no preview. */
function awaitsPreview(sql: DomainSqlStorage, input: AttachmentPreviewUpload): boolean {
  const row = sql
    .exec<{ content_type: string }>(
      `SELECT content_type FROM attachments
        WHERE id = ? AND uploader_id = ? AND status = 'pending' AND stored = 1 AND preview_object_key IS NULL`,
      input.attachmentId,
      input.userId,
    )
    .toArray()[0];
  return row !== undefined && isInlinePreviewContentType(row.content_type);
}

export type BeginAttachmentPreviewResult = ReservePictureResult | { status: "forbidden" } | { status: "not_found" };

/** Reserves the preview of a photo before its bytes are written. */
export function beginAttachmentPreview(
  sql: DomainSqlStorage,
  input: AttachmentPreviewUpload & { byteSize: number },
  limits: PictureReservationLimits,
  nowMs: number,
): BeginAttachmentPreviewResult {
  if (!isActiveMember(sql, input.userId)) {
    return { status: "forbidden" };
  }
  if (!awaitsPreview(sql, input)) {
    return { status: "not_found" };
  }
  const { id: pictureId, objectKey, userId, byteSize } = input;
  return reservePicture(
    sql,
    { pictureId, objectKey, userId, byteSize, maxBytes: ATTACHMENT_PREVIEW_MAX_BYTES },
    { ...limits, maxPendingCount: MAX_ATTACHMENTS_PER_MESSAGE },
    nowMs,
  );
}

export type AddAttachmentPreviewInput = AttachmentPreviewUpload &
  PictureSize & { contentType: string; byteSize: number };

export type AddAttachmentPreviewResult = { status: "added"; attachment: Attachment } | { status: "not_found" };

/** Gives a photo its stored preview, or queues the object when the photo was sent, removed, or given one meanwhile. */
export function addAttachmentPreview(
  sql: DomainSqlStorage,
  input: AddAttachmentPreviewInput,
  nowMs: number,
): AddAttachmentPreviewResult {
  const { id: pictureId, objectKey, userId, byteSize } = input;
  // An expired reservation queued the object already.
  if (!takePictureReservation(sql, { pictureId, objectKey, userId })) {
    return { status: "not_found" };
  }
  if (!isActiveMember(sql, userId) || !awaitsPreview(sql, input)) {
    queuePictureCleanup(sql, { pictureId, objectKey, byteSize }, "abandoned", new Date(nowMs).toISOString());
    return { status: "not_found" };
  }
  sql.exec(
    `UPDATE attachments
        SET preview_object_key = ?, preview_content_type = ?, preview_byte_size = ?, preview_width = ?, preview_height = ?
      WHERE id = ?`,
    objectKey,
    input.contentType,
    byteSize,
    input.width,
    input.height,
    input.attachmentId,
  );
  const row = sql.exec<AttachmentRow>(`${ATTACHMENT_SELECT} WHERE id = ?`, input.attachmentId).one();
  return { status: "added", attachment: toAttachment(row) };
}

type StoredObjectsRow = Pick<AttachmentRow, "id" | "object_key" | "byte_size" | "preview_object_key" | "preview_byte_size">;

const STORED_OBJECTS = "id, object_key, byte_size, preview_object_key, preview_byte_size";

/** Queues the file and its preview for the grace-delayed delete, in the transaction that removes the row. */
function queueAttachmentCleanup(
  sql: DomainSqlStorage,
  row: StoredObjectsRow,
  reason: "abandoned" | "message_deleted" | "expired",
  queuedAtIso: string,
): void {
  const queue = (objectKey: string, byteSize: number): void => {
    sql.exec(
      `INSERT OR IGNORE INTO attachment_cleanup (object_key, attachment_id, reason, queued_at, byte_size)
       VALUES (?, ?, ?, ?, ?)`,
      objectKey,
      row.id,
      reason,
      queuedAtIso,
      byteSize,
    );
  };
  queue(row.object_key, row.byte_size);
  if (row.preview_object_key !== null && row.preview_byte_size !== null) {
    queue(row.preview_object_key, row.preview_byte_size);
  }
}

export interface DiscardPendingAttachmentInput {
  attachmentId: string;
  actingUserId: string;
}

export type DiscardPendingAttachmentResult =
  | { status: "discarded" }
  | { status: "not_found" };

/**
 * Removes an unclaimed pending Attachment owned by the uploader when an upload
 * fails after metadata creation or is abandoned. Its R2 object key is queued for
 * deletion in the same transaction so cleanup retries through the alarm.
 */
export function discardPendingAttachment(
  sql: DomainSqlStorage,
  input: DiscardPendingAttachmentInput,
  nowMs: number,
): DiscardPendingAttachmentResult {
  const row = sql
    .exec<StoredObjectsRow>(
      `SELECT ${STORED_OBJECTS}
         FROM attachments
        WHERE id = ? AND uploader_id = ? AND status = 'pending'`,
      input.attachmentId,
      input.actingUserId,
    )
    .toArray()[0];
  if (row === undefined) {
    return { status: "not_found" };
  }
  queueAttachmentCleanup(sql, row, "abandoned", new Date(nowMs).toISOString());
  sql.exec("DELETE FROM attachments WHERE id = ?", input.attachmentId);
  return { status: "discarded" };
}

/** Why a pending Attachment cannot be claimed by a Message send. */
export type AttachmentClaimError = "too_many" | "unavailable" | "already_claimed" | "expired" | "not_stored";

export type PendingAttachmentClaimCheck =
  | { ok: true }
  | { ok: false; reason: AttachmentClaimError };

export interface PendingAttachmentClaimInput {
  uploaderId: string;
  attachmentIds: readonly string[];
  nowMs: number;
}

/**
 * Validates every referenced pending Attachment without writing. Unknown IDs
 * and other uploaders' IDs are indistinguishable (`unavailable`); the uploader's
 * own already-attached rows are `already_claimed`; the uploader's own past-TTL
 * pending rows are `expired`; rows whose upload has not answered 201 yet are
 * `not_stored`. Returns the first failure; callers return before
 * any Message or sequence write so failed claims are atomic.
 */
export function checkPendingAttachmentsForClaim(
  sql: DomainSqlStorage,
  input: PendingAttachmentClaimInput,
): PendingAttachmentClaimCheck {
  const ids = input.attachmentIds;
  if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return { ok: false, reason: "too_many" };
  }
  if (new Set(ids).size !== ids.length) {
    return { ok: false, reason: "unavailable" };
  }
  for (const id of ids) {
    const row = sql
      .exec<{ uploader_id: string; status: string; expires_at: string; stored: number }>(
        "SELECT uploader_id, status, expires_at, stored FROM attachments WHERE id = ?",
        id,
      )
      .toArray()[0];
    if (row === undefined || row.uploader_id !== input.uploaderId) {
      return { ok: false, reason: "unavailable" };
    }
    if (row.status !== "pending") {
      return { ok: false, reason: "already_claimed" };
    }
    if (isAttachmentExpired(row.expires_at, input.nowMs)) {
      return { ok: false, reason: "expired" };
    }
    if (Number(row.stored) !== 1) {
      return { ok: false, reason: "not_stored" };
    }
  }
  return { ok: true };
}

export interface ClaimPendingAttachmentsInput {
  uploaderId: string;
  conversationId: string;
  messageId: string;
  attachmentIds: readonly string[];
  nowMs: number;
}

/**
 * Links already-checked pending Attachments to a newly inserted Message. Must
 * run inside the same DO transaction as the Message insert; any thrown error
 * rolls back the claim and the Message together. As a backstop, the storage
 * triggers enforce live-Message targets, immutability, the 10-per-Message cap,
 * and that only a row whose bytes are stored is attached.
 */
export function claimPendingAttachments(
  sql: DomainSqlStorage,
  input: ClaimPendingAttachmentsInput,
): void {
  const attachedAt = new Date(input.nowMs).toISOString();
  for (let position = 0; position < input.attachmentIds.length; position += 1) {
    const attachmentId = input.attachmentIds[position];
    if (attachmentId === undefined) {
      throw new Error("Attachment claim position is out of range.");
    }
    sql.exec(
      `UPDATE attachments
          SET status = 'attached',
              conversation_id = ?,
              message_id = ?,
              position = ?,
              attached_at = ?
        WHERE id = ? AND uploader_id = ? AND status = 'pending'`,
      input.conversationId,
      input.messageId,
      position,
      attachedAt,
      attachmentId,
      input.uploaderId,
    );
    // Verify the claim inside the same transaction; any mismatch aborts the
    // transaction so a Message never commits without its Attachments.
    const claimed = sql
      .exec<{ status: string; message_id: string | null; position: number | null }>(
        "SELECT status, message_id, position FROM attachments WHERE id = ?",
        attachmentId,
      )
      .toArray()[0];
    if (
      claimed === undefined ||
      claimed.status !== "attached" ||
      claimed.message_id !== input.messageId ||
      Number(claimed.position) !== position
    ) {
      throw new Error("Attachment claim did not update exactly one pending row.");
    }
  }
}

export interface ResolveAttachmentDownloadInput {
  actingUserId: string;
  attachmentId: string;
  /** The small picture instead of the file; `not_found` when there is none. */
  preview?: boolean;
}

export type ResolveAttachmentDownloadResult =
  | {
      status: "ok";
      objectKey: string;
      filename: string;
      contentType: string;
      byteSize: number;
    }
  | { status: "not_found" };

/**
 * Authorizes one Attachment download against current state. Only an attached
 * Attachment on a live Message whose Conversation the acting Member can
 * currently access is downloadable. Pending, expired, deleted, unknown, and
 * inaccessible Attachments all return `not_found` so nothing about their
 * existence leaks, and Admins receive no override.
 */
export function resolveAttachmentDownload(
  sql: DomainSqlStorage,
  input: ResolveAttachmentDownloadInput,
): ResolveAttachmentDownloadResult {
  const row = sql
    .exec<{
      object_key: string;
      filename: string;
      content_type: string;
      byte_size: number;
      preview_object_key: string | null;
      preview_content_type: string | null;
      preview_byte_size: number | null;
      status: string;
      conversation_id: string | null;
      message_id: string | null;
      deleted_at: string | null;
    }>(
      `SELECT
         a.object_key,
         a.filename,
         a.content_type,
         a.byte_size,
         a.preview_object_key,
         a.preview_content_type,
         a.preview_byte_size,
         a.status,
         a.conversation_id,
         a.message_id,
         m.deleted_at
       FROM attachments a
       LEFT JOIN messages m ON m.id = a.message_id
      WHERE a.id = ?`,
      input.attachmentId,
    )
    .toArray()[0];
  if (
    row === undefined ||
    row.status !== "attached" ||
    row.message_id === null ||
    row.conversation_id === null ||
    row.deleted_at !== null
  ) {
    return { status: "not_found" };
  }
  const access = checkConversationAccess(sql, row.conversation_id, input.actingUserId);
  if (access.status !== "allowed") {
    return { status: "not_found" };
  }
  if (input.preview === true) {
    return row.preview_object_key === null || row.preview_content_type === null
      ? { status: "not_found" }
      : {
          status: "ok",
          objectKey: row.preview_object_key,
          filename: row.filename,
          contentType: row.preview_content_type,
          byteSize: Number(row.preview_byte_size),
        };
  }
  return {
    status: "ok",
    objectKey: row.object_key,
    filename: row.filename,
    contentType: row.content_type,
    byteSize: Number(row.byte_size),
  };
}

/**
 * Deletes Attachment metadata for a Message being Tombstoned and queues its R2
 * objects, with their sizes, in the same transaction. Runs from the Message
 * relation cleanup hook inside `deleteMessage`; the maintenance sweep deletes
 * each object once it has waited out the R2 delete grace.
 */
export function removeMessageAttachments(
  sql: DomainSqlStorage,
  context: { messageId: string; at: string },
): void {
  const rows = sql
    .exec<StoredObjectsRow>(
      `SELECT ${STORED_OBJECTS} FROM attachments WHERE message_id = ?`,
      context.messageId,
    )
    .toArray();
  for (const row of rows) {
    queueAttachmentCleanup(sql, row, "message_deleted", context.at);
  }
  sql.exec("DELETE FROM attachments WHERE message_id = ?", context.messageId);
}

/**
 * Removes expired pending Attachment metadata and queues their R2 object keys in
 * one transaction. Returns the number of expired rows removed. Attached rows
 * never expire and are untouched by maintenance sweeps.
 */
export function expirePendingAttachments(sql: DomainSqlStorage, nowMs: number): number {
  const nowIso = new Date(nowMs).toISOString();
  const expired = sql
    .exec<StoredObjectsRow>(
      `SELECT ${STORED_OBJECTS}
         FROM attachments
        WHERE status = 'pending' AND expires_at <= ?`,
      nowIso,
    )
    .toArray();
  for (const row of expired) {
    queueAttachmentCleanup(sql, row, "expired", nowIso);
    sql.exec("DELETE FROM attachments WHERE id = ?", row.id);
  }
  return expired.length;
}

export type AttachmentCleanupRow = CleanupQueueRowMap["attachment_cleanup"];

/** Lists up to `limit` queued Attachment object keys oldest-first for R2 deletion. */
export function listAttachmentCleanupRows(
  sql: DomainSqlStorage,
  limit: number = CLEANUP_QUEUE_BATCH_LIMIT,
): AttachmentCleanupRow[] {
  return listCleanupQueueRows(sql, "attachment_cleanup", limit);
}

/** Removes queue rows for Attachment object keys whose R2 deletion succeeded. */
export function removeAttachmentCleanupRows(
  sql: DomainSqlStorage,
  objectKeys: readonly string[],
): void {
  removeCleanupQueueRows(sql, "attachment_cleanup", objectKeys);
}

/** Whether any pending Attachment still waits for its expiry sweep. */
export function hasPendingAttachments(sql: DomainSqlStorage): boolean {
  return (
    sql
      .exec<{ present: number }>("SELECT 1 AS present FROM attachments WHERE status = 'pending' LIMIT 1")
      .toArray().length > 0
  );
}
