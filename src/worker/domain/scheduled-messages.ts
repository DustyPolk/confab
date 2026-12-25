/**
 * Scheduled messages: Messages and Replies that wait for the time their author
 * chose (ADR-0019).
 *
 * - Only the author's own rows are ever read or written, and only the author is
 *   told. Not the other members, not an Admin.
 * - Access is checked when a Message is scheduled, and again when it is sent, by
 *   the same functions that send any other Message.
 * - A row goes away in the transaction that stores its Message. So a crash or a
 *   repeated alarm neither loses a Message nor sends it twice.
 * - One that could not be sent stays, with the reason, until its author sends
 *   it, gives it a new time, or deletes it.
 * - Messages for the same time go out in the order in which they were scheduled.
 *   `rowid` has that order. IDs are random, and several fit into one millisecond
 *   of `created_at`.
 *
 * The caller counts the rate limit and runs these inside one transaction.
 */
import {
  MAX_SCHEDULED_MESSAGES,
  type ScheduledMessage,
  type ScheduledMessageCounts,
  type ScheduledMessageFailure,
  type ThreadReadState,
} from "../../shared/api";
import { isBot } from "../../shared/bots";
import {
  SCHEDULE_MAX_AHEAD_MS,
  type EditScheduledMessageValues,
  type ScheduleMessageValues,
} from "../../shared/scheduled-messages";
import { isActiveMember } from "./auth";
import { channelSummaryColumns } from "./channel-summary";
import { checkConversationAccess, checkConversationPostAccess } from "./conversation-access";
import { readDirectMessageSummaries } from "./dm-summary";
import {
  buildConversationContext,
  buildThreadContext,
  readThreadRootRows,
  type ConversationContextRow,
} from "./message-context";
import {
  findMessageByClientKey,
  sendMessage,
  type ReadOnlineUserIds,
  type SendMessageResult,
} from "./messages";
import type { DomainSqlStorage } from "./sql-storage";
import { readThreadReadState } from "./read-state";
import { sendReply, type SendReplyResult } from "./threads";

/** Bots post when they want to, so they have nothing to schedule. */
function canSchedule(sql: DomainSqlStorage, userId: string): boolean {
  return !isBot(userId) && isActiveMember(sql, userId);
}

type StoredRow = {
  id: string;
  user_id: string;
  conversation_id: string;
  root_message_id: string | null;
  body: string;
  client_message_id: string;
  send_at: string;
  created_at: string;
  seen_sequence: number;
  failure: ScheduledMessageFailure | null;
};

const COLUMNS = `s.id, s.user_id, s.conversation_id, s.root_message_id, s.body,
  s.client_message_id, s.send_at, s.created_at, s.seen_sequence, s.failure`;

function findOwnRow(sql: DomainSqlStorage, userId: string, id: string): StoredRow | null {
  return (
    sql
      .exec<StoredRow>(
        `SELECT ${COLUMNS} FROM scheduled_messages s WHERE s.id = ? AND s.user_id = ?`,
        id,
        userId,
      )
      .toArray()[0] ?? null
  );
}

/** The Member's rows, the failed ones first, or only the one with `id`. */
function readScheduledMessages(
  sql: DomainSqlStorage,
  userId: string,
  id: string | null = null,
): ScheduledMessage[] {
  const rows = sql
    .exec<StoredRow & ConversationContextRow>(
      `SELECT ${COLUMNS}, c.kind AS conversation_kind, ${channelSummaryColumns("ch")}
         FROM scheduled_messages s
         JOIN conversations c ON c.id = s.conversation_id
         LEFT JOIN channels ch ON ch.conversation_id = c.id
        WHERE s.user_id = ?${id === null ? "" : " AND s.id = ?"}
        ORDER BY s.failure IS NULL, s.send_at, s.rowid`,
      userId,
      ...(id === null ? [] : [id]),
    )
    .toArray();
  const open = new Set(
    [...new Set(rows.map((row) => row.conversation_id))].filter(
      (conversationId) => checkConversationAccess(sql, conversationId, userId).status === "allowed",
    ),
  );
  const openRows = rows.filter((row) => open.has(row.conversation_id));
  const dms = readDirectMessageSummaries(
    sql,
    openRows.flatMap((row) => (row.conversation_kind === "dm" ? [row.conversation_id] : [])),
    userId,
  );
  const roots = readThreadRootRows(
    sql,
    openRows.flatMap((row) => (row.root_message_id === null ? [] : [row.root_message_id])),
  );
  return rows.map((row): ScheduledMessage => {
    const isOpen = open.has(row.conversation_id);
    return {
      id: row.id,
      conversation: isOpen ? buildConversationContext(row, dms) : null,
      thread:
        isOpen && row.root_message_id !== null
          ? buildThreadContext(row.root_message_id, roots)
          : null,
      body: row.body,
      sendAt: row.send_at,
      createdAt: row.created_at,
      failure: row.failure,
    };
  });
}

