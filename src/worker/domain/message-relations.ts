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
 *   (body cleared, `deleted_at` set). Ticket 14 deletes the Message's Reaction
 *   rows here (before/alongside the Tombstone), so a deleted Message never
 *   exposes stale Reactions and `reaction.updated` never targets a Tombstone.
 *   Tickets 13/16 delete Attachment and Mention metadata rows here; ticket
 *   13's R2 byte cleanup must follow the spec's pending-cleanup/alarm pattern
 *   because object storage cannot participate in the SQL transaction.
 *   Tombstones are already inert at the API layer, and the Reaction route
 *   rejects adds/removes for Tombstoned Messages (`409 message_deleted`).
 * - `reconcileMessageRelations` is called after an edit overwrites the body.
 *   Ticket 16 reconciles Mention records from the new body here; edits keep no
 *   history, so there is nothing else to preserve.
 *
 * This module is the single seam for those later tickets: no other Message
 * code needs to know which relation tables exist.
 */
export interface MessageRelationContext {
  messageId: string;
  conversationId: string;
  /** The root this Message replies to, or null when it is a root Message. */
  rootMessageId: string | null;
}

/**
 * Removes all relation rows owned by a Message that is being Tombstoned.
 *
 * Reactions are cleared here in the same transaction that sets `deleted_at`.
 * Attachments (ticket 13) and Mentions (ticket 16) extend this hook with their
 * cleanup inside the same Tombstone transaction.
 */
export function removeMessageRelations(
  sql: SqlStorage,
  context: MessageRelationContext,
): void {
  // Reaction rows are keyed by Message; deleting them here leaves the
  // Tombstone content-free and inert for Reactions. `messages.reactions_version`
  // is intentionally left at its last value: a Tombstone is terminal and
  // exposes `reactions: []`.
  sql.exec("DELETE FROM message_reactions WHERE message_id = ?", context.messageId);
}

/**
 * Reconciles relation rows after a Message body edit. No relation tables exist
 * yet; ticket 16 extends this hook to replace structured Mention records from
 * the edited body inside the same transaction.
 */
export function reconcileMessageRelations(
  _sql: SqlStorage,
  _context: MessageRelationContext,
  _body: string,
): void {
  // Intentionally empty until ticket 16 adds Mention records.
}
