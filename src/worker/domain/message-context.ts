/**
 * What a list of Messages from many Conversations shows beside each one: its
 * Conversation, and the Thread of a Reply. Search and the Later list use it.
 * None of these check access; the caller's query must already have.
 */
import { deriveAvatar } from "../../shared/avatar";
import type {
  DirectMessageSummary,
  MentionConversationContext,
  SearchThreadContext,
} from "../../shared/api";
import { mentionRootExcerpt } from "../../shared/mentions";
import { joinedChannelSummary, type OptionalChannelSummaryColumns } from "./channel-summary";
import { MESSAGE_SELECT, type MessageRow } from "./messages";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

export type ConversationContextRow = {
  conversation_id: string;
  conversation_kind: string;
} & OptionalChannelSummaryColumns;

type ThreadRootRow = {
  id: string;
  sequence: number;
  body: string;
  deleted_at: string | null;
  author_id: string;
  author_handle: string;
  author_display_name: string;
  author_avatar_id: string | null;
};

export function readMessageRows(
  sql: DomainSqlStorage,
  messageIds: readonly string[],
): Map<string, MessageRow> {
  const rows = new Map<string, MessageRow>();
  for (const row of queryInBatches<MessageRow, string>(sql, messageIds, (placeholders, batch) => ({
    query: `${MESSAGE_SELECT} WHERE m.id IN (${placeholders})`,
    params: batch,
  }))) {
    rows.set(row.id, row);
  }
  return rows;
}

export function readThreadRootRows(
  sql: DomainSqlStorage,
  rootMessageIds: readonly string[],
): Map<string, ThreadRootRow> {
  const rows = new Map<string, ThreadRootRow>();
  for (const row of queryInBatches<ThreadRootRow, string>(
    sql,
    rootMessageIds,
    (placeholders, batch) => ({
      query: `SELECT
         m.id AS id,
         m.sequence AS sequence,
         m.body AS body,
         m.deleted_at AS deleted_at,
         m.author_id AS author_id,
         u.handle AS author_handle,
         u.display_name AS author_display_name,
         u.avatar_id AS author_avatar_id
       FROM messages m
       JOIN users u ON u.id = m.author_id
      WHERE m.id IN (${placeholders})`,
      params: batch,
    }),
  )) {
    rows.set(row.id, row);
  }
  return rows;
}

export function buildConversationContext(
  row: ConversationContextRow,
  dms: ReadonlyMap<string, DirectMessageSummary>,
): MentionConversationContext | null {
  if (row.conversation_kind === "channel") {
    const channel = joinedChannelSummary(row.conversation_id, row);
    return channel === null ? null : { id: row.conversation_id, kind: "channel", channel, dm: null };
  }
  const dm = dms.get(row.conversation_id);
  return dm === undefined ? null : { id: row.conversation_id, kind: "dm", channel: null, dm };
}

export function buildThreadContext(
  rootMessageId: string,
  roots: ReadonlyMap<string, ThreadRootRow>,
): SearchThreadContext | null {
  const root = roots.get(rootMessageId);
  if (root === undefined) {
    return null;
  }
  return {
    rootMessageId: root.id,
    rootSequence: Number(root.sequence),
    rootAuthor: {
      id: root.author_id,
      handle: root.author_handle,
      displayName: root.author_display_name,
      avatar: deriveAvatar(root.author_handle, root.author_display_name, root.author_avatar_id),
    },
    rootExcerpt: mentionRootExcerpt(root.body),
    rootDeleted: root.deleted_at !== null,
  };
}
