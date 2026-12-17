/**
 * Mention-based Thread participation lifecycle against the Workspace DO
 * database.
 *
 * A Member mentioned by a direct structured Mention in a Thread root or Reply
 * becomes a Thread participant. Callers run every function inside the same DO
 * transaction as the Message write, so Mention rows and participation rows can
 * never commit out of sync:
 *
 * - `registerMentionThreadParticipants` is called after a root or Reply send
 *   and after an edit adds Mentions. It initializes a new participant's Thread
 *   read position immediately before the mentioning Message
 *   (`mentionParticipantReadSequence`), so that the mentioning Message and
 *   later Replies are unread while earlier Replies are not newly unread.
 *   Existing participants (root authors, Reply authors, earlier mention-created
 *   participants, or an advanced read position) are never moved backward.
 * - `releaseMentionThreadParticipants` is called after an edit removes Mentions
 *   or a Message is Tombstoned. It deletes a participant row only when all of
 *   the following hold: the row was created by a Mention (`source: "mention"`),
 *   the Member has no remaining live Mention anywhere in that Thread, and the
 *   Member never authored a Message in that Thread (root or Reply, including a
 *   Tombstone). Root and Reply authors and Members with another Mention in the
 *   Thread therefore keep their participation and advanced read position.
 * - A Member who loses mention-only participation and is mentioned again later
 *   as a new participant is initialized again at the new mentioning Message.
 *
 * `reconcileMentionThreadParticipation` composes the two operations for an
 * edit: removed Mentions are released first, then current/new Mentions are
 * registered. The caller supplies the edit's added/removed User IDs.
 */
import { mentionParticipantReadSequence } from "../../shared/read-state";
import { registerThreadParticipant } from "./read-state";

export interface RegisterMentionThreadParticipantsInput {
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
  sql: SqlStorage,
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

export interface ReleaseMentionThreadParticipantsInput {
  rootMessageId: string;
  conversationId: string;
  /** Users whose Mentions were removed (or whose mentioning Message was deleted). */
  userIds: readonly string[];
}

function hasAuthoredMessageInThread(
  sql: SqlStorage,
  conversationId: string,
  rootMessageId: string,
  userId: string,
): boolean {
  const row = sql
    .exec<{ present: number }>(
      `SELECT 1 AS present
         FROM messages
        WHERE conversation_id = ?
          AND (id = ? OR root_message_id = ?)
          AND author_id = ?
        LIMIT 1`,
      conversationId,
      rootMessageId,
      rootMessageId,
      userId,
    )
    .toArray()[0];
  return row !== undefined;
}

function hasAnotherMentionInThread(
  sql: SqlStorage,
  conversationId: string,
  rootMessageId: string,
  userId: string,
): boolean {
  const row = sql
    .exec<{ present: number }>(
      `SELECT 1 AS present
         FROM message_mentions mm
         JOIN messages m ON m.id = mm.message_id
        WHERE mm.mentioned_user_id = ?
          AND m.conversation_id = ?
          AND (m.id = ? OR m.root_message_id = ?)
          AND m.deleted_at IS NULL
        LIMIT 1`,
      userId,
      conversationId,
      rootMessageId,
      rootMessageId,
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
  sql: SqlStorage,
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

export interface ReconcileMentionThreadParticipationInput {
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
  sql: SqlStorage,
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
