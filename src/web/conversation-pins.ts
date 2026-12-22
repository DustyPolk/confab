/** The live Pins of one Conversation, free of React. */
import type { ConversationPin } from "../shared/api";
import { createLiveResource, type AccessEndHandlers, type LiveResourceStore } from "./live-resource";
import { applyPinEvent } from "./pin-state";
import type { WebRealtimePort } from "./transport";

export type ConversationPinsStore = LiveResourceStore<readonly ConversationPin[]>;

export function createConversationPinsStore(
  options: AccessEndHandlers & {
    realtime: WebRealtimePort;
    conversationId: string;
    load: (signal: AbortSignal) => Promise<readonly ConversationPin[]>;
  },
): ConversationPinsStore {
  const { conversationId, ...rest } = options;
  return createLiveResource<readonly ConversationPin[]>({
    ...rest,
    keepContent: true,
    applyEvent: (pins, event) => applyPinEvent(pins, conversationId, event),
    // The event says that a Pin was added, but does not carry it.
    needsRefresh: (event) =>
      event.type === "pin.updated" &&
      event.payload.conversationId === conversationId &&
      event.payload.action === "pinned",
  });
}
