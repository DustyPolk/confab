import type { RealtimeEvent } from "../../src/shared/realtime";
import type { WebRealtimePort } from "../../src/web/transport";

export interface InMemoryRealtimePort extends WebRealtimePort {
  /** Dispatches a realtime event to all currently subscribed listeners. */
  emit(event: RealtimeEvent): void;
  /** Fires all registered reconnect listeners. */
  emitReconnect(): void;
  /** Current number of active event subscribers (for leak assertions). */
  eventListenerCount(): number;
  /** Current number of active reconnect subscribers (for leak assertions). */
  reconnectListenerCount(): number;
}

/**
 * Deterministic in-memory adapter for `WebRealtimePort`, shared by Vitest unit
 * tests for the User identity store and (in Ticket 07) the Conversation,
 * Thread, and Sidebar sync engine.
 */
export function createInMemoryRealtimePort(): InMemoryRealtimePort {
  const eventListeners = new Set<(event: RealtimeEvent) => void>();
  const reconnectListeners = new Set<() => void>();

  return {
    subscribe(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    onReconnect(listener) {
      reconnectListeners.add(listener);
      return () => {
        reconnectListeners.delete(listener);
      };
    },
    emit(event) {
      for (const listener of [...eventListeners]) {
        listener(event);
      }
    },
    emitReconnect() {
      for (const listener of [...reconnectListeners]) {
        listener();
      }
    },
    eventListenerCount() {
      return eventListeners.size;
    },
    reconnectListenerCount() {
      return reconnectListeners.size;
    },
  };
}
