/**
 * Mentions view reads against the Workspace DO database.
 *
 * `listMentions` returns the acting Member's direct Mentions newest-first,
 * paged by the stable `(mentionedAt, messageId)` cursor from
 * `src/shared/mentions.ts`. Every row is authorization-filtered inside the
 * query before the page limit is applied:
 *
 * - only live Messages (`deleted_at IS NULL`) are eligible; Tombstones carry no
 *   Mentions and deleted Mentions are gone;
 * - the Mentioned Member must still be an active Member and must currently have
 *   access to the Conversation: Channel membership for Channels (public or
 *   private) or DM participation for DMs. Left or removed Channels, private
 *   Channels, and DMs the Member does not participate in never appear, and
 *   Admins receive no override;
 * - `conversation` context is built from the same row (joined Channel summary
 *   or email-free DM counterpart), and `thread` context for Reply Mentions
 *   carries the root Message ID, email-free author, single-line body excerpt,
 *   and Tombstone state;
 * - `message` is the canonical viewer-specific Message DTO (Mentions,
 *   Attachments, Reactions with `reactedByMe`, Thread metadata) built for the
 *   acting Member;
 * - `unread` is derived from the Member's Conversation read position for root
 *   Mentions and the Thread participant read position for Reply Mentions, never
 *   from stored counters.
 *
 * Because filtering happens before `LIMIT` and the cursor is the last returned
 * row's key, pages advance past inaccessible rows without gaps or duplicates.
 */
import { deriveAvatar } from "../../shared/avatar";
import type {
  ChannelSummary,
  DirectMessageSummary,
  MentionConversationContext,
  MentionItem,
  MentionThreadContext,
  MessageAuthor,
} from "../../shared/api";
import {
  formatMentionCursor,
  mentionRootExcerpt,
  type MentionCursor,
} from "../../shared/mentions";
import { isMentionUnread } from "../../shared/read-state";
import { isActiveMember } from "./auth";
import { MESSAGE_SELECT, toMessages, type MessageRow } from "./messages";

/** Below the Workspace DO's 100 bound-parameter cap for IN lists. */
const QUERY_BATCH_SIZE = 50;

export interface ListMentionsInput {
  actingUserId: string;
  /** Cursor from the previous page, or null for the newest page. */
  before: MentionCursor | null;
  /** Validated page size (default 50, capped at 100 by the route). */
  limit: number;
}

export type ListMentionsResult =
  | { status: "ok"; mentions: MentionItem[]; nextCursor: string | null }
  | { status: "forbidden" };

type MentionPageRow = {
  message_id: string;
  mentioned_at: string;
  conversation_id: string;
  conversation_kind: string;
  root_message_id: string | null;
  channel_slug: string | null;
  channel_visibility: string | null;
  channel_is_general: number | null;
  dm_user_low_id: string | null;
  dm_user_high_id: string | null;
};

type CounterpartRow = {
  id: string;
  handle: string;
  display_name: string;
};

type ThreadRootRow = {
  id: string;
  body: string;
  deleted_at: string | null;
  author_id: string;
  author_handle: string;
  author_display_name: string;
};

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < values.length; start += size) {
    result.push(values.slice(start, start + size));
  }
  return result;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function toAuthor(row: CounterpartRow): MessageAuthor {
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    avatar: deriveAvatar(row.handle, row.display_name),
  };
}

function readMentionPage(
  sql: SqlStorage,
  actingUserId: string,
  before: MentionCursor | null,
  limit: number,
): MentionPageRow[] {
  const baseSelect = `SELECT
      mm.message_id AS message_id,
      mm.created_at AS mentioned_at,
      m.conversation_id AS conversation_id,
      c.kind AS conversation_kind,
      m.root_message_id AS root_message_id,
      ch.slug AS channel_slug,
      ch.visibility AS channel_visibility,
      ch.is_general AS channel_is_general,
      d.user_low_id AS dm_user_low_id,
      d.user_high_id AS dm_user_high_id
    FROM message_mentions mm
    JOIN messages m ON m.id = mm.message_id
    JOIN conversations c ON c.id = m.conversation_id
    JOIN memberships mem
      ON mem.user_id = mm.mentioned_user_id
     AND mem.status = 'active'
    LEFT JOIN channels ch ON ch.conversation_id = c.id
    LEFT JOIN channel_members cm
      ON cm.conversation_id = c.id
     AND cm.user_id = mm.mentioned_user_id
    LEFT JOIN dm_conversations d ON d.conversation_id = c.id
   WHERE mm.mentioned_user_id = ?
     AND m.deleted_at IS NULL
     AND (
       (ch.conversation_id IS NOT NULL AND cm.user_id IS NOT NULL)
       OR (
         d.conversation_id IS NOT NULL
         AND (d.user_low_id = mm.mentioned_user_id OR d.user_high_id = mm.mentioned_user_id)
       )
     )`;
  const orderAndLimit = `ORDER BY mm.created_at DESC, m.id DESC LIMIT ?`;
  if (before === null) {
    return sql
      .exec<MentionPageRow>(`${baseSelect} ${orderAndLimit}`, actingUserId, limit + 1)
      .toArray();
  }
  return sql
    .exec<MentionPageRow>(
      `${baseSelect}
        AND (mm.created_at < ? OR (mm.created_at = ? AND m.id < ?))
        ${orderAndLimit}`,
      actingUserId,
      before.mentionedAt,
      before.mentionedAt,
      before.messageId,
      limit + 1,
    )
    .toArray();
}

