/**
 * Presentation-free Member Presence projection store.
 *
 * Folds server-pushed `presence.snapshot`, `presence.updated`, and `presence.changed` realtime
 * events into an immutable set of currently online active Member IDs. On
 * reconnect, the fresh `presence.snapshot` replaces any prior online set
 * atomically; on sign-out or User switch, all Presence state clears cleanly.
 */
import type { PresenceStatus, RealtimeEvent } from "../shared/realtime";
import type { WebRealtimePort } from "./transport";

/** Immutable Presence snapshot exposed to views via `useSyncExternalStore` or direct reads. */
export interface PresenceProjection {
  readonly version: number;
  readonly onlineUserIds: ReadonlySet<string>;
  isOnline(userId: string): boolean;
  statusOf(userId: string): PresenceStatus;
}

export interface CreatePresenceStoreOptions {
  realtime: WebRealtimePort;
  /** Optional initial signed-in User ID. */
  initialUserId?: string | null;
  /**
   * When true, defers subscribing to `realtime` until `connect()` is called.
   * Useful inside React StrictMode effects where mount/cleanup can run twice.
   */
  deferConnect?: boolean;
}

export interface PresenceStore {
  /** Subscribes to snapshot changes; returns an unsubscribe callback. */
  subscribe(listener: () => void): () => void;
  /** Returns the current immutable Presence projection snapshot. */
  getSnapshot(): PresenceProjection;
  /**
   * Synchronizes the signed-in User ID from session state. Clears Presence
   * state on sign-out (`null`) or User switch; preserves state when the same
   * User refreshes their rolling session.
   */
  syncSession(userId: string | null): void;
  /** Clears all online Member IDs immediately. */
  clear(): void;
  /** Attaches to the realtime port (idempotent). */
  connect(): void;
  /** Detaches from the realtime port and stops processing future events. */
  dispose(): void;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const id of left) {
    if (!right.has(id)) {
      return false;
    }
  }
  return true;
}

function buildProjection(
  version: number,
  onlineUserIds: ReadonlySet<string>,
): PresenceProjection {
  return {
    version,
    onlineUserIds,
    isOnline(userId: string): boolean {
      return onlineUserIds.has(userId);
    },
    statusOf(userId: string): PresenceStatus {
      return onlineUserIds.has(userId) ? "online" : "offline";
    },
  };
}

/** Fallback projection with nobody online. */
export const EMPTY_PRESENCE_PROJECTION: PresenceProjection = buildProjection(0, new Set());

export function createPresenceStore(options: CreatePresenceStoreOptions): PresenceStore {
  const { realtime } = options;
  let currentUserId: string | null = options.initialUserId ?? null;
  let onlineUserIds = new Set<string>();
  let version = 0;
  let snapshot: PresenceProjection = EMPTY_PRESENCE_PROJECTION;
  const listeners = new Set<() => void>();
  let unsubscribeEvents: (() => void) | null = null;

  function publishSnapshot(): void {
    version += 1;
    snapshot = buildProjection(version, new Set(onlineUserIds));
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function clear(): void {
    if (onlineUserIds.size === 0) {
      return;
    }
    onlineUserIds = new Set();
    publishSnapshot();
  }

  function handleRealtimeEvent(event: RealtimeEvent): void {
    if (event.type === "presence.snapshot") {
      const next = new Set(event.payload.onlineUserIds);
      if (sameStringSet(onlineUserIds, next)) {
        return;
      }
      onlineUserIds = next;
      publishSnapshot();
      return;
    }
    if (event.type === "presence.updated") {
      const { userId, status } = event.payload;
      if (status === "online") {
        if (onlineUserIds.has(userId)) {
          return;
        }
        onlineUserIds.add(userId);
        publishSnapshot();
        return;
      }
      if (!onlineUserIds.has(userId)) {
        return;
      }
      onlineUserIds.delete(userId);
      publishSnapshot();
      return;
    }
    if (event.type === "presence.changed") {
      const next = new Set(onlineUserIds);
      for (const userId of event.payload.online) {
        next.add(userId);
      }
      for (const userId of event.payload.offline) {
        next.delete(userId);
      }
      if (!sameStringSet(onlineUserIds, next)) {
        onlineUserIds = next;
        publishSnapshot();
      }
    }
  }

  function syncSession(userId: string | null): void {
    if (userId === null) {
      currentUserId = null;
      clear();
      return;
    }
    if (currentUserId !== null && currentUserId !== userId) {
      currentUserId = userId;
      clear();
      return;
    }
    currentUserId = userId;
  }

  function connect(): void {
    if (unsubscribeEvents !== null) {
      return;
    }
    unsubscribeEvents = realtime.subscribe(handleRealtimeEvent);
  }

  function dispose(): void {
    if (unsubscribeEvents !== null) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
  }

  if (options.deferConnect !== true) {
    connect();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    syncSession,
    clear,
    connect,
    dispose,
  };
}
