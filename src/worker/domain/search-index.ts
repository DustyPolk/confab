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
