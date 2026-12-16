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
 *   in the SQL transaction. Reactions (ticket 14) and Mentions (ticket 16)
 *   delete their rows here too.
 * - `reconcileMessageRelations` is called after an edit overwrites the body.
 *   Ticket 16 reconciles Mention records from the new body here; edits keep no
 *   history, so there is nothing else to preserve. Attachments are immutable
 *   after claim and are never changed by an edit.
 *
 * This module is the single seam for those later tickets: no other Message
 * code needs to know which relation tables exist.
 */
import { removeMessageAttachments } from "./attachments";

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
 * bytes after commit and retry failures through the alarm. Mention and Reaction
 * cleanup is added by tickets 14 and 16 inside this hook.
 */
export function removeMessageRelations(
  sql: SqlStorage,
  context: MessageRelationContext,
): void {
  removeMessageAttachments(sql, { messageId: context.messageId, at: context.at });
}

/**
 * Reconciles relation rows after a Message body edit. Attachments are not
 * editable, so nothing changes here today; ticket 16 extends this hook to
 * replace structured Mention records from the edited body inside the same
 * transaction.
 */
export function reconcileMessageRelations(
  _sql: SqlStorage,
  _context: MessageRelationContext,
  _body: string,
): void {
  // Mention reconciliation arrives in ticket 16.
}
