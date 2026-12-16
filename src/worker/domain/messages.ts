/**
 * Message reads, Thread metadata, ordering, and idempotent root sends against
 * the Workspace DO database. Callers run these functions inside one DO
 * `transactionSync`, so per-Conversation sequence assignment, idempotency
 * lookups, and inserts are atomic and concurrent sends serialize.
 *
 * Message rules enforced here:
 * - access is re-checked via the shared Conversation access helper;
 * - each new Message (root or Reply) receives the next per-Conversation
 *   sequence; Replies consume that shared sequence and are written by the
 *   Thread domain module;
 * - `(author_id, client_message_id)` is unique: a matching retry returns the
 *   original Message without consuming a sequence, while reusing a key for a
 *   different Conversation, body, or thread root is a conflict;
 * - root Message DTOs carry derived Thread metadata (`replyCount`,
 *   `lastReplyAt`, `lastReplyAuthor`); Replies carry `thread: null`.
 */
import { deriveAvatar } from "../../shared/avatar";
import type { Message, MessageAuthor, ThreadSummary } from "../../shared/api";
import {
  isCompatibleMessageReplay,
  paginateBySequence,
} from "../../shared/messages";
import { checkConversationAccess } from "./conversation-access";

export type MessageRow = {
  id: string;
  conversation_id: string;
  author_id: string;
  sequence: number;
  body: string;
  client_message_id: string;
  root_message_id: string | null;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  author_handle: string;
  author_display_name: string;
};

export const MESSAGE_SELECT = `SELECT
    m.id,
    m.conversation_id,
    m.author_id,
    m.sequence,
    m.body,
    m.client_message_id,
    m.root_message_id,
    m.created_at,
    m.edited_at,
    m.deleted_at,
    u.handle AS author_handle,
    u.display_name AS author_display_name
  FROM messages m
  JOIN users u ON u.id = m.author_id`;

type AuthorColumns = {
  author_id: string;
  author_handle: string;
  author_display_name: string;
};

/** Builds the email-free author reference attached to a Message or Thread summary. */
function toMessageAuthor(row: AuthorColumns): MessageAuthor {
  return {
    id: row.author_id,
    handle: row.author_handle,
    displayName: row.author_display_name,
    avatar: deriveAvatar(row.author_handle, row.author_display_name),
  };
}

type ReplyCountRow = { reply_count: number };

type LatestReplyRow = {
  created_at: string;
  author_id: string;
  author_handle: string;
  author_display_name: string;
};

/**
 * Reads the derived Thread summary for one root Message inside `conversationId`.
 * `replyCount` counts every stored Reply (Tombstoned Replies included once
 * ticket 12 adds them); the last Reply is the one with the highest Conversation
 * sequence, since ordering is always by sequence. Timestamps are informative.
 */
export function readThreadSummary(
  sql: SqlStorage,
  conversationId: string,
  rootMessageId: string,
): ThreadSummary {
  const countRow = sql
    .exec<ReplyCountRow>(
      `SELECT COUNT(*) AS reply_count
         FROM messages
        WHERE conversation_id = ? AND root_message_id = ?`,
      conversationId,
      rootMessageId,
    )
    .toArray()[0];
  const replyCount = Number(countRow?.reply_count ?? 0);
  if (replyCount === 0) {
    return { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null };
  }
  const latest = sql
    .exec<LatestReplyRow>(
      `SELECT
         m.created_at,
         m.author_id,
         u.handle AS author_handle,
         u.display_name AS author_display_name
       FROM messages m
       JOIN users u ON u.id = m.author_id
      WHERE m.conversation_id = ? AND m.root_message_id = ?
      ORDER BY m.sequence DESC
      LIMIT 1`,
      conversationId,
      rootMessageId,
    )
    .toArray()[0];
  if (latest === undefined) {
    throw new Error("Thread reply count without a newest Reply.");
  }
  return {
    replyCount,
    lastReplyAt: latest.created_at,
    lastReplyAuthor: toMessageAuthor(latest),
  };
}

/** Maps a selected Message row to its canonical DTO, attaching Thread metadata for roots. */
export function toMessage(sql: SqlStorage, row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sequence: Number(row.sequence),
    author: toMessageAuthor(row),
    body: row.body,
    clientMessageId: row.client_message_id,
    rootMessageId: row.root_message_id,
    thread:
      row.root_message_id === null
        ? readThreadSummary(sql, row.conversation_id, row.id)
        : null,
    createdAt: row.created_at,
    editedAt: row.edited_at,
    deletedAt: row.deleted_at,
  };
}

/** Reads one canonical Message by its opaque ID, or null when it does not exist. */
export function findMessageById(sql: SqlStorage, messageId: string): Message | null {
  const row = sql
    .exec<MessageRow>(`${MESSAGE_SELECT} WHERE m.id = ?`, messageId)
    .toArray()[0];
  return row === undefined ? null : toMessage(sql, row);
}

/**
 * Assigns and persists the next per-Conversation sequence inside the caller's
 * transaction. Returns null when the Conversation row does not exist.
 */
export function assignNextSequence(sql: SqlStorage, conversationId: string): number | null {
  const conversation = sql
    .exec<{ last_sequence: number }>(
      "SELECT last_sequence FROM conversations WHERE id = ?",
      conversationId,
    )
    .toArray()[0];
  if (conversation === undefined) {
    return null;
  }
  const sequence = Number(conversation.last_sequence) + 1;
  sql.exec(
    "UPDATE conversations SET last_sequence = ? WHERE id = ?",
    sequence,
    conversationId,
  );
  return sequence;
}

