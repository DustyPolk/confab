/**
 * Structured Message Mention persistence, reads, and mention-based Thread
 * participation lifecycle against the Workspace DO database.
 *
 * Rules enforced here:
 * - Mentions resolve only from direct `@handle` tokens found by the shared
 *   Markdown/mention parser (`extractMentionHandles`): tokens in code spans,
 *   fenced code, links, raw HTML tags, and escaped `@` are ignored, emails and
 *   other boundary violations never match, and reserved words (`channel`,
 *   `here`, `everyone`) are never candidates even when a User owns that Handle;
 * - in a new root Message of a Channel, a reserved word is a Channel-wide
 *   Mention: it gives every other current member of the Channel (for `here`,
 *   those who are online) a row marked `by_channel`. Such a row counts as a
 *   Mention everywhere, but is not in the Message's `mentions` and makes nobody
 *   a Thread participant. An edit can end it, never start or widen it;
 * - a candidate resolves only when its Handle belongs to an active Member who
 *   currently has access to the Message's Conversation (Channel membership or
 *   DM participation, checked through the shared Conversation access helper);
 *   unknown, inactive, and non-member Handles create no row and stay plain text;
 * - each Message mentions a Member at most once, ordered by Handle ascending in
 *   reads, and every Mention reference carries email-free Member display data;
 * - resolution, insertion, edit reconciliation, Tombstone cleanup, and
 *   mention-based Thread participation updates run inside the same DO
 *   transaction as the Message write, so Mention rows and participation rows
 *   can never commit out of sync;
 * - edit reconciliation preserves unchanged Mention rows (and their creation
 *   timestamps, which order the Mentions view and act as the "mention
 *   timestamp") while adding/removing only the changed rows, and returns the
 *   added/removed User IDs so mention-based Thread participation can be
 *   reconciled atomically;
 * - Mention rows are retained if a Member later loses access or is deactivated,
 *   because resolves happen at write time; read views re-check current access
 *   when exposing Mentions and unread state;
 * - mention-created Thread participants start at
 *   `mentionParticipantReadSequence(mentioningSequence)` (immediately before
 *   the mentioning Message) without moving existing participants backward, and
 *   are released on edit/Tombstone only when the row has `source: "mention"`,
 *   the Member has no remaining live Mention in that Thread, and the Member
 *   never authored a Message in that Thread.
 */
import { deriveAvatar } from "../../shared/avatar";
import { isBot } from "../../shared/bots";
import type { ChannelMention, MessageMention } from "../../shared/api";
import { extractMentions, requestedChannelMention } from "../../shared/mentions";
import { mentionParticipantReadSequence } from "../../shared/read-state";
import { isActiveMember } from "./auth";
import {
  checkConversationAccess,
  readConversationAudience,
  readConversationMembers,
} from "./conversation-access";
import { registerThreadParticipant } from "./read-state";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

/** Mentioned Members per multi-row Mention insert: one bind parameter each, plus three shared. */
const INSERT_BATCH_ROWS = 80;

type DirectoryUserRow = {
  id: string;
  handle: string;
  display_name: string;
};

/** One Member resolved from a direct `@handle` token in a Message body. */
export interface ResolvedMention {
  userId: string;
  handle: string;
  displayName: string;
}

/** Input for writing or reconciling one Message's Mention rows. */
export interface MessageMentionWriteContext {
  messageId: string;
  conversationId: string;
  body: string;
  /** ISO instant of the send or edit, used as the row creation time. */
  at: string;
}

/**
 * Resolves direct `@handle` candidates to active Members with
 * access to `conversationId`, in first-occurrence order. Handles are looked up
 * case-insensitively through their canonical lowercase form; access is checked
 * with the same helper that guards Message reads and writes, so private
 * Channels, DMs, and non-members follow the Conversation boundary exactly.
 */
