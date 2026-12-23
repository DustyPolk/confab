/**
 * Pure Mentions-view state helpers shared by `MentionsPage` and unit tests.
 *
 * The Mentions list is server-ordered and server-derived: `unread` comes from
 * Conversation read positions for root Mentions and Thread participant read
 * positions for Reply Mentions. Live `read-state.updated` events (including the
 * combined event emitted when reading a Thread also clears Reply Mention unread
 * from the Conversation count) can therefore be applied in place without
 * refetching. A Mention also becomes unread again, when the Member marks it or
 * something before it unread.
 */
import type { ConversationReadState, MentionItem, ThreadReadState } from "../shared/api";

export interface MentionReadStateUpdate {
  conversationReadState: ConversationReadState | null;
  threadReadState: ThreadReadState | null;
}

/**
 * Applies one read-state update to loaded Mention items:
 * - a root Mention of the Conversation is unread when its Message comes after
 *   `readSequence` of the Conversation read state;
 * - a Reply Mention of the Thread is unread when its Message comes after
 *   `readSequence` of the Thread read state (a non-participant state says nothing);
 * - unrelated items are untouched.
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
    const state =
      item.message.rootMessageId === null
        ? conversationReadState?.conversationId === item.conversation.id
          ? conversationReadState
          : null
        : threadReadState !== null && threadReadState.rootMessageId === item.thread?.rootMessageId
          ? threadReadState
          : null;
    if (state === null || state.readSequence === null) {
      return item;
    }
    const unread = item.message.sequence > state.readSequence;
    if (unread === item.unread) {
      return item;
    }
    changed = true;
    return { ...item, unread };
  });
  return changed ? next : items;
}