export interface ListMessagesInput {
  actingUserId: string;
  conversationId: string;
  /** Sequence cursor: return root Messages strictly older than this sequence. */
  beforeSequence: number | null;
  /** Validated page size (default 50, capped at 100 by the route). */
  limit: number;
}

export type ListMessagesResult =
  | {
      status: "ok";
      messages: Message[];
      nextCursor: string | null;
      /** Conversation sequence counter at snapshot time (includes Replies). */
      latestSequence: number;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Lists main-timeline root Messages for a Conversation member, newest-first by
 * sequence. One lookahead row determines whether older Messages exist; the
 * returned cursor is the oldest root sequence on the page so the next page
 * begins strictly before it with no gaps or duplicates. Replies consume
 * Conversation sequences, so root sequences are not contiguous; `latestSequence`
 * exposes the Conversation frontier for client gap detection.
 */
export function listMessages(sql: SqlStorage, input: ListMessagesInput): ListMessagesResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const rows =
    input.beforeSequence === null
      ? sql
          .exec<MessageRow>(
            `${MESSAGE_SELECT}
              WHERE m.conversation_id = ? AND m.root_message_id IS NULL
              ORDER BY m.sequence DESC
              LIMIT ?`,
            input.conversationId,
            input.limit + 1,
          )
          .toArray()
      : sql
          .exec<MessageRow>(
            `${MESSAGE_SELECT}
              WHERE m.conversation_id = ? AND m.root_message_id IS NULL AND m.sequence < ?
              ORDER BY m.sequence DESC
              LIMIT ?`,
            input.conversationId,
            input.beforeSequence,
            input.limit + 1,
          )
          .toArray();

  const conversation = sql
    .exec<{ last_sequence: number }>(
      "SELECT last_sequence FROM conversations WHERE id = ?",
      input.conversationId,
    )
    .toArray()[0];
  if (conversation === undefined) {
    return { status: "not_found" };
  }

  const page = paginateBySequence(
    rows.map((row) => toMessage(sql, row)),
    input.limit,
  );
  return {
    status: "ok",
    messages: page.items,
    nextCursor: page.nextCursor,
    latestSequence: Number(conversation.last_sequence),
  };
}

export interface SendMessageInput {
  actingUserId: string;
  conversationId: string;
  /** Opaque Message ID generated by the Worker for a new Message. */
  messageId: string;
  body: string;
  clientMessageId: string;
}

export type SendMessageResult =
  | { status: "created"; message: Message }
  | { status: "replayed"; message: Message }
  | { status: "conflict" }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Returns the stored Message for an author's client idempotency key, across
 * all Conversations, or null when the key is unused. The DM and Reply send
 * paths check this before writing so reusing a key for another target is a
 * conflict rather than a duplicate. Root Messages carry their current derived
 * Thread metadata; Replies carry `thread: null`.
 */
export function findMessageByClientKey(
  sql: SqlStorage,
  authorId: string,
  clientMessageId: string,
): Message | null {
  const row = sql
    .exec<MessageRow>(
      `${MESSAGE_SELECT}
        WHERE m.author_id = ? AND m.client_message_id = ?
        LIMIT 1`,
      authorId,
      clientMessageId,
    )
    .toArray()[0];
  return row === undefined ? null : toMessage(sql, row);
}

/**
 * Sends one root Message as the acting Member. In one transaction: re-check
 * access, resolve an existing Message for `(author, client key)` as an
 * idempotent replay or conflict, then assign the next sequence and insert.
 * The returned DTO carries the root's derived Thread metadata, which is empty
 * for a new root and current for an idempotent replay.
 */
export function sendMessage(
  sql: SqlStorage,
  input: SendMessageInput,
  nowMs: number = Date.now(),
): SendMessageResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const existing = findMessageByClientKey(sql, input.actingUserId, input.clientMessageId);
  if (existing !== null) {
    if (
      isCompatibleMessageReplay(
        {
          conversationId: existing.conversationId,
          body: existing.body,
          rootMessageId: existing.rootMessageId,
        },
        {
          conversationId: input.conversationId,
          body: input.body,
          rootMessageId: null,
        },
      )
    ) {
      return { status: "replayed", message: existing };
    }
    return { status: "conflict" };
  }

  const sequence = assignNextSequence(sql, input.conversationId);
  if (sequence === null) {
    return { status: "not_found" };
  }
  const createdAt = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO messages (
       id, conversation_id, author_id, sequence, body, client_message_id,
       root_message_id, created_at, edited_at, deleted_at
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)`,
    input.messageId,
    input.conversationId,
    input.actingUserId,
    sequence,
    input.body,
    input.clientMessageId,
    createdAt,
  );

  const insertedRow = sql
    .exec<MessageRow>(`${MESSAGE_SELECT} WHERE m.id = ?`, input.messageId)
    .toArray()[0];
  if (insertedRow === undefined) {
    throw new Error("Message insert did not produce a readable row.");
  }
  return { status: "created", message: toMessage(sql, insertedRow) };
}

/**
 * Timestamp of the newest root Message in a Conversation, used for sidebar
 * `lastActivityAt`; null while the Conversation has no root Messages. Replies
 * do not change `lastActivityAt`, so Thread activity never reorders sidebars
 * or counts as Conversation activity; ticket 15/17 add root/thread unread
 * indicators instead.
 */
export function latestRootMessageCreatedAt(sql: SqlStorage, conversationId: string): string | null {
  const row = sql
    .exec<{ created_at: string }>(
      `SELECT created_at
         FROM messages
        WHERE conversation_id = ? AND root_message_id IS NULL
        ORDER BY sequence DESC
        LIMIT 1`,
      conversationId,
    )
    .toArray()[0];
  return row?.created_at ?? null;
}
