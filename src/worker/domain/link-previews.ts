/**
 * Link previews of Messages. A Message has at most one, of its first link
 * (`previewedLink`). Its row goes when the Message is deleted or an edit changes
 * that link. A preview that the author removed keeps its row, without content,
 * so that another edit doesn't bring it back.
 *
 * The picture is in local R2, handled like an Avatar's (`pictures.ts`).
 *
 * The caller runs each of these inside one transaction.
 */
import type { LinkPreview } from "../../shared/api";
import { previewedLink } from "../../shared/link-preview";
import { isActiveMember } from "./auth";
import { checkConversationAccess, checkConversationChangeAccess } from "./conversation-access";
import { queuePictureCleanup, takePictureReservation } from "./pictures";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

type LinkPreviewRow = {
  id: string;
  message_id: string;
  url: string;
  title: string | null;
  description: string | null;
  object_key: string | null;
  width: number | null;
  height: number | null;
};

const toLinkPreview = (row: LinkPreviewRow): LinkPreview => ({
  id: row.id,
  url: row.url,
  title: row.title,
  description: row.description,
  picture:
    row.object_key === null ? null : { width: Number(row.width), height: Number(row.height) },
});

export function readLinkPreviewsByMessage(
  sql: DomainSqlStorage,
  messageIds: readonly string[],
): Map<string, LinkPreview> {
  const rows = queryInBatches<LinkPreviewRow, string>(sql, messageIds, (placeholders, batch) => ({
    query: `SELECT id, message_id, url, title, description, object_key, width, height
              FROM link_previews
             WHERE message_id IN (${placeholders}) AND removed = 0`,
    params: batch,
  }));
  return new Map(rows.map((row) => [row.message_id, toLinkPreview(row)]));
}

type PreviewTarget = {
  conversation_id: string;
  author_id: string;
  body: string;
  has_row: number;
};

/** The live Message, or undefined. `has_row` also counts a preview that was removed. */
const readTarget = (sql: DomainSqlStorage, messageId: string): PreviewTarget | undefined =>
  sql
    .exec<PreviewTarget>(
      `SELECT m.conversation_id, m.author_id, m.body,
              EXISTS (SELECT 1 FROM link_previews p WHERE p.message_id = m.id) AS has_row
         FROM messages m
        WHERE m.id = ? AND m.deleted_at IS NULL`,
      messageId,
    )
    .toArray()[0];

export interface WantsLinkPreviewInput {
  messageId: string;
  url: string;
}

/** Whether the Message still leads with this link, and has had no preview of it. */
export function wantsLinkPreview(
  sql: DomainSqlStorage,
  { messageId, url }: WantsLinkPreviewInput,
): boolean {
  const target = readTarget(sql, messageId);
  return target !== undefined && Number(target.has_row) === 0 && previewedLink(target.body) === url;
}

/** Orders snapshots of a Message, as `reactions_version` does for Reactions. */
function countChange(sql: DomainSqlStorage, messageId: string): void {
  sql.exec(
    "UPDATE messages SET link_preview_version = link_preview_version + 1 WHERE id = ?",
    messageId,
  );
}

export interface AddLinkPreviewInput extends WantsLinkPreviewInput {
  id: string;
  /** The author, who the picture was reserved for. */
  userId: string;
  title: string | null;
  description: string | null;
  picture: {
    objectKey: string;
    byteSize: number;
    contentType: string;
    width: number;
    height: number;
  } | null;
}

export type AddLinkPreviewResult =
  | { status: "added"; conversationId: string }
  | { status: "not_wanted" };

