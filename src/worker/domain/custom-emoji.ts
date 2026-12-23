/**
 * Custom emoji of the Workspace. Any Member adds one, and whoever added it or an
 * Admin removes it. The picture is in local R2, handled like an Avatar's: the
 * upload is reserved before the bytes are written (`pictures.ts`), and a removed
 * one is deleted through the same clean-up queue.
 *
 * The caller counts the rate limit and runs each of these inside one transaction.
 */
import type { CustomEmoji } from "../../shared/api";
import {
  CUSTOM_EMOJI_MAX_BYTES,
  CUSTOM_EMOJI_MAX_COUNT,
  type CustomEmojiContentType,
} from "../../shared/custom-emoji";
import { isActiveAdmin, isActiveMember } from "./auth";
import {
  queuePictureCleanup,
  reservePicture,
  takePictureReservation,
  type PictureReservationLimits,
  type ReservePictureResult,
} from "./pictures";
import type { DomainSqlStorage } from "./sql-storage";

type CustomEmojiRow = { id: string; name: string; added_by: string; display_name: string };

const SELECT = `SELECT e.id, e.name, e.added_by, u.display_name
                  FROM custom_emoji e JOIN users u ON u.id = e.added_by`;

const toCustomEmoji = (row: CustomEmojiRow): CustomEmoji => ({
  id: row.id,
  name: row.name,
  addedBy: { id: row.added_by, displayName: row.display_name },
});

export type ListCustomEmojiResult =
  | { status: "ok"; customEmoji: CustomEmoji[] }
  | { status: "forbidden" };

/** All of them, by name. */
export function listCustomEmoji(sql: DomainSqlStorage, actingUserId: string): ListCustomEmojiResult {
  return isActiveMember(sql, actingUserId)
    ? {
        status: "ok",
        customEmoji: sql.exec<CustomEmojiRow>(`${SELECT} ORDER BY e.name`).toArray().map(toCustomEmoji),
      }
    : { status: "forbidden" };
}

export const customEmojiExists = (sql: DomainSqlStorage, name: string): boolean =>
  sql.exec("SELECT 1 FROM custom_emoji WHERE name = ?", name).toArray().length > 0;

/** Why no emoji with this name can be added now, or null when one can. */
function refusal(sql: DomainSqlStorage, name: string): "name_taken" | "too_many" | null {
  if (customEmojiExists(sql, name)) {
    return "name_taken";
  }
  const { count } = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM custom_emoji").one();
  return count >= CUSTOM_EMOJI_MAX_COUNT ? "too_many" : null;
}

export type BeginCustomEmojiUploadResult =
  | ReservePictureResult
  | { status: "forbidden" }
  | { status: "name_taken" }
  | { status: "too_many" };

/** Refuses what can already be refused, and reserves the rest, before the body is read. */
export function beginCustomEmojiUpload(
  sql: DomainSqlStorage,
  input: { userId: string; id: string; objectKey: string; name: string; byteSize: number },
  limits: PictureReservationLimits,
  nowMs: number,
): BeginCustomEmojiUploadResult {
  if (!isActiveMember(sql, input.userId)) {
    return { status: "forbidden" };
  }
  const refused = refusal(sql, input.name);
  if (refused !== null) {
    return { status: refused };
  }
  return reservePicture(
    sql,
    {
      userId: input.userId,
      pictureId: input.id,
      objectKey: input.objectKey,
      byteSize: input.byteSize,
      maxBytes: CUSTOM_EMOJI_MAX_BYTES,
    },
    limits,
    nowMs,
  );
}

export interface AddCustomEmojiInput {
  userId: string;
  id: string;
  objectKey: string;
  name: string;
  contentType: CustomEmojiContentType;
  byteSize: number;
}

export type AddCustomEmojiResult =
  | { status: "ok"; customEmoji: CustomEmoji }
  | { status: "forbidden" | "expired" | "name_taken" | "too_many" };

/**
 * Turns a reserved upload whose bytes are written into an emoji. Everything is
 * checked again, because others may have been faster; what is refused goes to
 * the clean-up queue.
 */
export function addCustomEmoji(
  sql: DomainSqlStorage,
  input: AddCustomEmojiInput,
  nowMs: number,
): AddCustomEmojiResult {
  const picture = { pictureId: input.id, objectKey: input.objectKey, byteSize: input.byteSize };
  const reserved = takePictureReservation(sql, { ...picture, userId: input.userId });
  const refused = !isActiveMember(sql, input.userId)
    ? "forbidden"
    : !reserved
      ? "expired"
      : refusal(sql, input.name);
  const now = new Date(nowMs).toISOString();
  if (refused !== null) {
    queuePictureCleanup(sql, picture, "abandoned", now);
    return { status: refused };
  }
  sql.exec(
    `INSERT INTO custom_emoji (id, name, object_key, content_type, byte_size, added_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.id,
    input.name,
    input.objectKey,
    input.contentType,
    input.byteSize,
    input.userId,
    now,
  );
  return {
    status: "ok",
    customEmoji: toCustomEmoji(sql.exec<CustomEmojiRow>(`${SELECT} WHERE e.id = ?`, input.id).one()),
  };
}

export type RemoveCustomEmojiResult = {
  status: "ok" | "forbidden" | "not_found" | "not_allowed";
};

/** Messages and Reactions keep the name. */
export function removeCustomEmoji(
  sql: DomainSqlStorage,
  { userId, id }: { userId: string; id: string },
  nowMs: number,
): RemoveCustomEmojiResult {
  if (!isActiveMember(sql, userId)) {
    return { status: "forbidden" };
  }
  const row = sql
    .exec<{ added_by: string; object_key: string; byte_size: number }>(
      "SELECT added_by, object_key, byte_size FROM custom_emoji WHERE id = ?",
      id,
    )
    .toArray()[0];
  if (row === undefined) {
    return { status: "not_found" };
  }
  if (row.added_by !== userId && !isActiveAdmin(sql, userId)) {
    return { status: "not_allowed" };
  }
  sql.exec("DELETE FROM custom_emoji WHERE id = ?", id);
  queuePictureCleanup(
    sql,
    { pictureId: id, objectKey: row.object_key, byteSize: row.byte_size },
    "removed",
    new Date(nowMs).toISOString(),
  );
  return { status: "ok" };
}

export type ResolveCustomEmojiPictureResult =
  | { status: "ok"; objectKey: string; contentType: string }
  | { status: "forbidden" | "not_found" };

export function resolveCustomEmojiPicture(
  sql: DomainSqlStorage,
  { actingUserId, id }: { actingUserId: string; id: string },
): ResolveCustomEmojiPictureResult {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const row = sql
    .exec<{ object_key: string; content_type: string }>(
      "SELECT object_key, content_type FROM custom_emoji WHERE id = ?",
      id,
    )
    .toArray()[0];
  return row === undefined
    ? { status: "not_found" }
    : { status: "ok", objectKey: row.object_key, contentType: row.content_type };
}