function readMessageRows(sql: SqlStorage, messageIds: readonly string[]): Map<string, MessageRow> {
  const rows = new Map<string, MessageRow>();
  for (const batch of chunks([...new Set(messageIds)], QUERY_BATCH_SIZE)) {
    const results = sql
      .exec<MessageRow>(
        `${MESSAGE_SELECT} WHERE m.id IN (${placeholders(batch.length)})`,
        ...batch,
      )
      .toArray();
    for (const row of results) {
      rows.set(row.id, row);
    }
  }
  return rows;
}

function readThreadRootRows(
  sql: SqlStorage,
  rootMessageIds: readonly string[],
): Map<string, ThreadRootRow> {
  const rows = new Map<string, ThreadRootRow>();
  for (const batch of chunks([...new Set(rootMessageIds)], QUERY_BATCH_SIZE)) {
    const results = sql
      .exec<ThreadRootRow>(
        `SELECT
           m.id AS id,
           m.body AS body,
           m.deleted_at AS deleted_at,
           m.author_id AS author_id,
           u.handle AS author_handle,
           u.display_name AS author_display_name
         FROM messages m
         JOIN users u ON u.id = m.author_id
        WHERE m.id IN (${placeholders(batch.length)})`,
        ...batch,
      )
      .toArray();
    for (const row of results) {
      rows.set(row.id, row);
    }
  }
  return rows;
}

function readCounterparts(
  sql: SqlStorage,
  userIds: readonly string[],
): Map<string, CounterpartRow> {
  const rows = new Map<string, CounterpartRow>();
  for (const batch of chunks([...new Set(userIds)], QUERY_BATCH_SIZE)) {
    const results = sql
      .exec<CounterpartRow>(
        `SELECT id, handle, display_name FROM users WHERE id IN (${placeholders(batch.length)})`,
        ...batch,
      )
      .toArray();
    for (const row of results) {
      rows.set(row.id, row);
    }
  }
  return rows;
}

function readConversationReadSequences(
  sql: SqlStorage,
  actingUserId: string,
  conversationIds: readonly string[],
): Map<string, number> {
  const rows = new Map<string, number>();
  for (const batch of chunks([...new Set(conversationIds)], QUERY_BATCH_SIZE)) {
    const results = sql
      .exec<{ conversation_id: string; read_sequence: number }>(
        `SELECT conversation_id, read_sequence
           FROM conversation_read_positions
          WHERE user_id = ? AND conversation_id IN (${placeholders(batch.length)})`,
        actingUserId,
        ...batch,
      )
      .toArray();
    for (const row of results) {
      rows.set(row.conversation_id, Number(row.read_sequence));
    }
  }
  return rows;
}

function readThreadReadSequences(
  sql: SqlStorage,
  actingUserId: string,
  rootMessageIds: readonly string[],
): Map<string, number> {
  const rows = new Map<string, number>();
  for (const batch of chunks([...new Set(rootMessageIds)], QUERY_BATCH_SIZE)) {
    const results = sql
      .exec<{ root_message_id: string; read_sequence: number }>(
        `SELECT root_message_id, read_sequence
           FROM thread_participants
          WHERE user_id = ? AND root_message_id IN (${placeholders(batch.length)})`,
        actingUserId,
        ...batch,
      )
      .toArray();
    for (const row of results) {
      rows.set(row.root_message_id, Number(row.read_sequence));
    }
  }
  return rows;
}