function resolveMentions(
  sql: DomainSqlStorage,
  conversationId: string,
  handles: readonly string[],
): ResolvedMention[] {
  if (handles.length === 0) {
    return [];
  }

  const activeByHandle = new Map<string, DirectoryUserRow>();
  const rows = queryInBatches<DirectoryUserRow, string>(sql, handles, (placeholders, batch) => ({
    query: `SELECT u.id, u.handle, u.display_name
              FROM users u
              JOIN memberships m ON m.user_id = u.id
             WHERE u.handle IN (${placeholders}) AND m.status = 'active'`,
    params: batch,
  }));
  for (const row of rows) {
    activeByHandle.set(row.handle, row);
  }

  const resolved: ResolvedMention[] = [];
  for (const handle of handles) {
    const candidate = activeByHandle.get(handle);
    if (candidate === undefined) {
      continue;
    }
    if (checkConversationAccess(sql, conversationId, candidate.id).status !== "allowed") {
      continue;
    }
    resolved.push({
      userId: candidate.id,
      handle: candidate.handle,
      displayName: candidate.display_name,
    });
  }
  return resolved;
}

/** How a Message mentions a Member: by Handle, as part of the Channel, or both. */
interface MentionKind {
  readonly byHandle: boolean;
  readonly byChannel: boolean;
}

function insertMentionRows(
  sql: DomainSqlStorage,
  context: Pick<MessageMentionWriteContext, "messageId" | "conversationId" | "at">,
  userIds: readonly string[],
  { byHandle, byChannel }: MentionKind,
): void {
  // The Thread root and sequence are read from the Message row. A missing
  // Message reads as NULL, which the insert triggers reject.
  for (let start = 0; start < userIds.length; start += INSERT_BATCH_ROWS) {
    const batch = userIds.slice(start, start + INSERT_BATCH_ROWS);
    sql.exec(
      `INSERT INTO message_mentions (
         message_id, conversation_id, mentioned_user_id, created_at, root_message_id, sequence,
         by_handle, by_channel
       )
       SELECT t.message_id, t.conversation_id, v.column1, t.created_at,
              (SELECT root_message_id FROM messages WHERE id = t.message_id),
              (SELECT sequence FROM messages WHERE id = t.message_id),
              ${byHandle ? 1 : 0}, ${byChannel ? 1 : 0}
         FROM (SELECT ? AS message_id, ? AS conversation_id, ? AS created_at) t
         CROSS JOIN (VALUES ${batch.map(() => "(?)").join(", ")}) v`,
      context.messageId,
      context.conversationId,
      context.at,
      ...batch,
    );
  }
}

/**
 * The Members that a Channel-wide Mention alerts: everyone with access to the
 * Channel now except the author and the bots, and for `here` only those who are online.
 */
function resolveChannelMention(
  sql: DomainSqlStorage,
  conversationId: string,
  authorId: string,
  requested: ChannelMention | null,
  onlineUserIds: () => ReadonlySet<string>,
): string[] {
  if (
    requested === null ||
    readConversationAudience(sql, conversationId)?.kind !== "channel"
  ) {
    return [];
  }
  const members = [...readConversationMembers(sql, conversationId).withAccess].filter(
    (userId) => userId !== authorId && !isBot(userId),
  );
  if (requested === "channel") {
    return members;
  }
  const online = onlineUserIds();
  return members.filter((userId) => online.has(userId));
}

export interface NewMessageMentionContext extends MessageMentionWriteContext {
  authorId: string;
  /**
   * Who has Confab open right now, for `@here`. Null for a Message that can't
   * mention a whole Channel: a Reply or a DM.
   */
  onlineUserIds: (() => ReadonlySet<string>) | null;
}

/**
 * Resolves the Mentions in a new Message body and stores one row per Mentioned
 * Member inside the caller's transaction, and on the Message the Channel-wide
 * Mention if it alerts anyone. Empty bodies and bodies with no resolvable
 * Mentions write nothing.
 *
 * Returns the Members mentioned by Handle, so the send path can register
 * mention-based Thread participation. A Channel-wide Mention makes nobody a
 * participant: every Reply would alert the whole Channel.
 */
