/**
 * Structured Message Mention persistence and reads against the Workspace DO
 * database.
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
 * - resolution, insertion, edit reconciliation, and Tombstone cleanup run inside
 *   the same DO transaction as the Message write, so a Message can never commit
 *   with stale or partial Mention records;
 * - edit reconciliation preserves unchanged Mention rows (and their creation
 *   timestamps, which order the Mentions view and act as the "mention
 *   timestamp") while adding/removing only the changed rows, and returns the
 *   added/removed User IDs so mention-based Thread participation can be
 *   reconciled atomically;
 * - Mention rows are retained if a Member later loses access or is deactivated,
 *   because resolves happen at write time; read views (tickets 15/17) must
 *   re-check current access when exposing Mentions and unread state.
 */
import { deriveAvatar } from "../../shared/avatar";
import type { MessageMention } from "../../shared/api";
import { extractMentionHandles } from "../../shared/mentions";
import { checkConversationAccess } from "./conversation-access";

/** Bound on SQLite bind parameters per statement (the DO limit is 100). */
const PARAMETER_BATCH_SIZE = 50;
/** Rows per multi-row Mention insert: 4 bind parameters each, 80 total. */
const INSERT_BATCH_ROWS = 20;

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
export function resolveMentionsForBody(
  sql: SqlStorage,
  conversationId: string,
  body: string,
): ResolvedMention[] {
  const handles = extractMentionHandles(body);
  if (handles.length === 0) {
    return [];
  }

  const activeByHandle = new Map<string, DirectoryUserRow>();
  for (let start = 0; start < handles.length; start += PARAMETER_BATCH_SIZE) {
    const batch = handles.slice(start, start + PARAMETER_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = sql
      .exec<DirectoryUserRow>(
        `SELECT u.id, u.handle, u.display_name
           FROM users u
           JOIN memberships m ON m.user_id = u.id
          WHERE u.handle IN (${placeholders}) AND m.status = 'active'`,
        ...batch,
      )
      .toArray();
    for (const row of rows) {
      activeByHandle.set(row.handle, row);
    }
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
  sql: SqlStorage,
  context: Pick<MessageMentionWriteContext, "messageId" | "conversationId" | "at">,
  mentions: readonly ResolvedMention[],
): void {
  for (let start = 0; start < mentions.length; start += INSERT_BATCH_ROWS) {
    const batch = mentions.slice(start, start + INSERT_BATCH_ROWS);
    const placeholders = batch.map(() => "(?, ?, ?, ?)").join(", ");
    const parameters: string[] = [];
    for (const mention of batch) {
      parameters.push(context.messageId, context.conversationId, mention.userId, context.at);
    }
    sql.exec(
      `INSERT INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at)
       VALUES ${placeholders}`,
      ...parameters,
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
  sql: SqlStorage,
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
export function readMentionUserIdsForMessage(sql: SqlStorage, messageId: string): string[] {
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
  sql: SqlStorage,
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
export function removeMentionsForMessage(sql: SqlStorage, messageId: string): string[] {
  const removedUserIds = readMentionUserIdsForMessage(sql, messageId);
  sql.exec("DELETE FROM message_mentions WHERE message_id = ?", messageId);
  return removedUserIds;
}

type MentionJoinRow = {
  message_id: string;
  user_id: string;
  handle: string;
  display_name: string;
};

function toMessageMention(row: MentionJoinRow): MessageMention {
  return {
    id: row.user_id,
    handle: row.handle,
    displayName: row.display_name,
    avatar: deriveAvatar(row.handle, row.display_name),
  };
}

/**
 * Reads structured Mentions for a set of Messages in batched queries, keyed by
 * Message ID and ordered by Handle ascending then User ID. Rows for Tombstones
 * are absent (deletion clears them); callers still pass `[]` for Tombstones
 * explicitly. Batches stay below the SQLite bind-parameter cap.
 */
export function readMentionsByMessage(
  sql: SqlStorage,
  messageIds: readonly string[],
): Map<string, MessageMention[]> {
  const mentionsByMessage = new Map<string, MessageMention[]>();
  const uniqueIds = [...new Set(messageIds)];
  if (uniqueIds.length === 0) {
    return mentionsByMessage;
  }
  for (let start = 0; start < uniqueIds.length; start += PARAMETER_BATCH_SIZE) {
    const batch = uniqueIds.slice(start, start + PARAMETER_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = sql
      .exec<MentionJoinRow>(
        `SELECT mm.message_id, u.id AS user_id, u.handle, u.display_name
           FROM message_mentions mm
           JOIN users u ON u.id = mm.mentioned_user_id
          WHERE mm.message_id IN (${placeholders})
          ORDER BY u.handle ASC, u.id ASC`,
        ...batch,
      )
      .toArray();
    for (const row of rows) {
      const list = mentionsByMessage.get(row.message_id) ?? [];
      list.push(toMessageMention(row));
      mentionsByMessage.set(row.message_id, list);
    }
  }
  return mentionsByMessage;
}

/**
 * Reads one live Message's structured Mentions ordered by Handle ascending.
 * Used for single-Message reads and realtime payloads.
 */
export function readMentionsForMessage(sql: SqlStorage, messageId: string): MessageMention[] {
  return readMentionsByMessage(sql, [messageId]).get(messageId) ?? [];
}
