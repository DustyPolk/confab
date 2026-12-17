/**
 * Pure Mentions-view state helpers shared by `MentionsPage` and unit tests.
 *
 * The Mentions list is server-ordered and server-derived: `unread` comes from
 * Conversation read positions for root Mentions and Thread participant read
 * positions for Reply Mentions. Live `read-state.updated` events (including the
 * combined event emitted when reading a Thread also clears Reply Mention unread
 * from the Conversation count) can therefore be applied in place without
 * refetching: a Mention only ever flips from unread to read as read positions
 * advance, never the other way.
 */
import type { ConversationReadState, MentionItem, ThreadReadState } from "../shared/api";

export interface MentionReadStateUpdate {
  conversationReadState: ConversationReadState | null;
  threadReadState: ThreadReadState | null;
}

/**
 * Applies one read-state update to loaded Mention items:
 * - a root Mention becomes read when its Conversation matches the Conversation
 *   read state and its Message sequence is at or before `readSequence`;
 * - a Reply Mention becomes read when its Thread root matches a participant
 *   Thread read state and its Message sequence is at or before `readSequence`
 *   (a non-participant state marks nothing read);
 * - read Mentions never become unread, and unrelated items are untouched.
 *
 * Returns the input array unchanged when nothing changed, so callers can skip
 * state updates.
 */
export function applyReadStateToMentionItems(
  items: readonly MentionItem[],
  update: MentionReadStateUpdate,
): readonly MentionItem[] {
  const { conversationReadState, threadReadState } = update;
  if (conversationReadState === null && threadReadState === null) {
    return items;
  }
  let changed = false;
  const next = items.map((item) => {
    if (!item.unread) {
      return item;
    }
    let nowRead = false;
    if (
      conversationReadState !== null &&
      item.message.rootMessageId === null &&
      item.conversation.id === conversationReadState.conversationId &&
      item.message.sequence <= conversationReadState.readSequence
    ) {
      nowRead = true;
    }
    if (
      threadReadState !== null &&
      threadReadState.participant &&
      threadReadState.readSequence !== null &&
      item.thread !== null &&
      item.thread.rootMessageId === threadReadState.rootMessageId &&
      item.message.sequence <= threadReadState.readSequence
    ) {
      nowRead = true;
    }
    if (!nowRead) {
      return item;
    }
    changed = true;
    return { ...item, unread: false };
  });
  return changed ? next : items;
}
