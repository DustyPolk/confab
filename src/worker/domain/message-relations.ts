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
 *   ticket 13's R2 byte cleanup runs immediately after commit and retries failed
 *   deletes via the Workspace DO alarm because object storage cannot participate
 *   in the SQL transaction. Reaction rows (ticket 14) and structured Mention
 *   rows (ticket 16) are deleted here too, so a Tombstone exposes neither.
 * - `reconcileMessageRelations` is called after an edit overwrites the body.
 *   Mention records (ticket 16) are replaced from the edited body inside the
 *   same transaction: handles added by the edit gain rows, removed handles lose
 *   them, and access changes are re-evaluated. Edits keep no history, so there
 *   is nothing else to preserve. Attachments are immutable after claim and are
 *   never changed by an edit.
 *
 * This module is the single seam for those later tickets: no other Message
 * code needs to know which relation tables exist.
 */
import { removeMessageAttachments } from "./attachments";
import {
  reconcileMentionsForBody,
  removeMentionsForMessage,
} from "./mentions";

export interface MessageRelationContext {
  messageId: string;
  conversationId: string;
  /** The root this Message replies to, or null when it is a root Message. */
  rootMessageId: string | null;
  /** ISO instant of the edit or Tombstone, used to timestamp cleanup queue rows. */
  at: string;
}

/**
 * Removes all relation rows owned by a Message that is being Tombstoned.
 *
 * Attachments are removed here together with the Message write; their R2 object
 * keys are queued for deletion in the same transaction so the DO can delete the
 * bytes after commit and retry failures through the alarm. Reactions are
 * cleared here in the same transaction that sets `deleted_at` (before/alongside
 * the Tombstone), so a deleted Message never exposes stale Reactions and
 * `reaction.updated` never targets a Tombstone; the Reaction route also rejects
 * adds/removes for Tombstoned Messages (`409 message_deleted`). Mentions
 * (ticket 16) add their cleanup here as well.
 */
export function removeMessageRelations(
  sql: SqlStorage,
  context: MessageRelationContext,
): void {
  removeMessageAttachments(sql, { messageId: context.messageId, at: context.at });
  // Reaction rows are keyed by Message; deleting them here leaves the
  // Tombstone content-free and inert for Reactions. `messages.reactions_version`
  // is intentionally left at its last value: a Tombstone is terminal and
  // exposes `reactions: []`.
  sql.exec("DELETE FROM message_reactions WHERE message_id = ?", context.messageId);
  // Mention rows are deleted in the same transaction so a Tombstone exposes no
  // Mentions to reads, Thread views, or realtime events.
  removeMentionsForMessage(sql, context.messageId);
}

/**
 * Reconciles relation rows after a Message body edit. Attachments are not
 * editable, so only structured Mention records change: every row for the
 * Message is replaced from the edited body inside the caller's transaction.
 */
export function reconcileMessageRelations(
  sql: SqlStorage,
  context: MessageRelationContext,
  body: string,
): void {
  reconcileMentionsForBody(sql, {
    messageId: context.messageId,
    conversationId: context.conversationId,
    body,
    at: context.at,
  });
}