function buildConversationContext(
  row: MentionPageRow,
  actingUserId: string,
  counterparts: ReadonlyMap<string, CounterpartRow>,
): MentionConversationContext | null {
  if (row.conversation_kind === "channel") {
    if (
      row.channel_slug === null ||
      (row.channel_visibility !== "public" && row.channel_visibility !== "private")
    ) {
      return null;
    }
    const channel: ChannelSummary = {
      id: row.conversation_id,
      slug: row.channel_slug,
      visibility: row.channel_visibility,
      isGeneral: Number(row.channel_is_general) === 1,
      joined: true,
    };
    return { id: row.conversation_id, kind: "channel", channel, dm: null };
  }
  if (row.conversation_kind === "dm") {
    const counterpartId =
      row.dm_user_low_id === actingUserId ? row.dm_user_high_id : row.dm_user_low_id;
    if (counterpartId === null || counterpartId === actingUserId) {
      return null;
    }
    const counterpart = counterparts.get(counterpartId);
    if (counterpart === undefined) {
      return null;
    }
    const dm: DirectMessageSummary = { counterpart: toAuthor(counterpart) };
    return { id: row.conversation_id, kind: "dm", channel: null, dm };
  }
  return null;
}

function buildThreadContext(
  rootMessageId: string,
  roots: ReadonlyMap<string, ThreadRootRow>,
): MentionThreadContext | null {
  const root = roots.get(rootMessageId);
  if (root === undefined) {
    return null;
  }
  return {
    rootMessageId: root.id,
    rootAuthor: {
      id: root.author_id,
      handle: root.author_handle,
      displayName: root.author_display_name,
      avatar: deriveAvatar(root.author_handle, root.author_display_name),
    },
    rootExcerpt: mentionRootExcerpt(root.body),
    rootDeleted: root.deleted_at !== null,
  };
}

/**
 * Lists one page of the acting Member's direct Mentions newest-first for a
 * validated cursor and page size. Returns `forbidden` for an inactive Member;
 * inaccessible Conversations, Tombstones, and deleted Mentions are filtered
 * before paging, so they never consume page slots or leak existence.
 */
export function listMentions(sql: SqlStorage, input: ListMentionsInput): ListMentionsResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rows = readMentionPage(sql, input.actingUserId, input.before, input.limit);
  const hasMore = rows.length > input.limit;
  const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow !== undefined
      ? formatMentionCursor({
          mentionedAt: lastRow.mentioned_at,
          messageId: lastRow.message_id,
        })
      : null;
  if (pageRows.length === 0) {
    return { status: "ok", mentions: [], nextCursor };
  }

  const messageRows = readMessageRows(
    sql,
    pageRows.map((row) => row.message_id),
  );
  const orderedMessageRows: MessageRow[] = [];
  const orderedPageRows: MentionPageRow[] = [];
  for (const row of pageRows) {
    const messageRow = messageRows.get(row.message_id);
    if (messageRow !== undefined) {
      orderedMessageRows.push(messageRow);
      orderedPageRows.push(row);
    }
  }
  const messages = toMessages(sql, orderedMessageRows, input.actingUserId);
  if (messages.length !== orderedPageRows.length) {
    throw new Error("Mention page Messages could not be resolved consistently.");
  }

  const rootIds = orderedPageRows.flatMap((row) =>
    row.root_message_id === null ? [] : [row.root_message_id],
  );
  const roots = readThreadRootRows(sql, rootIds);
  const counterpartIds = orderedPageRows.flatMap((row) => {
    if (row.conversation_kind !== "dm") {
      return [];
    }
    const counterpartId =
      row.dm_user_low_id === input.actingUserId ? row.dm_user_high_id : row.dm_user_low_id;
    return counterpartId === null ? [] : [counterpartId];
  });
  const counterparts = readCounterparts(sql, counterpartIds);
  const conversationReads = readConversationReadSequences(
    sql,
    input.actingUserId,
    orderedPageRows.map((row) => row.conversation_id),
  );
  const threadReads = readThreadReadSequences(sql, input.actingUserId, rootIds);

  const mentions: MentionItem[] = [];
  for (let index = 0; index < orderedPageRows.length; index += 1) {
    const row = orderedPageRows[index]!;
    const message = messages[index]!;
    const conversation = buildConversationContext(row, input.actingUserId, counterparts);
    if (conversation === null) {
      continue;
    }
    const thread =
      row.root_message_id === null
        ? null
        : buildThreadContext(row.root_message_id, roots);
    if (row.root_message_id !== null && thread === null) {
      continue;
    }
    const unread = isMentionUnread({
      sequence: message.sequence,
      rootMessageId: message.rootMessageId,
      deletedAt: message.deletedAt,
      conversationReadSequence: conversationReads.get(row.conversation_id) ?? 0,
      threadReadSequence:
        message.rootMessageId === null
          ? null
          : (threadReads.get(message.rootMessageId) ?? null),
    });
    mentions.push({
      messageId: message.id,
      mentionedAt: row.mentioned_at,
      unread,
      conversation,
      thread,
      message,
    });
  }
  return { status: "ok", mentions, nextCursor };
}
