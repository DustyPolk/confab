import {
  parseRealtimeEvent,
  type RealtimeEvent,
  type RealtimeEventType,
} from "../../src/shared/realtime";
import type { RunningApp } from "./app";
import type { HttpClient } from "./http";
import { connectWebSocket, type AppWebSocket, type WaitForMessageOptions, type WsConnectOptions } from "./ws";

export type RealtimeEventOfType<T extends RealtimeEventType> = Extract<RealtimeEvent, { type: T }>;

/**
 * Opens one authenticated realtime WebSocket for a signed-in client's cookie
 * jar against the running app. Resolves once the upgrade succeeds.
 */
export function connectRealtime(
  app: RunningApp,
  client: HttpClient,
  options: Omit<WsConnectOptions, "jar"> = {},
): Promise<AppWebSocket> {
  return connectWebSocket(app.baseUrl, "/ws", { ...options, jar: client.jar });
}

/**
 * Waits for a realtime event of one type, optionally narrowed by a predicate.
 * Already-buffered events are searched first, so events that arrived before the
 * wait are never missed.
 */
export function waitForRealtimeEvent<T extends RealtimeEventType>(
  socket: AppWebSocket,
  type: T,
  predicate: (event: RealtimeEventOfType<T>) => boolean = () => true,
  options: WaitForMessageOptions = {},
): Promise<RealtimeEventOfType<T>> {
  return socket.waitForMessage<RealtimeEventOfType<T>>((message) => {
    const event = parseRealtimeEvent(message);
    if (event === null || event.type !== type) {
      return false;
    }
    return predicate(event as RealtimeEventOfType<T>);
  }, { description: options.description ?? `a ${type} event`, ...options });
}

/** All valid realtime events of one type received so far on a socket, in arrival order. */
export function realtimeEventsOfType<T extends RealtimeEventType>(
  socket: AppWebSocket,
  type: T,
): RealtimeEventOfType<T>[] {
  const events: RealtimeEventOfType<T>[] = [];
  for (const message of socket.messages) {
    const event = parseRealtimeEvent(message);
    if (event !== null && event.type === type) {
      events.push(event as RealtimeEventOfType<T>);
    }
  }
  return events;
}

/** All valid realtime events received so far on a socket, in arrival order. */
export function realtimeEvents(socket: AppWebSocket): RealtimeEvent[] {
  const events: RealtimeEvent[] = [];
  for (const message of socket.messages) {
    const event = parseRealtimeEvent(message);
    if (event !== null) {
      events.push(event);
    }
  }
  return events;
}

/**
 * Waits until a socket has observed a server `session.revoked` notice for the
 * given reason. Consumers that also want the close frame await `socket.closed`.
 */
export function waitForSessionRevoked(
  socket: AppWebSocket,
  reason?: "session_revoked" | "membership_deactivated",
  options: WaitForMessageOptions = {},
): Promise<RealtimeEventOfType<"session.revoked">> {
  return waitForRealtimeEvent(
    socket,
    "session.revoked",
    (event) => reason === undefined || event.payload.reason === reason,
    { description: options.description ?? "a session.revoked notice", ...options },
  );
}
