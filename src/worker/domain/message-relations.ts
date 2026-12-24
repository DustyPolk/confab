/**
 * Lifecycle hooks for Message relations that must change with edits and
 * Tombstones.
 *
 * Tickets 13 (Attachments), 14 (Reactions), and 16 (Mentions) add tables whose
 * rows belong to a Message. Both hooks run inside the same Workspace DO SQL
 * transaction as the Message write (`editMessage`/`deleteMessage`), so a
 * Message can never commit as a Tombstone while still exposing relation rows:
 *
 * - `removeMessageRelations` is called after the Message row is tombstoned
 *   (body cleared, `deleted_at` set). It removes Attachment metadata and queues
 *   the corresponding R2 object keys for deletion in the same transaction;
 *   the Workspace DO alarm deletes the bytes once the R2 delete grace has passed
 *   (so a backup still copying files finds them) and retries failed deletes,
 *   because object storage cannot participate in the SQL transaction. Reaction rows (ticket 14) and structured Mention
 *   rows (ticket 16) are deleted here too, so a Tombstone exposes neither.
 *   Ticket 17 also releases mention-created Thread participation for the
 *   removed Mentions (root/Reply authors and Members with another Mention in
 *   the Thread keep participating).
 * - `reconcileMessageRelations` is called after an edit overwrites the body.
 *   Mention records (ticket 16) are reconciled from the edited body inside the
 *   same transaction: handles added by the edit gain rows, removed handles lose
 *   them, unchanged Mentions keep their creation timestamps, and access changes
 *   are re-evaluated. Ticket 17 reconciles mention-based Thread participation
 *   from the added/removed Mention sets in the same transaction, and the delta
 *   is returned so callers can deliver live Mention-count and Thread updates to
 *   only the affected Members. Edits keep no history, so there is nothing else
 *   to preserve. Attachments are immutable after claim and are never changed by
 *   an edit.
 *
 * This module is the single seam for those later tickets: no other Message
 * code needs to know which relation tables exist.
 */
import { removeMessageAttachments } from "./attachments";
import { dropStaleLinkPreview } from "./link-previews";
import { deletePoll } from "./polls";
import {
  reconcileMentionsForBody,
  reconcileMentionThreadParticipation,
  releaseMentionThreadParticipants,
  removeMentionsForMessage,
  type MentionReconciliationDelta,
} from "./mentions";
import { removeMessageFromSearchIndex, updateMessageSearchIndex } from "./search-index";
import type { DomainSqlStorage } from "./sql-storage";

export interface MessageRelationContext {
  messageId: string;
  conversationId: string;
  /** The root this Message replies to, or null when it is a root Message. */
  rootMessageId: string | null;
  /** The Message's stable per-Conversation sequence (root or Reply). */
  sequence: number;
  /** ISO instant of the edit or Tombstone, used to timestamp cleanup queue rows. */
  at: string;
}

/** The Thread root for a Message: itself for roots, its root for Replies. */
function threadRootMessageId(context: Pick<MessageRelationContext, "messageId" | "rootMessageId">): string {
  return context.rootMessageId ?? context.messageId;
}

/**
 * Removes all relation rows owned by a Message that is being Tombstoned.
 *
 * Attachments are removed here together with the Message write; their R2 object
 * keys are queued for deletion in the same transaction; the DO alarm deletes the
 * bytes once the R2 delete grace has passed and retries failures. Reactions are
 * cleared here in the same transaction that sets `deleted_at` (before/alongside
 * the Tombstone), so a deleted Message never exposes stale Reactions and
 * `reaction.updated` never targets a Tombstone; the Reaction route also rejects
 * adds/removes for Tombstoned Messages (`409 message_deleted`). Mentions
 * (ticket 16) add their cleanup here as well, and ticket 17 releases
 * mention-created Thread participation for the removed Mentions. Returns the
 * Mentioned User IDs whose Mentions were removed so the caller can update their
 * Conversation and Thread unread state.
 */
