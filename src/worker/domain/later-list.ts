/**
 * The Later list: a Member's private list of Messages to come back to.
 *
 * - Only the Member's own rows are ever read or written, and only the Member is
 *   told. Not the author, not an Admin.
 * - Access is checked again on every read, inside the query and before its
 *   limit. An entry whose Message the Member can't open now is left out, and
 *   shows again when they can. Nothing says that it was left out.
 * - A Message that is unknown, deleted, or out of reach gives one answer
 *   (`message_not_found`) to saving and to removing.
 * - Deleting a Message takes it off every list (`removeMessageRelations`).
 *
 * The caller counts the rate limit and runs these inside one transaction.
 */
import { MAX_LATER_ENTRIES, type LaterEntry } from "../../shared/api";
import { isBot } from "../../shared/bots";
import { formatLaterCursor, type LaterCursor } from "../../shared/later-list";
import { isActiveMember } from "./auth";
import { channelSummaryColumns } from "./channel-summary";
import { checkConversationAccess } from "./conversation-access";
import { readDirectMessageSummaries } from "./dm-summary";
import {
  buildConversationContext,
  buildThreadContext,
  readMessageRows,
  readThreadRootRows,
  type ConversationContextRow,
} from "./message-context";
import { toMessages } from "./messages";
import type { DomainSqlStorage } from "./sql-storage";

/** Bots have no list. */
function hasLaterList(sql: DomainSqlStorage, userId: string): boolean {
  return !isBot(userId) && isActiveMember(sql, userId);
}

/** The Member's entries (`le`) that they can open now. Takes their User ID. */
const OPEN_ENTRIES = `later_entries le
    JOIN messages m ON m.id = le.message_id AND m.deleted_at IS NULL
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN channels ch ON ch.conversation_id = c.id
   WHERE le.user_id = ?
     AND (
       (ch.conversation_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM channel_members cm
          WHERE cm.conversation_id = c.id AND cm.user_id = le.user_id
       ))
       OR EXISTS (
         SELECT 1 FROM dm_participants p
          WHERE p.conversation_id = c.id AND p.user_id = le.user_id
       )
     )`;

export interface ListLaterInput {
  actingUserId: string;
  before: LaterCursor | null;
  limit: number;
}

export type ListLaterResult =
  | { status: "ok"; entries: LaterEntry[]; nextCursor: string | null }
  | { status: "forbidden" };

type LaterRow = {
  message_id: string;
  saved_at: string;
  root_message_id: string | null;
} & ConversationContextRow;

