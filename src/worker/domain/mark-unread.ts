/**
 * "Unread from here": moves a Member's read position back to just before one
 * Message, so that it and everything after it is unread again.
 *
 * It is the only way back. Reading never moves a position backward, and a "mark
 * read" request sent before the Member did this is refused by its revision (see
 * `read-state.ts`). It changes nothing in the Conversation, so it works in an
 * archived Channel, and nobody else is told.
 */
import type { ConversationReadState, ThreadReadState } from "../../shared/api";
import { checkConversationAccess } from "./conversation-access";
import { findMessageAccessRow } from "./messages";
import { isThreadRoot, readConversationReadState, readThreadReadState } from "./read-state";
import type { DomainSqlStorage } from "./sql-storage";

export interface MarkUnreadInput {
  actingUserId: string;
  conversationId: string;
  /** The Thread to mark, or null for the Conversation's root Messages. */
  rootMessageId: string | null;
  /** The first Message that is unread again: a Reply in that Thread, or a root Message. */
  messageId: string;
}

export type MarkUnreadResult =
  | {
      status: "ok";
      /** Null when marking a Reply left what is unread in the Conversation alone. */
      conversationReadState: ConversationReadState | null;
      /** Null when a root Message was marked. */
      threadReadState: ThreadReadState | null;
    }
  | {
      status:
        | "forbidden"
        | "not_found"
        | "member_required"
        | "thread_not_found"
        | "message_not_found"
        | "message_deleted"
        | "own_message"
        | "not_participant";
    };

export function markUnread(
  sql: DomainSqlStorage,
  input: MarkUnreadInput,
  nowMs: number,
): MarkUnreadResult {
  const { actingUserId, conversationId, rootMessageId } = input;
  const access = checkConversationAccess(sql, conversationId, actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  if (rootMessageId !== null && !isThreadRoot(sql, conversationId, rootMessageId)) {
    return { status: "thread_not_found" };
  }
  const message = findMessageAccessRow(sql, input.messageId);
  if (
    message === null ||
    message.conversation_id !== conversationId ||
    message.root_message_id !== rootMessageId
  ) {
    return { status: "message_not_found" };
  }
  if (message.deleted_at !== null) {
    return { status: "message_deleted" };
  }
  if (message.author_id === actingUserId) {
    return { status: "own_message" };
  }

  const readSequence = Number(message.sequence) - 1;
  const now = new Date(nowMs).toISOString();
  if (rootMessageId === null) {
    sql.exec(
      `INSERT INTO conversation_read_positions
         (conversation_id, user_id, read_sequence, read_revision, unread_revision, updated_at)
       VALUES (?, ?, ?, 1, 1, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         read_sequence = excluded.read_sequence,
         read_revision = read_revision + 1,
         unread_revision = read_revision + 1,
         updated_at = excluded.updated_at`,
      conversationId,
      actingUserId,
      readSequence,
      now,
    );
    return {
      status: "ok",
      conversationReadState: readConversationReadState(sql, conversationId, actingUserId),
      threadReadState: null,
    };
  }

  if (!readThreadReadState(sql, conversationId, rootMessageId, actingUserId).participant) {
    return { status: "not_participant" };
  }
  const before = readConversationReadState(sql, conversationId, actingUserId);
  sql.exec(
    `UPDATE thread_participants
        SET read_sequence = ?,
            read_revision = read_revision + 1,
            unread_revision = read_revision + 1,
            updated_at = ?
      WHERE root_message_id = ? AND user_id = ?`,
    readSequence,
    now,
    rootMessageId,
    actingUserId,
  );
  const after = readConversationReadState(sql, conversationId, actingUserId);
  return {
    status: "ok",
    conversationReadState: after.unreadMentionCount === before.unreadMentionCount ? null : after,
    threadReadState: readThreadReadState(sql, conversationId, rootMessageId, actingUserId),
  };
}

/**
 * Who had seen a Message and then marked it unread. A push notification for it may still be
 * waiting, and marking something unread must not send one.
 */
export function listMarkedUnreadAfter(
  sql: DomainSqlStorage,
  message: { conversationId: string; rootMessageId: string | null; createdAt: string },
): Set<string> {
  const rows =
    message.rootMessageId === null
      ? sql.exec<{ user_id: string }>(
          `SELECT user_id FROM conversation_read_positions
            WHERE conversation_id = ? AND unread_revision > 0
              AND unread_revision = read_revision AND updated_at >= ?`,
          message.conversationId,
          message.createdAt,
        )
      : sql.exec<{ user_id: string }>(
          `SELECT user_id FROM thread_participants
            WHERE root_message_id = ? AND unread_revision > 0
              AND unread_revision = read_revision AND updated_at >= ?`,
          message.rootMessageId,
          message.createdAt,
        );
  return new Set(rows.toArray().map((row) => row.user_id));
}
