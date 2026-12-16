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
 *   (body cleared, `deleted_at` set). Tickets 13/14/16 delete Attachment,
 *   Reaction, and Mention metadata rows here; ticket 13's R2 byte cleanup must
 *   follow the spec's pending-cleanup/alarm pattern because object storage
 *   cannot participate in the SQL transaction. Tombstones are already inert at
 *   the API layer before those rows exist, and later tickets must also reject
 *   new Reactions/Attachments for Tombstoned Messages at mutation time.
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
 * No relation tables exist yet: Attachments arrive in ticket 13, Reactions in
 * ticket 14, and Mentions in ticket 16. Each ticket extends this hook with its
 * cleanup inside the Tombstone transaction.
 */
export function removeMessageRelations(
  _sql: SqlStorage,
  _context: MessageRelationContext,
): void {
  // Intentionally empty until tickets 13/14/16 add relation tables.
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