export function insertMentionsForBody(
  sql: DomainSqlStorage,
  context: NewMessageMentionContext,
): ResolvedMention[] {
  const tokens = extractMentions(context.body);
  const mentions = resolveMentions(sql, context.conversationId, tokens.handles);
  const requested = context.onlineUserIds === null ? null : requestedChannelMention(tokens);
  const byChannel = new Set(
    resolveChannelMention(
      sql,
      context.conversationId,
      context.authorId,
      requested,
      context.onlineUserIds ?? (() => new Set()),
    ),
  );
  const byHandle = mentions.map((mention) => mention.userId);
  const byHandleSet = new Set(byHandle);
  insertMentionRows(sql, context, byHandle.filter((userId) => !byChannel.has(userId)), {
    byHandle: true,
    byChannel: false,
  });
  insertMentionRows(sql, context, byHandle.filter((userId) => byChannel.has(userId)), {
    byHandle: true,
    byChannel: true,
  });
  insertMentionRows(sql, context, [...byChannel].filter((userId) => !byHandleSet.has(userId)), {
    byHandle: false,
    byChannel: true,
  });
  if (byChannel.size > 0) {
    sql.exec(
      "UPDATE messages SET channel_mention = ? WHERE id = ?",
      requested,
      context.messageId,
    );
  }
  return mentions;
}

/** What one edit changed about a Message's Mentions. */
export interface MentionReconciliationDelta {
  /** Members mentioned by Handle now who were not before. */
  addedUserIds: string[];
  /** Members no longer mentioned by Handle, or no longer mentioned at all. */
  removedUserIds: string[];
}

type StoredMentionRow = {
  mentioned_user_id: string;
  created_at: string;
  by_handle: number;
  by_channel: number;
};

/** Reads a Message's Mention rows ordered by User ID. */
function readMentionRowsForMessage(
  sql: DomainSqlStorage,
  messageId: string,
): StoredMentionRow[] {
  return sql
    .exec<StoredMentionRow>(
      `SELECT mentioned_user_id, created_at, by_handle, by_channel
         FROM message_mentions
        WHERE message_id = ?
        ORDER BY mentioned_user_id ASC`,
      messageId,
    )
    .toArray();
}

/**
 * Whether an edited body still holds the Channel-wide Mention the Message was
 * sent with. Clears it from the Message when it doesn't. An edit never adds one.
 */
function keepChannelMention(
  sql: DomainSqlStorage,
  messageId: string,
  channelMentions: ReadonlySet<ChannelMention>,
): boolean {
  const sent = sql
    .exec<{ channel_mention: ChannelMention | null }>(
      "SELECT channel_mention FROM messages WHERE id = ?",
      messageId,
    )
    .toArray()[0]?.channel_mention;
  if (sent === undefined || sent === null) {
    return false;
  }
  if (channelMentions.has(sent)) {
    return true;
  }
  sql.exec("UPDATE messages SET channel_mention = NULL WHERE id = ?", messageId);
  return false;
}

/**
 * Reconciles a Message's Mention rows after a body edit: removes the rows the
 * edited body no longer supports, inserts rows for newly resolved Members, and
 * keeps unchanged Mention rows (and their creation timestamps, so Mention
 * ordering and the "mention timestamp" stay stable across unrelated edits)
 * inside the same transaction. Adding, removing, or replacing Handles is
 * atomic, and access/deactivation changes are reflected on the next edit. An
 * edit can end a Channel-wide Mention but never starts one. Returns what
 * changed, so mention-based Thread participation and live Mention counts can
 * be reconciled.
 */
export function reconcileMentionsForBody(
  sql: DomainSqlStorage,
  context: MessageMentionWriteContext,
): MentionReconciliationDelta {
  const tokens = extractMentions(context.body);
  const mentioned = new Set(
    resolveMentions(sql, context.conversationId, tokens.handles).map(({ userId }) => userId),
  );
  const channelMentionKept = keepChannelMention(sql, context.messageId, tokens.channelMentions);
  const addedUserIds: string[] = [];
  const removedUserIds: string[] = [];
  const existing = new Set<string>();
  for (const row of readMentionRowsForMessage(sql, context.messageId)) {
    const userId = row.mentioned_user_id;
    existing.add(userId);
    const was: MentionKind = { byHandle: row.by_handle === 1, byChannel: row.by_channel === 1 };
    const now: MentionKind = {
      byHandle: mentioned.has(userId),
      byChannel: was.byChannel && channelMentionKept,
    };
    if (was.byHandle === now.byHandle && was.byChannel === now.byChannel) {
      continue;
    }
    sql.exec(
      "DELETE FROM message_mentions WHERE message_id = ? AND mentioned_user_id = ?",
      context.messageId,
      userId,
    );
    // A Member deactivated since can't get a new row.
    if (now.byHandle || (now.byChannel && isActiveMember(sql, userId))) {
      insertMentionRows(sql, { ...context, at: row.created_at }, [userId], now);
    }
    if (now.byHandle && !was.byHandle) {
      addedUserIds.push(userId);
    } else if (!now.byHandle) {
      removedUserIds.push(userId);
    }
  }
  const newUserIds = [...mentioned].filter((userId) => !existing.has(userId));
  insertMentionRows(sql, context, newUserIds, { byHandle: true, byChannel: false });
  return {
    addedUserIds: [...addedUserIds, ...newUserIds],
    removedUserIds,
  };
}