export type ListScheduledMessagesResult =
  | { status: "ok"; scheduledMessages: ScheduledMessage[] }
  | { status: "forbidden" };

export function listScheduledMessages(
  sql: DomainSqlStorage,
  actingUserId: string,
): ListScheduledMessagesResult {
  return canSchedule(sql, actingUserId)
    ? { status: "ok", scheduledMessages: readScheduledMessages(sql, actingUserId) }
    : { status: "forbidden" };
}

export function readScheduledMessageCounts(
  sql: DomainSqlStorage,
  userId: string,
): ScheduledMessageCounts {
  const row = sql
    .exec<{ waiting: number; failed: number }>(
      `SELECT COUNT(*) FILTER (WHERE failure IS NULL) AS waiting, COUNT(failure) AS failed
         FROM scheduled_messages WHERE user_id = ?`,
      userId,
    )
    .one();
  return { waiting: Number(row.waiting), failed: Number(row.failed) };
}

/** What a change answers, with the counts to tell the Member's own tabs. */
type Changed = {
  status: "ok";
  scheduledMessage: ScheduledMessage;
  counts: ScheduledMessageCounts;
};

const changed = (sql: DomainSqlStorage, userId: string, id: string): Changed => ({
  status: "ok",
  scheduledMessage: readScheduledMessages(sql, userId, id)[0]!,
  counts: readScheduledMessageCounts(sql, userId),
});

function isTimeToSchedule(sendAt: string, nowMs: number): boolean {
  const at = Date.parse(sendAt);
  return at > nowMs && at <= nowMs + SCHEDULE_MAX_AHEAD_MS;
}

/** Whether the author may post there, as sending now would answer. */
type PostRefusal =
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "archived" }
  | { status: "dm_participant_not_active" }
  | { status: "thread_not_found" }
  | { status: "message_deleted" };

function refusePost(
  sql: DomainSqlStorage,
  { conversationId, rootMessageId }: Pick<ScheduleMessageValues, "conversationId" | "rootMessageId">,
  userId: string,
): PostRefusal | { status: "forbidden" } | null {
  const access = checkConversationPostAccess(sql, conversationId, userId);
  if (access.status !== "allowed") {
    return access;
  }
  if (rootMessageId === null) {
    return null;
  }
  const root = sql
    .exec<{ deleted_at: string | null }>(
      `SELECT deleted_at FROM messages
        WHERE id = ? AND conversation_id = ? AND root_message_id IS NULL`,
      rootMessageId,
      conversationId,
    )
    .toArray()[0];
  if (root === undefined) {
    return { status: "thread_not_found" };
  }
  return root.deleted_at === null ? null : { status: "message_deleted" };
}

export interface ScheduleMessageInput extends ScheduleMessageValues {
  actingUserId: string;
  /** Opaque ID generated by the Worker for a new row. */
  id: string;
}

export type ScheduleMessageResult =
  | (Changed & { created: boolean })
  | PostRefusal
  | { status: "forbidden" }
  | { status: "conflict" }
  | { status: "scheduled_message_not_found" }
  | { status: "invalid_time" }
  | { status: "too_many" };

/**
 * Stores a Message for later. The same `clientMessageId` again gives the row that
 * is there, with the time asked for now: somebody who got no answer tries again,
 * and "in 1 hour" is another time by then.
 */
