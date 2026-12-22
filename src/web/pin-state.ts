/** Pure state rules for a Conversation's Pins: folding events in. */
import type { ConversationPin } from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";

export function withoutPin(
  pins: readonly ConversationPin[],
  messageId: string,
): readonly ConversationPin[] {
  return pins.some((pin) => pin.message.id === messageId)
    ? pins.filter((pin) => pin.message.id !== messageId)
    : pins;
}

/**
 * A Conversation's Pins after an event. A new Pin is not in its event, so it
 * takes a refresh to show it.
 */
export function applyPinEvent(
  pins: readonly ConversationPin[],
  conversationId: string,
  event: RealtimeEvent,
): readonly ConversationPin[] {
  switch (event.type) {
    case "pin.updated":
      return event.payload.conversationId === conversationId && event.payload.action === "unpinned"
        ? withoutPin(pins, event.payload.messageId)
        : pins;
    case "message.deleted":
      return event.payload.conversationId === conversationId
        ? withoutPin(pins, event.payload.message.id)
        : pins;
    case "message.updated": {
      const { message } = event.payload;
      return event.payload.conversationId === conversationId &&
        pins.some((pin) => pin.message.id === message.id)
        ? pins.map((pin) => (pin.message.id === message.id ? { ...pin, message } : pin))
        : pins;
    }
    default:
      return pins;
  }
}