/**
 * Removes every Mention row owned by a Message being Tombstoned. Called from
 * `removeMessageRelations` in the same transaction that sets `deleted_at`, so a
 * Tombstone never exposes Mentions. Returns the Mentioned User IDs that were
 * removed so mention-based Thread participation and unread Mention counts can
 * be reconciled.
 */
export function removeMentionsForMessage(sql: DomainSqlStorage, messageId: string): string[] {
  const removedUserIds = readMentionRowsForMessage(sql, messageId).map(
    (row) => row.mentioned_user_id,
  );
  sql.exec("DELETE FROM message_mentions WHERE message_id = ?", messageId);
  sql.exec(
    "UPDATE messages SET channel_mention = NULL WHERE id = ? AND channel_mention IS NOT NULL",
    messageId,
  );
  return removedUserIds;
}

/** Everyone a Message mentions, by Handle or as part of the Channel. */
export function readMentionedUserIds(sql: DomainSqlStorage, messageId: string): Set<string> {
  return new Set(readMentionRowsForMessage(sql, messageId).map((row) => row.mentioned_user_id));
}

type MentionJoinRow = {
  message_id: string;
  user_id: string;
  handle: string;
  display_name: string;
  avatar_id: string | null;
};

function toMessageMention(row: MentionJoinRow): MessageMention {
  return {
    id: row.user_id,
    handle: row.handle,
    displayName: row.display_name,
    avatar: deriveAvatar(row.handle, row.display_name, row.avatar_id),
  };
}

/**
 * Reads the Mentions by Handle of a set of Messages in batched queries, keyed by
 * Message ID and ordered by Handle ascending then User ID. Rows for Tombstones
 * are absent (deletion clears them); callers still pass `[]` for Tombstones
 * explicitly. Batches stay below the SQLite bind-parameter cap.
 */
export function readMentionsByMessage(
  sql: DomainSqlStorage,
  messageIds: readonly string[],
): Map<string, MessageMention[]> {
  const mentionsByMessage = new Map<string, MessageMention[]>();
  const rows = queryInBatches<MentionJoinRow, string>(sql, messageIds, (placeholders, batch) => ({
    query: `SELECT mm.message_id, u.id AS user_id, u.handle, u.display_name, u.avatar_id
              FROM message_mentions mm
              JOIN users u ON u.id = mm.mentioned_user_id
             WHERE mm.message_id IN (${placeholders}) AND mm.by_handle = 1
             ORDER BY u.handle ASC, u.id ASC`,
    params: batch,
  }));
  for (const row of rows) {
    const list = mentionsByMessage.get(row.message_id) ?? [];
    list.push(toMessageMention(row));
    mentionsByMessage.set(row.message_id, list);
  }
  return mentionsByMessage;
}

interface RegisterMentionThreadParticipantsInput {
  rootMessageId: string;
  conversationId: string;
  /** Sequence of the Message containing the Mentions (root or Reply). */
  mentioningSequence: number;
  /** Mentioned User IDs (may include an existing participant or the author). */
  userIds: readonly string[];
  nowMs?: number;
}

/**
 * Registers mention-created Thread participants at the position immediately
 * before the mentioning Message. Existing participant rows are preserved
 * unchanged (including root/Reply authors and advanced Thread read positions).
 */
export function registerMentionThreadParticipants(
  sql: DomainSqlStorage,
  input: RegisterMentionThreadParticipantsInput,
): void {
  if (input.userIds.length === 0) {
    return;
  }
  const readSequence = mentionParticipantReadSequence(input.mentioningSequence);
  const nowMs = input.nowMs ?? Date.now();
  for (const userId of new Set(input.userIds)) {
    registerThreadParticipant(sql, {
      rootMessageId: input.rootMessageId,
      conversationId: input.conversationId,
      userId,
      source: "mention",
      readSequence,
      nowMs,
    });
  }
}