export function scheduleMessage(
  sql: DomainSqlStorage,
  input: ScheduleMessageInput,
  nowMs: number,
): ScheduleMessageResult {
  const { actingUserId, conversationId, rootMessageId, body, sendAt, clientMessageId } = input;
  if (!canSchedule(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const refusal = refusePost(sql, input, actingUserId);
  if (refusal !== null) {
    return refusal;
  }
  const existing = sql
    .exec<StoredRow>(
      `SELECT ${COLUMNS} FROM scheduled_messages s
        WHERE s.user_id = ? AND s.client_message_id = ?`,
      actingUserId,
      clientMessageId,
    )
    .toArray()[0];
  if (existing !== undefined) {
    if (
      existing.conversation_id !== conversationId ||
      existing.root_message_id !== rootMessageId ||
      existing.body !== body
    ) {
      return { status: "conflict" };
    }
    const moved =
      existing.send_at === sendAt
        ? changed(sql, actingUserId, existing.id)
        : editScheduledMessage(sql, { actingUserId, id: existing.id, body: undefined, sendAt }, nowMs);
    return moved.status === "ok" ? { ...moved, created: false } : moved;
  }
  if (findMessageByClientKey(sql, actingUserId, clientMessageId) !== null) {
    return { status: "conflict" };
  }
  if (!isTimeToSchedule(sendAt, nowMs)) {
    return { status: "invalid_time" };
  }
  const { waiting, failed } = readScheduledMessageCounts(sql, actingUserId);
  if (waiting + failed >= MAX_SCHEDULED_MESSAGES) {
    return { status: "too_many" };
  }
  sql.exec(
    `INSERT INTO scheduled_messages (
       id, user_id, conversation_id, root_message_id, body, client_message_id, send_at, created_at,
       seen_sequence
     ) SELECT ?, ?, id, ?, ?, ?, ?, ?, last_sequence FROM conversations WHERE id = ?`,
    input.id,
    actingUserId,
    rootMessageId,
    body,
    clientMessageId,
    sendAt,
    new Date(nowMs).toISOString(),
    conversationId,
  );
  return { ...changed(sql, actingUserId, input.id), created: true };
}

export interface EditScheduledMessageInput extends EditScheduledMessageValues {
  actingUserId: string;
  id: string;
}

export type EditScheduledMessageResult =
  | Changed
  | { status: "forbidden" }
  | { status: "scheduled_message_not_found" }
  | { status: "invalid_time" };

/** Changes the text or the time. A new time makes one that failed wait again. */
export function editScheduledMessage(
  sql: DomainSqlStorage,
  { actingUserId, id, body, sendAt }: EditScheduledMessageInput,
  nowMs: number,
): EditScheduledMessageResult {
  if (!canSchedule(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const row = findOwnRow(sql, actingUserId, id);
  if (row === null) {
    return { status: "scheduled_message_not_found" };
  }
  if (sendAt !== undefined && !isTimeToSchedule(sendAt, nowMs)) {
    return { status: "invalid_time" };
  }
  sql.exec(
    "UPDATE scheduled_messages SET body = ?, send_at = ?, failure = ? WHERE id = ?",
    body ?? row.body,
    sendAt ?? row.send_at,
    sendAt === undefined ? row.failure : null,
    id,
  );
  return changed(sql, actingUserId, id);
}

export type CancelScheduledMessageResult =
  | { status: "ok"; counts: ScheduledMessageCounts }
  | { status: "forbidden" }
  | { status: "scheduled_message_not_found" };

export function cancelScheduledMessage(
  sql: DomainSqlStorage,
  { actingUserId, id }: { actingUserId: string; id: string },
): CancelScheduledMessageResult {
  if (!canSchedule(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  if (findOwnRow(sql, actingUserId, id) === null) {
    return { status: "scheduled_message_not_found" };
  }
  sql.exec("DELETE FROM scheduled_messages WHERE id = ?", id);
  return { status: "ok", counts: readScheduledMessageCounts(sql, actingUserId) };
}

type SendResult = SendMessageResult | SendReplyResult;
type Sent = Extract<SendResult, { status: "created" } | { status: "replayed" }>;
type Delivered = Sent & {
  /** The author's own state of the Thread that a Reply went to, which may hold unread Replies. */
  threadState: ThreadReadState | null;
};
type NotDelivered = Exclude<SendResult, Sent>;

/** How a new Message is made: its ID, and who counts as online for `@here`. */
export interface DeliveryContext {
  messageId: string;
  onlineUserIds: ReadOnlineUserIds;
}

/** Sends the Message as any other, and removes the row once that worked. */
function deliver(
  sql: DomainSqlStorage,
  row: StoredRow,
  { messageId, onlineUserIds }: DeliveryContext,
  nowMs: number,
): Delivered | NotDelivered {
  const message = {
    actingUserId: row.user_id,
    conversationId: row.conversation_id,
    messageId,
    body: row.body,
    attachmentIds: [],
    clientMessageId: row.client_message_id,
  };
  const result =
    row.root_message_id === null
      ? sendMessage(sql, message, null, nowMs, onlineUserIds)
      : sendReply(
          sql,
          { ...message, rootMessageId: row.root_message_id, seenSequence: row.seen_sequence },
          null,
          nowMs,
        );
  if (result.status !== "created" && result.status !== "replayed") {
    return result;
  }
  sql.exec("DELETE FROM scheduled_messages WHERE id = ?", row.id);
  return {
    ...result,
    threadState:
      row.root_message_id === null
        ? null
        : readThreadReadState(sql, row.conversation_id, row.root_message_id, row.user_id),
  };
}

const FAILURES: Record<NotDelivered["status"], ScheduledMessageFailure> = {
  forbidden: "no_access",
  not_found: "no_access",
  member_required: "no_access",
  archived: "archived",
  dm_participant_not_active: "no_recipient",
  thread_not_found: "thread_deleted",
  message_deleted: "thread_deleted",
  conflict: "failed",
  invalid_attachments: "failed",
  rate_limited: "failed",
};

/** When the next Message has to be sent, in ms, or null when none is waiting. */
export function nextScheduledMessageAtMs(sql: DomainSqlStorage): number | null {
  const { at } = sql
    .exec<{ at: string | null }>(
      "SELECT MIN(send_at) AS at FROM scheduled_messages WHERE failure IS NULL",
    )
    .one();
  return at === null ? null : Date.parse(at);
}

/** The IDs of up to `limit` Messages whose time has come, the longest waiting first. */
export function listDueScheduledMessages(
  sql: DomainSqlStorage,
  { limit }: { limit: number },
  nowMs: number,
): string[] {
  return sql
    .exec<{ id: string }>(
      `SELECT id FROM scheduled_messages
        WHERE failure IS NULL AND send_at <= ?
        ORDER BY send_at, rowid LIMIT ?`,
      new Date(nowMs).toISOString(),
      limit,
    )
    .toArray()
    .map(({ id }) => id);
}

export interface DueScheduledMessage {
  userId: string;
  counts: ScheduledMessageCounts;
  /** Null when it could not be sent. */
  sent: Delivered | null;
}

/**
 * Sends one Message whose time has come, or stores why that did not work. Null
 * when its author changed or deleted it since it was listed.
 */
export function sendDueScheduledMessage(
  sql: DomainSqlStorage,
  id: string,
  context: DeliveryContext,
  { dueBeforeMs, nowMs }: { dueBeforeMs: number; nowMs: number },
): DueScheduledMessage | null {
  const row = sql
    .exec<StoredRow>(
      `SELECT ${COLUMNS} FROM scheduled_messages s
        WHERE s.id = ? AND s.failure IS NULL AND s.send_at <= ?`,
      id,
      new Date(dueBeforeMs).toISOString(),
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  const result = deliver(sql, row, context, nowMs);
  if (result.status === "created" || result.status === "replayed") {
    return { userId: row.user_id, counts: readScheduledMessageCounts(sql, row.user_id), sent: result };
  }
  return failScheduledMessage(sql, id, FAILURES[result.status]);
}

/** Sets a Message aside until its author looks at it, so that it holds up no other. */
export function failScheduledMessage(
  sql: DomainSqlStorage,
  id: string,
  failure: ScheduledMessageFailure,
): DueScheduledMessage | null {
  const row = sql
    .exec<{ user_id: string }>(
      "UPDATE scheduled_messages SET failure = ? WHERE id = ? RETURNING user_id",
      failure,
      id,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : {
        userId: row.user_id,
        counts: readScheduledMessageCounts(sql, row.user_id),
        sent: null,
      };
}

export type SendScheduledMessageResult =
  | (Delivered & { counts: ScheduledMessageCounts })
  | NotDelivered
  | { status: "scheduled_message_not_found" };

/** Sends the Member's own Message ahead of its time, or after it failed. */
export function sendScheduledMessage(
  sql: DomainSqlStorage,
  { actingUserId, id }: { actingUserId: string; id: string },
  context: DeliveryContext,
  nowMs: number,
): SendScheduledMessageResult {
  if (!canSchedule(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const row = findOwnRow(sql, actingUserId, id);
  if (row === null) {
    return { status: "scheduled_message_not_found" };
  }
  const result = deliver(sql, row, context, nowMs);
  return result.status === "created" || result.status === "replayed"
    ? { ...result, counts: readScheduledMessageCounts(sql, actingUserId) }
    : result;
}
