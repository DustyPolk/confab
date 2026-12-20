/**
 * Atomic SQLite FTS5 index maintenance helpers for `message_search_fts`
 * (ADR-0006). Every helper runs inside the caller's Workspace DO SQL
 * transaction alongside the Message write so the search index never drifts
 * from live Message bodies or Attachment filenames and Tombstones vanish
 * immediately.
 *
 * `message_search_fts` is a view over the FTS5 table `message_search_index`
 * (Migration 18). Its triggers find an entry by the Message's search key, so
 * deleting by `message_id` is a primary-key lookup, not an index scan.
 */
import type { DomainSqlStorage } from "./sql-storage";

function readOrderedAttachmentNames(sql: DomainSqlStorage, messageId: string): string {
  const rows = sql
    .exec<{ filename: string }>(
      `SELECT filename
         FROM attachments
        WHERE message_id = ? AND status = 'attached'
        ORDER BY position ASC`,
      messageId,
    )
    .toArray();
  return rows.map((row) => row.filename).join(" ");
}

/**
 * Indexes a newly created live Message (root, DM, or Reply) together with its
 * ordered claimed Attachment filenames. Must run after `claimPendingAttachments`
 * inside the same transaction.
 */
export function indexMessageForSearch(
  sql: DomainSqlStorage,
  input: {
    readonly messageId: string;
    readonly conversationId: string;
    readonly body: string;
    readonly hasAttachments: boolean;
  },
): void {
  const attachmentNames = input.hasAttachments
    ? readOrderedAttachmentNames(sql, input.messageId)
    : "";
  sql.exec(
    `INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names)
     VALUES (?, ?, ?, ?)`,
    input.messageId,
    input.conversationId,
    input.body,
    attachmentNames,
  );
}

/**
 * Replaces the indexed body of an edited live Message while preserving its
 * ordered Attachment filenames. Runs inside the `editMessage` transaction via
 * `reconcileMessageRelations`.
 */
export function updateMessageSearchIndex(
  sql: DomainSqlStorage,
  input: {
    readonly messageId: string;
    readonly conversationId: string;
    readonly body: string;
  },
): void {
  const attachmentNames = readOrderedAttachmentNames(sql, input.messageId);
  sql.exec("DELETE FROM message_search_fts WHERE message_id = ?", input.messageId);
  sql.exec(
    `INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names)
     VALUES (?, ?, ?, ?)`,
    input.messageId,
    input.conversationId,
    input.body,
    attachmentNames,
  );
}

/**
 * Removes a Message's FTS5 entry when it becomes a Tombstone. Runs inside the
 * `deleteMessage` transaction via `removeMessageRelations`.
 */
export function removeMessageFromSearchIndex(sql: DomainSqlStorage, messageId: string): void {
  sql.exec("DELETE FROM message_search_fts WHERE message_id = ?", messageId);
}

/**
 * Counts live Messages without a search index entry: their created_at is
 * unreadable, or their search key block was full (Migration 18). Reads only
 * the NULL keys of the search key index.
 */
export function countUnsearchableMessages(sql: DomainSqlStorage): number {
  const { n } = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM messages WHERE search_key IS NULL AND deleted_at IS NULL",
    )
    .one();
  return Number(n);
}

/** Whether Migration 18's rebuild of the search index is unfinished. */
export function isSearchIndexRebuilding(sql: DomainSqlStorage): boolean {
  return sql.exec("SELECT 1 AS rebuilding FROM search_index_rebuild").toArray().length > 0;
}

const REBUILD_INSERT = `INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names)
  SELECT m.id, m.conversation_id, m.body, COALESCE((
           SELECT GROUP_CONCAT(a.filename, ' ' ORDER BY a.position ASC)
             FROM attachments a
            WHERE a.message_id = m.id AND a.status = 'attached'
         ), '')
    FROM messages m`;

/**
 * Indexes the next `chunkSize` Messages of Migration 18's rebuild, newest
 * first, in the caller's transaction, and returns whether the rebuild is now
 * finished. Messages already indexed (sent or edited since the migration)
 * and Tombstones are skipped, so a chunk rolled back by a crash is simply
 * redone. `+m.search_key` keeps SQLite walking `messages_created_id_idx`.
 */
export function rebuildSearchIndexChunk(sql: DomainSqlStorage, chunkSize: number): boolean {
  const state = sql
    .exec<{ created_at: string | null; message_id: string | null }>(
      "SELECT created_at, message_id FROM search_index_rebuild",
    )
    .toArray()[0];
  if (state === undefined) {
    return true;
  }
  const upper =
    state.created_at === null || state.message_id === null
      ? { clause: "1", params: [] as string[] }
      : { clause: "(m.created_at, m.id) < (?, ?)", params: [state.created_at, state.message_id] };
  const last = sql
    .exec<{ created_at: string; id: string }>(
      `SELECT m.created_at, m.id FROM messages m
        WHERE ${upper.clause}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 1 OFFSET ?`,
      ...upper.params,
      chunkSize - 1,
    )
    .toArray()[0];
  const lower =
    last === undefined
      ? { clause: "1", params: [] as string[] }
      : { clause: "(m.created_at, m.id) >= (?, ?)", params: [last.created_at, last.id] };
  sql.exec(
    `${REBUILD_INSERT}
      WHERE ${upper.clause} AND ${lower.clause}
        AND +m.search_key IS NULL AND m.deleted_at IS NULL
      ORDER BY m.created_at DESC, m.id DESC`,
    ...upper.params,
    ...lower.params,
  );
  if (last === undefined) {
    sql.exec("DELETE FROM search_index_rebuild");
    return true;
  }
  sql.exec(
    "UPDATE search_index_rebuild SET created_at = ?, message_id = ?",
    last.created_at,
    last.id,
  );
  return false;
}
