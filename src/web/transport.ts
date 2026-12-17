/**
 * Shared Web transport-and-realtime port seam.
 *
 * Keeps presentation-free Web state modules (User identity projection, and in
 * Ticket 07 the Conversation, Thread, and Sidebar sync engine) decoupled from
 * browser `WebSocket` and `fetch` globals so production wires the live browser
 * adapters while Vitest runs deterministic tests against in-memory adapters.
 */
import type { RealtimeEvent } from "../shared/realtime";

export type RealtimeConnectionStatus = "connecting" | "open" | "reconnecting";

/** Narrow realtime subscription seam consumed by Web state stores. */
export interface WebRealtimePort {
  /** Subscribes to parsed server-pushed realtime events; returns an unsubscribe callback. */
  subscribe(listener: (event: RealtimeEvent) => void): () => void;
  /**
   * Subscribes to successful WebSocket reconnect notifications (never fired for
   * the initial connection); returns an unsubscribe callback.
   */
  onReconnect(listener: () => void): () => void;
}

/**
 * Top-level Web transport seam wrapping the realtime port. Designed so HTTP
 * Conversation, Thread, and Sidebar transport methods can be added alongside
 * `realtime` without changing existing consumers.
 */
export interface WebTransportPort {
  readonly realtime: WebRealtimePort;
}