interface ReleaseMentionThreadParticipantsInput {
  rootMessageId: string;
  conversationId: string;
  /** Users whose Mentions were removed (or whose mentioning Message was deleted). */
  userIds: readonly string[];
}

function hasAuthoredMessageInThread(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageId: string,
  userId: string,
): boolean {
  // One arm per index (see `readThreadLatestSequence`): the root by primary
  // key, the author's Replies by the author timeline index.
  const row = sql
    .exec<{ present: number }>(
      `SELECT 1 AS present
         FROM messages
        WHERE id = ? AND conversation_id = ? AND author_id = ?
       UNION ALL
       SELECT 1
         FROM messages
        WHERE conversation_id = ? AND root_message_id = ? AND author_id = ?
       LIMIT 1`,
      rootMessageId,
      conversationId,
      userId,
      conversationId,
      rootMessageId,
      userId,
    )
    .toArray()[0];
  return row !== undefined;
}

function hasAnotherMentionInThread(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageId: string,
  userId: string,
): boolean {
  // One arm per index: the root by primary key, then each Reply in the Thread
  // by the timeline index, each checked against the Mention primary key.
  const row = sql
    .exec<{ present: number }>(
      `SELECT 1 AS present
         FROM messages m
         JOIN message_mentions mm ON mm.message_id = m.id
        WHERE m.id = ? AND m.conversation_id = ? AND m.deleted_at IS NULL
          AND mm.mentioned_user_id = ? AND mm.by_handle = 1
       UNION ALL
       SELECT 1
         FROM messages m
         JOIN message_mentions mm ON mm.message_id = m.id
        WHERE m.conversation_id = ? AND m.root_message_id = ? AND m.deleted_at IS NULL
          AND mm.mentioned_user_id = ? AND mm.by_handle = 1
       LIMIT 1`,
      rootMessageId,
      conversationId,
      userId,
      conversationId,
      rootMessageId,
      userId,
    )
    .toArray()[0];
  return row !== undefined;
}

/**
 * Releases mention-based participation for Users whose Mentions were removed
 * from one Message. A Member keeps their participant row when they authored a
 * Message in the Thread (root or Reply) or still have another live Mention
 * there; only mention-only rows are deleted. Root and Reply author rows are
 * never deleted because those Members authored a Message in the Thread.
 */
export function releaseMentionThreadParticipants(
  sql: DomainSqlStorage,
  input: ReleaseMentionThreadParticipantsInput,
): void {
  for (const userId of new Set(input.userIds)) {
    if (
      hasAuthoredMessageInThread(sql, input.conversationId, input.rootMessageId, userId) ||
      hasAnotherMentionInThread(sql, input.conversationId, input.rootMessageId, userId)
    ) {
      continue;
    }
    sql.exec(
      `DELETE FROM thread_participants
        WHERE root_message_id = ? AND user_id = ? AND source = 'mention'`,
      input.rootMessageId,
      userId,
    );
  }
}

interface ReconcileMentionThreadParticipationInput {
  rootMessageId: string;
  conversationId: string;
  messageId: string;
  /** Sequence of the edited Message (root or Reply). */
  sequence: number;
  addedUserIds: readonly string[];
  removedUserIds: readonly string[];
  nowMs?: number;
}

/**
 * Reconciles participation after a Message edit: releases removed Mentions
 * first, then registers newly added Mentions at the edited Message's position.
 * Unchanged Mentions are untouched, so surviving participants keep their
 * advanced read positions.
 */
export function reconcileMentionThreadParticipation(
  sql: DomainSqlStorage,
  input: ReconcileMentionThreadParticipationInput,
): void {
  releaseMentionThreadParticipants(sql, {
    rootMessageId: input.rootMessageId,
    conversationId: input.conversationId,
    userIds: input.removedUserIds,
  });
  registerMentionThreadParticipants(sql, {
    rootMessageId: input.rootMessageId,
    conversationId: input.conversationId,
    mentioningSequence: input.sequence,
    userIds: input.addedUserIds,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
}