export interface RemovedMessageRelations {
  /** Mentioned User IDs whose Mentions were removed with the Tombstone. */
  removedMentionUserIds: string[];
  /**
   * Remaining Pin count in the Conversation when the Tombstoned Message was
   * pinned and automatically unpinned in the same transaction; null when the
   * Message was not pinned.
   */
  unpinnedPinCount: number | null;
}

export function removeMessageRelations(
  sql: DomainSqlStorage,
  context: MessageRelationContext,
): RemovedMessageRelations {
  removeMessageAttachments(sql, { messageId: context.messageId, at: context.at });
  dropStaleLinkPreview(sql, { messageId: context.messageId, body: null, at: context.at });
  removeMessageFromSearchIndex(sql, context.messageId);
  // Reaction rows are keyed by Message; deleting them here leaves the
  // Tombstone content-free and inert for Reactions. `messages.reactions_version`
  // is intentionally left at its last value: a Tombstone is terminal and
  // exposes `reactions: []`.
  sql.exec("DELETE FROM message_reactions WHERE message_id = ?", context.messageId);
  deletePoll(sql, context.messageId);
  // Members' private Later lists. Nothing here says whose, or that there was one.
  sql.exec("DELETE FROM later_entries WHERE message_id = ?", context.messageId);
  // Conversation Pin rows are removed atomically in the same transaction so a
  // Tombstone never lingers in the Pins list and callers can broadcast
  // `pin.updated` alongside `message.deleted`.
  const wasPinned =
    sql
      .exec<{ present: number }>(
        "SELECT 1 AS present FROM conversation_pins WHERE conversation_id = ? AND message_id = ?",
        context.conversationId,
        context.messageId,
      )
      .toArray().length > 0;
  let unpinnedPinCount: number | null = null;
  if (wasPinned) {
    sql.exec(
      "DELETE FROM conversation_pins WHERE conversation_id = ? AND message_id = ?",
      context.conversationId,
      context.messageId,
    );
    const countRow = sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM conversation_pins WHERE conversation_id = ?",
        context.conversationId,
      )
      .one();
    unpinnedPinCount = Number(countRow.count);
  }
  // Mention rows are deleted in the same transaction so a Tombstone exposes no
  // Mentions to reads, Thread views, or realtime events.
  const removedMentionUserIds = removeMentionsForMessage(sql, context.messageId);
  releaseMentionThreadParticipants(sql, {
    rootMessageId: threadRootMessageId(context),
    conversationId: context.conversationId,
    userIds: removedMentionUserIds,
  });
  return { removedMentionUserIds, unpinnedPinCount };
}

/**
 * Reconciles relation rows after a Message body edit. Attachments are not
 * editable, so only the Link preview, structured Mention records, and the Thread
 * participation they create change. Removed Mentions release mention-only participants,
 * added Mentions register participants immediately before this Message, and
 * unchanged participants keep their advanced read positions. Returns the
 * added/removed Mentioned User IDs for live delivery.
 */
export function reconcileMessageRelations(
  sql: DomainSqlStorage,
  context: MessageRelationContext,
  body: string,
): MentionReconciliationDelta {
  dropStaleLinkPreview(sql, { messageId: context.messageId, body, at: context.at });
  updateMessageSearchIndex(sql, {
    messageId: context.messageId,
    conversationId: context.conversationId,
    body,
  });
  const delta = reconcileMentionsForBody(sql, {
    messageId: context.messageId,
    conversationId: context.conversationId,
    body,
    at: context.at,
  });
  reconcileMentionThreadParticipation(sql, {
    rootMessageId: threadRootMessageId(context),
    conversationId: context.conversationId,
    messageId: context.messageId,
    sequence: context.sequence,
    addedUserIds: delta.addedUserIds,
    removedUserIds: delta.removedUserIds,
  });
  return delta;
}
