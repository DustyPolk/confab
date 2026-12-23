/**
 * The Threads view: the Threads that a Member takes part in, the one with the
 * newest live Reply first.
 *
 * Every participant row holds the newest live Reply of its Thread (Migration
 * 42), so a page walks one index of the Member's own Threads with Replies, and
 * reads the Replies of no Thread that it doesn't return. Access is checked in
 * the same query, before the page limit: a Thread in a Conversation that the
 * Member can't open now takes no place and leaves no sign, for an Admin too.
 */
import type { ThreadListItem } from "../../shared/api";
import { formatThreadListCursor, type ThreadListQuery } from "../../shared/thread-list";
import { isActiveMember } from "./auth";
import { channelSummaryColumns } from "./channel-summary";
import { readDirectMessageSummaries } from "./dm-summary";
import {
  buildConversationContext,
  readMessageRows,
  type ConversationContextRow,
} from "./message-context";
import { toMessages } from "./messages";
import { UNREAD_THREAD } from "./read-state";
import type { DomainSqlStorage } from "./sql-storage";

export interface ListThreadsInput extends ThreadListQuery {
  actingUserId: string;
}

export type ListThreadsResult =
  | { status: "ok"; threads: ThreadListItem[]; nextCursor: string | null }
  | { status: "forbidden" };

type ThreadRow = {
  root_message_id: string;
  newest_reply_at: string;
  newest_reply_id: string;
  first_unread_reply_id: string | null;
} & ConversationContextRow;

/** The Threads (`tp`) of a Member that have a live Reply and that they can open now. Takes their User ID. */
const OPEN_THREADS = `thread_participants tp
    CROSS JOIN conversations c ON c.id = tp.conversation_id
    LEFT JOIN channels ch ON ch.conversation_id = c.id
   WHERE tp.user_id = ?
     AND tp.newest_reply_at IS NOT NULL
     AND (
       (ch.conversation_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM channel_members cm
          WHERE cm.conversation_id = c.id AND cm.user_id = tp.user_id
       ))
       OR EXISTS (
         SELECT 1 FROM dm_participants p
          WHERE p.conversation_id = c.id AND p.user_id = tp.user_id
       )
     )`;

export function listThreads(
  sql: DomainSqlStorage,
  { actingUserId, before, limit, unreadOnly }: ListThreadsInput,
): ListThreadsResult {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const found = sql
    .exec<ThreadRow>(
      `SELECT tp.root_message_id, tp.newest_reply_at, tp.conversation_id,
          (SELECT m.id FROM messages m
            WHERE m.conversation_id = tp.conversation_id
              AND m.sequence = tp.newest_reply_sequence) AS newest_reply_id,
          (SELECT m.id FROM messages m
            WHERE m.conversation_id = tp.conversation_id
              AND m.root_message_id = tp.root_message_id
              AND m.sequence > tp.read_sequence
              AND m.deleted_at IS NULL
              AND m.author_id != tp.user_id
            ORDER BY m.sequence LIMIT 1) AS first_unread_reply_id,
          c.kind AS conversation_kind, ${channelSummaryColumns("ch")}
         FROM ${OPEN_THREADS}
          ${unreadOnly ? `AND ${UNREAD_THREAD}` : ""}
          ${before === null ? "" : "AND (tp.newest_reply_at, tp.root_message_id) < (?, ?)"}
        ORDER BY tp.newest_reply_at DESC, tp.root_message_id DESC
        LIMIT ?`,
      actingUserId,
      ...(before === null ? [] : [before.repliedAt, before.rootMessageId]),
      limit + 1,
    )
    .toArray();
  const rows = found.slice(0, limit);
  const last = rows.at(-1);

  const messageRows = readMessageRows(
    sql,
    rows.flatMap((row) => [row.root_message_id, row.newest_reply_id]),
  );
  const messages = new Map(
    toMessages(sql, [...messageRows.values()], actingUserId).map((message) => [message.id, message]),
  );
  const dms = readDirectMessageSummaries(
    sql,
    rows.flatMap((row) => (row.conversation_kind === "dm" ? [row.conversation_id] : [])),
    actingUserId,
  );
  return {
    status: "ok",
    threads: rows.flatMap((row): ThreadListItem[] => {
      const conversation = buildConversationContext(row, dms);
      return conversation === null
        ? []
        : [
            {
              conversation,
              root: messages.get(row.root_message_id)!,
              newestReply: messages.get(row.newest_reply_id)!,
              firstUnreadReplyId: row.first_unread_reply_id,
            },
          ];
    }),
    nextCursor:
      found.length > limit && last !== undefined
        ? formatThreadListCursor({
            repliedAt: last.newest_reply_at,
            rootMessageId: last.root_message_id,
          })
        : null,
  };
}
