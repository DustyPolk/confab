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
import {
  MAX_LATER_ENTRIES,
  type LaterEntry,
  type LaterIdsResponse,
  type Reminder,
} from "../../shared/api";
import { isBot } from "../../shared/bots";
import {
  REMINDER_MAX_AHEAD_MS,
  formatLaterCursor,
  type LaterCursor,
  type SaveForLaterValues,
} from "../../shared/later-list";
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
export function hasLaterList(sql: DomainSqlStorage, userId: string): boolean {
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

type ReminderColumns = { remind_at: string | null; is_due: number };

const toReminder = ({ remind_at: at, is_due: isDue }: ReminderColumns): Reminder | null =>
  at === null ? null : { at, due: Number(isDue) === 1 };

/** What an entry is sorted by, after whether it is due. See `LaterCursor`. */
const SORTED_AT = "CASE le.is_due WHEN 1 THEN le.remind_at ELSE le.saved_at END";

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
  sorted_at: string;
  root_message_id: string | null;
} & ReminderColumns &
  ConversationContextRow;

/** One page of the Member's list, in the order of `LaterCursor`. */
export function listLater(sql: DomainSqlStorage, input: ListLaterInput): ListLaterResult {
  const { actingUserId, before, limit } = input;
  if (!hasLaterList(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const found = sql
    .exec<LaterRow>(
      `SELECT le.message_id, le.saved_at, le.remind_at, le.is_due, ${SORTED_AT} AS sorted_at,
          m.conversation_id, m.root_message_id,
          c.kind AS conversation_kind, ${channelSummaryColumns("ch")}
         FROM ${OPEN_ENTRIES}
          ${before === null ? "" : `AND (le.is_due, ${SORTED_AT}, le.message_id) < (?, ?, ?)`}
        ORDER BY le.is_due DESC, sorted_at DESC, le.message_id DESC
        LIMIT ?`,
      actingUserId,
      ...(before === null ? [] : [before.due ? 1 : 0, before.at, before.messageId]),
      limit + 1,
    )
    .toArray();
  const rows = found.slice(0, limit);
  const last = rows.at(-1);
  const nextCursor =
    found.length > limit && last !== undefined
      ? formatLaterCursor({
          due: Number(last.is_due) === 1,
          at: last.sorted_at,
          messageId: last.message_id,
        })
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
      : [
          {
            savedAt: row.saved_at,
            reminder: toReminder(row),
            conversation,
            thread,
            message: messages[index]!,
          },
        ];
  });
  return { status: "ok", entries, nextCursor };
}

export type ListLaterIdsResult =
  | ({ status: "ok" } & LaterIdsResponse)
  | { status: "forbidden" };

/** The IDs of all the Messages that `listLater` would give, and their Reminders. */
export function listLaterIds(sql: DomainSqlStorage, actingUserId: string): ListLaterIdsResult {
  if (!hasLaterList(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const rows = sql
    .exec<{ message_id: string } & ReminderColumns>(
      `SELECT le.message_id, le.remind_at, le.is_due FROM ${OPEN_ENTRIES}`,
      actingUserId,
    )
    .toArray();
  return {
    status: "ok",
    messageIds: rows.map((row) => row.message_id),
    reminders: rows.flatMap((row) => {
      const reminder = toReminder(row);
      return reminder === null ? [] : [{ messageId: row.message_id, ...reminder }];
    }),
  };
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

function readEntry(
  sql: DomainSqlStorage,
  userId: string,
  messageId: string,
): { savedAt: string; reminder: Reminder | null } | null {
  const row = sql
    .exec<{ saved_at: string } & ReminderColumns>(
      "SELECT saved_at, remind_at, is_due FROM later_entries WHERE user_id = ? AND message_id = ?",
      userId,
      messageId,
    )
    .toArray()[0];
  return row === undefined ? null : { savedAt: row.saved_at, reminder: toReminder(row) };
}

export interface SaveForLaterInput extends SaveForLaterValues {
  actingUserId: string;
  messageId: string;
}

/** The Reminder for a time the Member gave, or "invalid". */
function resolveReminder(
  { savedAt, remindAt }: SaveForLaterValues,
  current: Reminder | null,
  nowMs: number,
): Reminder | null | "invalid" {
  if (remindAt === undefined) {
    return current;
  }
  if (remindAt === null) {
    return null;
  }
  const atMs = Date.parse(remindAt);
  if (atMs > nowMs) {
    return atMs - nowMs > REMINDER_MAX_AHEAD_MS ? "invalid" : { at: remindAt, due: false };
  }
  // Undoing a removal brings back an entry whose time came. It alerts nobody again.
  return savedAt === null ? "invalid" : { at: remindAt, due: true };
}

export type SaveForLaterResult =
  | { status: "ok"; savedAt: string; reminder: Reminder | null; changed: boolean }
  | { status: "invalid_reminder_time" }
  | { status: "forbidden" }
  | { status: "message_not_found" }
  | { status: "later_list_full" };

/**
 * Puts a Message on the Member's list, and sets or removes its Reminder. An
 * entry that is there keeps its place.
 */
export function saveForLater(
  sql: DomainSqlStorage,
  { actingUserId, messageId, savedAt, remindAt }: SaveForLaterInput,
  nowMs: number,
): SaveForLaterResult {
  if (!hasLaterList(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  if (!canOpenMessage(sql, messageId, actingUserId)) {
    return { status: "message_not_found" };
  }
  const existing = readEntry(sql, actingUserId, messageId);
  const reminder = resolveReminder({ savedAt, remindAt }, existing?.reminder ?? null, nowMs);
  if (reminder === "invalid") {
    return { status: "invalid_reminder_time" };
  }
  if (existing !== null) {
    const changed =
      existing.reminder?.at !== reminder?.at || existing.reminder?.due !== reminder?.due;
    if (changed) {
      sql.exec(
        "UPDATE later_entries SET remind_at = ?, is_due = ? WHERE user_id = ? AND message_id = ?",
        reminder?.at ?? null,
        reminder?.due === true ? 1 : 0,
        actingUserId,
        messageId,
      );
    }
    return { status: "ok", savedAt: existing.savedAt, reminder, changed };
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
    `INSERT INTO later_entries (user_id, message_id, saved_at, remind_at, is_due)
     VALUES (?, ?, ?, ?, ?)`,
    actingUserId,
    messageId,
    at,
    reminder?.at ?? null,
    reminder?.due === true ? 1 : 0,
  );
  return { status: "ok", savedAt: at, reminder, changed: true };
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
  const changed = readEntry(sql, actingUserId, messageId) !== null;
  if (changed) {
    sql.exec(
      "DELETE FROM later_entries WHERE user_id = ? AND message_id = ?",
      actingUserId,
      messageId,
    );
  }
  return { status: "ok", changed };
}
