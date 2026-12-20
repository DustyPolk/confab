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
 * unreadable, or their search key block was full (Migration 18).
 */
export function countUnsearchableMessages(sql: DomainSqlStorage): number {
  const { n } = sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM search_unindexed_messages")
    .one();
  return Number(n);
}

/** Whether Migration 18's rebuild of the search index is unfinished. */
export function isSearchIndexRebuilding(sql: DomainSqlStorage): boolean {
  return sql.exec("SELECT 1 AS rebuilding FROM search_index_rebuild").toArray().length > 0;
}

/**
 * How much one rebuild unit may do. A unit stops after the step in which it
 * reaches any limit, and always walks at least one Message, so no Message can
 * stall the rebuild. `maxMs` bounds the unit wherever `now` advances during
 * synchronous work, as it does in self-hosted workerd; `maxBytes` and
 * `maxMessages` bound it everywhere.
 */
export interface SearchIndexRebuildBudget {
  readonly maxMessages: number;
  readonly maxBytes: number;
  readonly maxMs: number;
  readonly now: () => number;
}

export interface SearchIndexRebuildProgress {
  readonly finished: boolean;
  /** Messages the rebuild has walked, indexed or skipped, including this unit's. */
  readonly done: number;
  /** Messages there were when Migration 18 ran; sends since then can push `done` past it. */
  readonly total: number;
  /** Messages this unit walked. */
  readonly walked: number;
  /** Body and attached file name bytes of the Messages this unit walked. */
  readonly bytes: number;
}

/**
 * One step reads at most this many Messages, and stops adding Messages once
 * it holds this many bytes of bodies and attached file names, so a unit checks
 * its budget at least every 64 KiB of text. A step always takes its first
 * Message.
 */
const REBUILD_STEP = { messages: 256, bytes: 64 * 1024 } as const;

const REBUILD_INSERT = `INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names)
  SELECT m.id, m.conversation_id, m.body, COALESCE((
           SELECT GROUP_CONCAT(a.filename, ' ' ORDER BY a.position ASC)
             FROM attachments a
            WHERE a.message_id = m.id AND a.status = 'attached'
         ), '')
    FROM messages m`;

interface RebuildCursor {
  readonly createdAt: string;
  readonly messageId: string;
}

function olderThan(cursor: RebuildCursor | null): { clause: string; params: string[] } {
  return cursor === null
    ? { clause: "1", params: [] }
    : { clause: "(m.created_at, m.id) < (?, ?)", params: [cursor.createdAt, cursor.messageId] };
}

/**
 * Indexes the next Messages of Migration 18's rebuild, newest first, within
 * `budget`, in the caller's transaction, and records how far it got. Messages
 * already indexed (sent or edited since the migration) and Tombstones are
 * skipped, so a unit rolled back by a crash is simply redone. Each step reads
 * the sizes of its Messages' bodies and attached file names (`octet_length`
 * reads no text, and an attachments index on message_id finds the files),
 * then indexes them with one statement; `+m.search_key` keeps SQLite walking
 * `messages_created_id_idx`.
 */
export function rebuildSearchIndexUnit(
  sql: DomainSqlStorage,
  budget: SearchIndexRebuildBudget,
): SearchIndexRebuildProgress {
  const state = sql
    .exec<{ created_at: string | null; message_id: string | null; done: number; total: number }>(
      "SELECT created_at, message_id, done, total FROM search_index_rebuild",
    )
    .toArray()[0];
  if (state === undefined) {
    return { finished: true, done: 0, total: 0, walked: 0, bytes: 0 };
  }
  const started = budget.now();
  let cursor: RebuildCursor | null =
    state.created_at === null || state.message_id === null
      ? null
      : { createdAt: state.created_at, messageId: state.message_id };
  let walked = 0;
  let bytes = 0;
  let finished = false;
  do {
    const upper = olderThan(cursor);
    const wanted = Math.max(1, Math.min(REBUILD_STEP.messages, budget.maxMessages - walked));
    const next = sql
      .exec<{ created_at: string; id: string; bytes: number }>(
        `SELECT m.created_at, m.id,
                octet_length(m.body) + COALESCE((
                  SELECT sum(octet_length(a.filename))
                    FROM attachments a
                   WHERE a.message_id = m.id AND a.status = 'attached'
                ), 0) AS bytes
           FROM messages m
          WHERE ${upper.clause}
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT ?`,
        ...upper.params,
        wanted,
      )
      .toArray();
    const stepBytes = Math.min(REBUILD_STEP.bytes, budget.maxBytes - bytes);
    let taken = 0;
    let takenBytes = 0;
    while (taken < next.length && (taken === 0 || takenBytes + Number(next[taken]!.bytes) <= stepBytes)) {
      takenBytes += Number(next[taken]!.bytes);
      taken += 1;
    }
    finished = taken === next.length && next.length < wanted;
    if (taken === 0) {
      break;
    }
    const last = next[taken - 1]!;
    sql.exec(
      `${REBUILD_INSERT}
        WHERE ${upper.clause} AND (m.created_at, m.id) >= (?, ?)
          AND +m.search_key IS NULL AND m.deleted_at IS NULL
        ORDER BY m.created_at DESC, m.id DESC`,
      ...upper.params,
      last.created_at,
      last.id,
    );
    cursor = { createdAt: last.created_at, messageId: last.id };
    walked += taken;
    bytes += takenBytes;
  } while (
    !finished &&
    walked < budget.maxMessages &&
    bytes < budget.maxBytes &&
    budget.now() - started < budget.maxMs
  );
  const done = Number(state.done) + walked;
  if (finished) {
    sql.exec("DELETE FROM search_index_rebuild");
  } else if (cursor !== null) {
    sql.exec(
      "UPDATE search_index_rebuild SET created_at = ?, message_id = ?, done = ?",
      cursor.createdAt,
      cursor.messageId,
      done,
    );
  }
  return { finished, done, total: Number(state.total), walked, bytes };
}

/**
 * Where an unfinished rebuild stands: the last Message it indexed and the
 * next one it will try, newest first, or null when no rebuild is unfinished.
 */
export function searchIndexRebuildPosition(
  sql: DomainSqlStorage,
): { readonly afterMessageId: string | null; readonly nextMessageId: string | null } | null {
  const state = sql
    .exec<{ created_at: string | null; message_id: string | null }>(
      "SELECT created_at, message_id FROM search_index_rebuild",
    )
    .toArray()[0];
  if (state === undefined) {
    return null;
  }
  const cursor =
    state.created_at === null || state.message_id === null
      ? null
      : { createdAt: state.created_at, messageId: state.message_id };
  const upper = olderThan(cursor);
  const next = sql
    .exec<{ id: string }>(
      `SELECT m.id FROM messages m WHERE ${upper.clause} ORDER BY m.created_at DESC, m.id DESC LIMIT 1`,
      ...upper.params,
    )
    .toArray()[0];
  return { afterMessageId: cursor?.messageId ?? null, nextMessageId: next?.id ?? null };
}