/** Everything is checked again, because fetching took a while. A picture not used goes to the clean-up queue. */
export function addLinkPreview(
  sql: DomainSqlStorage,
  input: AddLinkPreviewInput,
  nowMs: number,
): AddLinkPreviewResult {
  const { id, messageId, url, title, description, picture, userId } = input;
  const now = new Date(nowMs).toISOString();
  const reserved =
    picture !== null &&
    takePictureReservation(sql, { pictureId: id, objectKey: picture.objectKey, userId });
  // One whose reservation expired is already queued for deletion.
  const usable = reserved ? picture : null;
  if (!wantsLinkPreview(sql, input) || (title === null && usable === null)) {
    if (usable !== null) {
      queuePictureCleanup(sql, { ...usable, pictureId: id }, "abandoned", now);
    }
    return { status: "not_wanted" };
  }
  sql.exec(
    `INSERT INTO link_previews (
       id, message_id, url, title, description,
       object_key, content_type, byte_size, width, height, removed, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    id,
    messageId,
    url,
    title,
    description,
    usable?.objectKey ?? null,
    usable?.contentType ?? null,
    usable?.byteSize ?? null,
    usable?.width ?? null,
    usable?.height ?? null,
    now,
  );
  countChange(sql, messageId);
  return { status: "added", conversationId: readTarget(sql, messageId)!.conversation_id };
}

function queuePictureOf(sql: DomainSqlStorage, messageId: string, at: string): void {
  const picture = sql
    .exec<{ id: string; object_key: string; byte_size: number }>(
      "SELECT id, object_key, byte_size FROM link_previews WHERE message_id = ? AND object_key IS NOT NULL",
      messageId,
    )
    .toArray()[0];
  if (picture !== undefined) {
    queuePictureCleanup(
      sql,
      { pictureId: picture.id, objectKey: picture.object_key, byteSize: Number(picture.byte_size) },
      "removed",
      at,
    );
  }
}

/** For a Message that is deleted (`body` null) or edited: drops a preview that no longer belongs. */
export function dropStaleLinkPreview(
  sql: DomainSqlStorage,
  { messageId, body, at }: { messageId: string; body: string | null; at: string },
): void {
  const row = sql
    .exec<{ url: string }>("SELECT url FROM link_previews WHERE message_id = ?", messageId)
    .toArray()[0];
  if (row === undefined || (body !== null && previewedLink(body) === row.url)) {
    return;
  }
  queuePictureOf(sql, messageId, at);
  sql.exec("DELETE FROM link_previews WHERE message_id = ?", messageId);
  countChange(sql, messageId);
}

export type RemoveLinkPreviewResult =
  | { status: "removed"; conversationId: string }
  | { status: "forbidden" | "message_not_found" | "not_author" | "archived" };

/** Only the author removes a preview. Repeating it changes nothing. */
export function removeLinkPreview(
  sql: DomainSqlStorage,
  { actingUserId, messageId }: { actingUserId: string; messageId: string },
  nowMs: number,
): RemoveLinkPreviewResult {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const target = readTarget(sql, messageId);
  if (target === undefined) {
    return { status: "message_not_found" };
  }
  const access = checkConversationChangeAccess(sql, target.conversation_id, actingUserId);
  if (access.status === "archived") {
    return { status: "archived" };
  }
  if (access.status !== "allowed") {
    return { status: "message_not_found" };
  }
  if (target.author_id !== actingUserId) {
    return { status: "not_author" };
  }
  const shown = readLinkPreviewsByMessage(sql, [messageId]).has(messageId);
  if (shown) {
    queuePictureOf(sql, messageId, new Date(nowMs).toISOString());
    sql.exec(
      `UPDATE link_previews
          SET removed = 1, title = NULL, description = NULL,
              object_key = NULL, content_type = NULL, byte_size = NULL, width = NULL, height = NULL
        WHERE message_id = ?`,
      messageId,
    );
    countChange(sql, messageId);
  }
  return { status: "removed", conversationId: target.conversation_id };
}

export type ResolveLinkPreviewPictureResult =
  | { status: "ok"; objectKey: string; contentType: string }
  | { status: "not_found" };

/** Whoever can open the Conversation can load the picture. Everything else answers alike. */
export function resolveLinkPreviewPicture(
  sql: DomainSqlStorage,
  { actingUserId, id }: { actingUserId: string; id: string },
): ResolveLinkPreviewPictureResult {
  const row = sql
    .exec<{ object_key: string; content_type: string; conversation_id: string }>(
      `SELECT p.object_key, p.content_type, m.conversation_id
         FROM link_previews p
         JOIN messages m ON m.id = p.message_id AND m.deleted_at IS NULL
        WHERE p.id = ? AND p.object_key IS NOT NULL`,
      id,
    )
    .toArray()[0];
  return row !== undefined &&
    checkConversationAccess(sql, row.conversation_id, actingUserId).status === "allowed"
    ? { status: "ok", objectKey: row.object_key, contentType: row.content_type }
    : { status: "not_found" };
}
