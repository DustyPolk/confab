/**
 * Structured Message Mention persistence, reads, and mention-based Thread
 * participation lifecycle against the Workspace DO database.
 *
 * Rules enforced here:
 * - Mentions resolve only from direct `@handle` tokens found by the shared
 *   Markdown/mention parser (`extractMentionHandles`): tokens in code spans,
 *   fenced code, links, raw HTML tags, and escaped `@` are ignored, emails and
 *   other boundary violations never match, and reserved channel-wide words
 *   (`channel`, `here`, `everyone`) are never candidates even when a User owns
 *   that Handle;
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
import type { MessageMention } from "../../shared/api";
import { extractMentionHandles } from "../../shared/mentions";
import { mentionParticipantReadSequence } from "../../shared/read-state";
import { checkConversationAccess } from "./conversation-access";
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
 * Resolves the direct `@handle` candidates in `body` to active Members with
 * access to `conversationId`, in first-occurrence order. Handles are looked up
 * case-insensitively through their canonical lowercase form; access is checked
 * with the same helper that guards Message reads and writes, so private
 * Channels, DMs, and non-members follow the Conversation boundary exactly.
 */
function resolveMentionsForBody(
  sql: DomainSqlStorage,
  conversationId: string,
  body: string,
): ResolvedMention[] {
  const handles = extractMentionHandles(body);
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

function insertMentionRows(
  sql: DomainSqlStorage,
  context: Pick<MessageMentionWriteContext, "messageId" | "conversationId" | "at">,
  mentions: readonly ResolvedMention[],
): void {
  // The Thread root and sequence are read from the Message row. A missing
  // Message reads as NULL, which the insert triggers reject.
  for (let start = 0; start < mentions.length; start += INSERT_BATCH_ROWS) {
    const batch = mentions.slice(start, start + INSERT_BATCH_ROWS);
    sql.exec(
      `INSERT INTO message_mentions (
         message_id, conversation_id, mentioned_user_id, created_at, root_message_id, sequence
       )
       SELECT t.message_id, t.conversation_id, v.column1, t.created_at,
              (SELECT root_message_id FROM messages WHERE id = t.message_id),
              (SELECT sequence FROM messages WHERE id = t.message_id)
         FROM (SELECT ? AS message_id, ? AS conversation_id, ? AS created_at) t
         CROSS JOIN (VALUES ${batch.map(() => "(?)").join(", ")}) v`,
      context.messageId,
      context.conversationId,
      context.at,
      ...batch.map((mention) => mention.userId),
    );
  }
}

/**
 * Resolves direct `@handle` tokens in a new Message body and stores one Mention
 * row per resolved Member inside the caller's transaction. Empty bodies and
 * bodies with no resolvable Handles write nothing.
 *
 * Returns the resolved Mentions that were written so the send path can
 * register mention-based Thread participation from the same list.
 */
export function insertMentionsForBody(
  sql: DomainSqlStorage,
  context: MessageMentionWriteContext,
): ResolvedMention[] {
  const mentions = resolveMentionsForBody(sql, context.conversationId, context.body);
  insertMentionRows(sql, context, mentions);
  return mentions;
}

/** Mention rows added and removed by one edit reconciliation. */
export interface MentionReconciliationDelta {
  addedUserIds: string[];
  removedUserIds: string[];
}

/** Reads the Mentioned User IDs for one Message ordered by User ID. */
function readMentionUserIdsForMessage(sql: DomainSqlStorage, messageId: string): string[] {
  return sql
    .exec<{ mentioned_user_id: string }>(
      `SELECT mentioned_user_id
         FROM message_mentions
        WHERE message_id = ?
        ORDER BY mentioned_user_id ASC`,
      messageId,
    )
    .toArray()
    .map((row) => row.mentioned_user_id);
}

/**
 * Reconciles a Message's Mention rows after a body edit: removes every existing
 * row for the Message that the edited body no longer resolves, inserts rows
 * for newly resolved Members, and keeps unchanged Mention rows (and their
 * creation timestamps, so Mention ordering and the "mention timestamp" stay
 * stable across unrelated edits) inside the same transaction. Adding,
 * removing, or replacing Handles is atomic, and access/deactivation changes
 * are reflected on the next edit. Returns the User IDs added and removed so
 * mention-based Thread participation and live Mention counts can be
 * reconciled.
 */
export function reconcileMentionsForBody(
  sql: DomainSqlStorage,
  context: MessageMentionWriteContext,
): MentionReconciliationDelta {
  const mentions = resolveMentionsForBody(sql, context.conversationId, context.body);
  const existingUserIds = readMentionUserIdsForMessage(sql, context.messageId);
  const existing = new Set(existingUserIds);
  const next = new Set(mentions.map((mention) => mention.userId));
  const added = mentions.filter((mention) => !existing.has(mention.userId));
  const removedUserIds = existingUserIds.filter((userId) => !next.has(userId));
  for (const userId of removedUserIds) {
    sql.exec(
      "DELETE FROM message_mentions WHERE message_id = ? AND mentioned_user_id = ?",
      context.messageId,
      userId,
    );
  }
  insertMentionRows(sql, context, added);
  return {
    addedUserIds: added.map((mention) => mention.userId),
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
  const removedUserIds = readMentionUserIdsForMessage(sql, messageId);
  sql.exec("DELETE FROM message_mentions WHERE message_id = ?", messageId);
  return removedUserIds;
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
 * Reads structured Mentions for a set of Messages in batched queries, keyed by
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
             WHERE mm.message_id IN (${placeholders})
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
          AND mm.mentioned_user_id = ?
       UNION ALL
       SELECT 1
         FROM messages m
         JOIN message_mentions mm ON mm.message_id = m.id
        WHERE m.conversation_id = ? AND m.root_message_id = ? AND m.deleted_at IS NULL
          AND mm.mentioned_user_id = ?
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