/** One page of the Member's list, newest entry first. */
export function listLater(sql: DomainSqlStorage, input: ListLaterInput): ListLaterResult {
  const { actingUserId, before, limit } = input;
  if (!hasLaterList(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const found = sql
    .exec<LaterRow>(
      `SELECT le.message_id, le.saved_at, m.conversation_id, m.root_message_id,
          c.kind AS conversation_kind, ${channelSummaryColumns("ch")}
         FROM ${OPEN_ENTRIES}
          ${before === null ? "" : "AND (le.saved_at, le.message_id) < (?, ?)"}
        ORDER BY le.saved_at DESC, le.message_id DESC
        LIMIT ?`,
      actingUserId,
      ...(before === null ? [] : [before.savedAt, before.messageId]),
      limit + 1,
    )
    .toArray();
  const rows = found.slice(0, limit);
  const last = rows.at(-1);
  const nextCursor =
    found.length > limit && last !== undefined
      ? formatLaterCursor({ savedAt: last.saved_at, messageId: last.message_id })
      : null;

  const messageRows = readMessageRows(
    sql,
    rows.map((row) => row.message_id),
  );
  const messages = toMessages(
    sql,
    rows.map((row) => messageRows.get(row.message_id)!),
    actingUserId,
  );
  const roots = readThreadRootRows(
    sql,
    rows.flatMap((row) => (row.root_message_id === null ? [] : [row.root_message_id])),
  );
  const dms = readDirectMessageSummaries(
    sql,
    rows.flatMap((row) => (row.conversation_kind === "dm" ? [row.conversation_id] : [])),
    actingUserId,
  );
  const entries = rows.flatMap((row, index): LaterEntry[] => {
    const conversation = buildConversationContext(row, dms);
    const thread =
      row.root_message_id === null ? null : buildThreadContext(row.root_message_id, roots);
    return conversation === null
      ? []
      : [{ savedAt: row.saved_at, conversation, thread, message: messages[index]! }];
  });
  return { status: "ok", entries, nextCursor };
}

export type ListLaterIdsResult =
  | { status: "ok"; messageIds: string[] }
  | { status: "forbidden" };

/** The IDs of all the Messages that `listLater` would give. */
export function listLaterIds(sql: DomainSqlStorage, actingUserId: string): ListLaterIdsResult {
  if (!hasLaterList(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const messageIds = sql
    .exec<{ message_id: string }>(`SELECT le.message_id FROM ${OPEN_ENTRIES}`, actingUserId)
    .toArray()
    .map((row) => row.message_id);
  return { status: "ok", messageIds };
}

function canOpenMessage(sql: DomainSqlStorage, messageId: string, userId: string): boolean {
  const row = sql
    .exec<{ conversation_id: string }>(
      "SELECT conversation_id FROM messages WHERE id = ? AND deleted_at IS NULL",
      messageId,
    )
    .toArray()[0];
  return (
    row !== undefined && checkConversationAccess(sql, row.conversation_id, userId).status === "allowed"
  );
}

function readSavedAt(sql: DomainSqlStorage, userId: string, messageId: string): string | null {
  const row = sql
    .exec<{ saved_at: string }>(
      "SELECT saved_at FROM later_entries WHERE user_id = ? AND message_id = ?",
      userId,
      messageId,
    )
    .toArray()[0];
  return row?.saved_at ?? null;
}

export interface SaveForLaterInput {
  actingUserId: string;
  messageId: string;
  /** The entry's old place, to undo a removal. Null for now. */
  savedAt: string | null;
}

export type SaveForLaterResult =
  | { status: "ok"; savedAt: string; changed: boolean }
  | { status: "forbidden" }
  | { status: "message_not_found" }
  | { status: "later_list_full" };

/** Puts a Message on the Member's list. One that is there stays as it is. */
export function saveForLater(
  sql: DomainSqlStorage,
  { actingUserId, messageId, savedAt }: SaveForLaterInput,
  nowMs: number,
): SaveForLaterResult {
  if (!hasLaterList(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  if (!canOpenMessage(sql, messageId, actingUserId)) {
    return { status: "message_not_found" };
  }
  const existing = readSavedAt(sql, actingUserId, messageId);
  if (existing !== null) {
    return { status: "ok", savedAt: existing, changed: false };
  }
  const { count } = sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM later_entries WHERE user_id = ?",
      actingUserId,
    )
    .one();
  if (Number(count) >= MAX_LATER_ENTRIES) {
    return { status: "later_list_full" };
  }
  const now = new Date(nowMs).toISOString();
  // A time ahead of now would hold the top of the list.
  const at = savedAt === null || savedAt > now ? now : savedAt;
  sql.exec(
    "INSERT INTO later_entries (user_id, message_id, saved_at) VALUES (?, ?, ?)",
    actingUserId,
    messageId,
    at,
  );
  return { status: "ok", savedAt: at, changed: true };
}

export interface RemoveFromLaterInput {
  actingUserId: string;
  messageId: string;
}

export type RemoveFromLaterResult =
  | { status: "ok"; changed: boolean }
  | { status: "forbidden" }
  | { status: "message_not_found" };

/** Takes a Message off the Member's list, if it is there. */
export function removeFromLater(
  sql: DomainSqlStorage,
  { actingUserId, messageId }: RemoveFromLaterInput,
): RemoveFromLaterResult {
  if (!hasLaterList(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  if (!canOpenMessage(sql, messageId, actingUserId)) {
    return { status: "message_not_found" };
  }
  const changed = readSavedAt(sql, actingUserId, messageId) !== null;
  if (changed) {
    sql.exec(
      "DELETE FROM later_entries WHERE user_id = ? AND message_id = ?",
      actingUserId,
      messageId,
    );
  }
  return { status: "ok", changed };
}
