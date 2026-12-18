/**
 * Presentation-free Sidebar Conversation sync engine.
 *
 * Owns initial `GET /api/conversations` loading, the bounded 500-event startup
 * and in-flight replay buffer, realtime event folding (`conversation.updated`,
 * root `message.created`, and `read-state.updated`), coalesced fallback
 * refreshes for unknown Conversations, local Conversation read-state patching,
 * and offline WebSocket reconnect reconciliation behind `WebTransportPort`.
 */
import type {
  ConversationReadState,
  ConversationSummary,
  NotificationPreferenceLevel,
  ThreadReadState,
} from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";
import {
  applyConversationReadStateToSummaries,
  applyConversationUpdated,
  applyMessageActivity,
  applyNotificationPreferenceToSummaries,
  computeAlertUnreadCount,
  replaySidebarEventsWithMatch,
  type SidebarRealtimeEvent,
  type TrackedThreadUnread,
} from "./conversation-state";
import { ApiRequestError, type WebTransportPort } from "./transport";

/** Maximum number of sidebar realtime events buffered for in-flight replay. */
export const MAX_SIDEBAR_REPLAY_BUFFER = 500;

/** Default debounce delay (ms) for coalescing fallback sidebar refreshes. */
export const DEFAULT_SIDEBAR_REFRESH_DEBOUNCE_MS = 20;

const FALLBACK_LOAD_ERROR = "Could not load Channels. Please try again.";

export interface SidebarSyncSnapshot {
  readonly conversations: ConversationSummary[] | null;
  readonly alertUnreadCount: number;
  readonly error: string | null;
}

export interface CreateSidebarSyncOptions {
  transport: WebTransportPort;
  /** Called when a sidebar fetch receives HTTP 401. */
  onSignedOut?: () => void;
  /** Coalescing delay for fallback sidebar refreshes (ms). Defaults to 20. */
  refreshDebounceMs?: number;
  /**
   * When true, defers subscribing to realtime and fetching initial summaries
   * until `connect()` is called (useful under React StrictMode).
   */
  deferConnect?: boolean;
}

export interface SidebarSyncStore {
  /** Subscribes to snapshot changes; returns an unsubscribe callback. */
  subscribe(listener: () => void): () => void;
  /** Returns the current immutable sidebar snapshot. */
  getSnapshot(): SidebarSyncSnapshot;
  /** Attaches realtime listeners and starts initial load if not yet loaded (idempotent). */
  connect(): void;
  /** Detaches realtime listeners, aborts in-flight initial load, and cancels timers. */
  dispose(): void;
  /** Explicitly refreshes sidebar Conversation summaries from the server. */
  refresh(): Promise<ConversationSummary[] | null>;
  /** Applies a local Conversation read-state update immediately (e.g. after marking read). */
  applyConversationReadState(state: ConversationReadState): void;
  /** Applies a local Notification preference update immediately (e.g. after PUT). */
  applyNotificationPreference(conversationId: string, level: NotificationPreferenceLevel): void;
  /** Updates the 401 sign-out callback without recreating the store. */
  setOnSignedOut(callback: (() => void) | undefined): void;
}

export function createSidebarSyncStore(options: CreateSidebarSyncOptions): SidebarSyncStore {
  const { transport } = options;
  const refreshDebounceMs = options.refreshDebounceMs ?? DEFAULT_SIDEBAR_REFRESH_DEBOUNCE_MS;
  let onSignedOut = options.onSignedOut;

  let conversations: ConversationSummary[] | null = null;
  let error: string | null = null;
  let alertUnreadCount = 0;
  const threadUnreadByConversation = new Map<string, Map<string, TrackedThreadUnread>>();
  let snapshot: SidebarSyncSnapshot = { conversations, alertUnreadCount, error };

  let connected = false;
  let requestSeq = 0;
  let inFlightLoads = 0;
  let eventSeq = 0;
  const eventBuffer: Array<{ seq: number; event: SidebarRealtimeEvent }> = [];
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let initialAbortController: AbortController | null = null;
  let unsubscribeEvents: (() => void) | null = null;
  let unsubscribeReconnect: (() => void) | null = null;

  const listeners = new Set<() => void>();

  function publish(): void {
    const nextAlertUnreadCount = computeAlertUnreadCount(
      conversations,
      threadUnreadByConversation,
    );
    if (
      snapshot.conversations === conversations &&
      snapshot.alertUnreadCount === nextAlertUnreadCount &&
      snapshot.error === error
    ) {
      return;
    }
    alertUnreadCount = nextAlertUnreadCount;
    snapshot = { conversations, alertUnreadCount, error };
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function applyTrackedThreadReadState(threadState: ThreadReadState): void {
    const shouldClear =
      !threadState.participant ||
      (threadState.unreadReplyCount <= 0 && threadState.unreadMentionCount <= 0);
    const existingMap = threadUnreadByConversation.get(threadState.conversationId);
    if (shouldClear) {
      if (existingMap !== undefined) {
        existingMap.delete(threadState.rootMessageId);
        if (existingMap.size === 0) {
          threadUnreadByConversation.delete(threadState.conversationId);
        }
      }
      return;
    }
    const conversationThreads = existingMap ?? new Map<string, TrackedThreadUnread>();
    conversationThreads.set(threadState.rootMessageId, {
      unreadReplyCount: threadState.unreadReplyCount,
      unreadMentionCount: threadState.unreadMentionCount,
    });
    if (existingMap === undefined) {
      threadUnreadByConversation.set(threadState.conversationId, conversationThreads);
    }
  }

  function pruneTrackedThreads(activeConversations: readonly ConversationSummary[]): void {
    const activeIds = new Set(activeConversations.map((entry) => entry.id));
    for (const conversationId of [...threadUnreadByConversation.keys()]) {
      if (!activeIds.has(conversationId)) {
        threadUnreadByConversation.delete(conversationId);
      }
    }
  }

  function recordEvent(event: SidebarRealtimeEvent): void {
    eventSeq += 1;
    eventBuffer.push({ seq: eventSeq, event });
    if (eventBuffer.length > MAX_SIDEBAR_REPLAY_BUFFER) {
      eventBuffer.splice(0, eventBuffer.length - MAX_SIDEBAR_REPLAY_BUFFER);
    }
  }

  function clearRefreshTimer(): void {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function scheduleRefresh(): void {
    if (!connected || refreshTimer !== null) {
      return;
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (!connected) {
        return;
      }
      void loadConversations();
    }, refreshDebounceMs);
  }

  async function loadConversations(signal?: AbortSignal): Promise<ConversationSummary[] | null> {
    const seq = ++requestSeq;
    const cursor = eventSeq;
    inFlightLoads += 1;
    try {
      const result = await transport.fetchConversations(signal);
      if (signal?.aborted === true) {
        return null;
      }
      if (seq !== requestSeq) {
        return result.conversations;
      }
      const queued = eventBuffer
        .filter((entry) => entry.seq > cursor)
        .map((entry) => entry.event);
      const replayed = replaySidebarEventsWithMatch(result.conversations, queued);
      conversations = replayed.conversations;
      pruneTrackedThreads(conversations);
      error = null;
      publish();
      if (replayed.hasUnmatched) {
        scheduleRefresh();
      }
      return result.conversations;
    } catch (caught) {
      if (signal?.aborted === true) {
        return null;
      }
      if (seq !== requestSeq) {
        return null;
      }
      if (caught instanceof ApiRequestError) {
        if (caught.status === 401) {
          onSignedOut?.();
          return null;
        }
        error = caught.message;
        publish();
        return null;
      }
      error = FALLBACK_LOAD_ERROR;
      publish();
      return null;
    } finally {
      inFlightLoads -= 1;
    }
  }

  function handleConversationReadState(state: ConversationReadState): void {
    if (conversations === null) {
      scheduleRefresh();
      return;
    }
    const update = applyConversationReadStateToSummaries(conversations, state);
    conversations = update.conversations;
    publish();
    if (!update.matched) {
      scheduleRefresh();
    }
  }

  function handleNotificationPreference(
    conversationId: string,
    level: NotificationPreferenceLevel,
  ): void {
    if (conversations === null) {
      scheduleRefresh();
      return;
    }
    const update = applyNotificationPreferenceToSummaries(conversations, {
      conversationId,
      level,
    });
    conversations = update.conversations;
    publish();
    if (!update.matched) {
      scheduleRefresh();
    }
  }

  function handleRealtimeEvent(event: RealtimeEvent): void {
    if (event.type === "conversation.updated") {
      recordEvent(event);
      if (event.payload.removed) {
        threadUnreadByConversation.delete(event.payload.conversationId);
      }
      if (conversations === null) {
        if (inFlightLoads === 0) {
          scheduleRefresh();
        }
        return;
      }
      conversations = applyConversationUpdated(conversations, event.payload);
      error = null;
      publish();
      return;
    }
    if (event.type === "notification-preference.updated") {
      recordEvent(event);
      if (conversations === null) {
        if (inFlightLoads === 0) {
          scheduleRefresh();
        }
        return;
      }
      const update = applyNotificationPreferenceToSummaries(conversations, event.payload);
      conversations = update.conversations;
      publish();
      if (!update.matched) {
        scheduleRefresh();
      }
      return;
    }
    if (event.type === "message.created") {
      if (event.payload.rootMessageId !== null) {
        return;
      }
      recordEvent(event);
      if (conversations === null) {
        if (inFlightLoads === 0) {
          scheduleRefresh();
        }
        return;
      }
      const update = applyMessageActivity(conversations, event.payload);
      if (!update.matched) {
        scheduleRefresh();
        return;
      }
      conversations = update.conversations;
      publish();
      return;
    }
    if (event.type === "read-state.updated") {
      const readState = event.payload.conversationReadState;
      const threadState = event.payload.threadReadState;
      if (threadState !== null) {
        applyTrackedThreadReadState(threadState);
      }
      if (readState === null) {
        if (conversations !== null) {
          publish();
        }
        return;
      }
      recordEvent(event);
      if (conversations === null) {
        if (inFlightLoads === 0) {
          scheduleRefresh();
        }
        return;
      }
      const update = applyConversationReadStateToSummaries(conversations, readState);
      conversations = update.conversations;
      publish();
      if (!update.matched) {
        scheduleRefresh();
      }
    }
  }

  function handleReconnect(): void {
    void loadConversations();
  }

  function connect(): void {
    if (connected) {
      return;
    }
    connected = true;
    unsubscribeEvents = transport.realtime.subscribe(handleRealtimeEvent);
    unsubscribeReconnect = transport.realtime.onReconnect(handleReconnect);
    if (conversations === null) {
      initialAbortController = new AbortController();
      void loadConversations(initialAbortController.signal);
    }
  }

  function dispose(): void {
    if (!connected) {
      return;
    }
    connected = false;
    clearRefreshTimer();
    if (initialAbortController !== null) {
      initialAbortController.abort();
      initialAbortController = null;
    }
    if (unsubscribeEvents !== null) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    if (unsubscribeReconnect !== null) {
      unsubscribeReconnect();
      unsubscribeReconnect = null;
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
    connect,
    dispose,
    refresh() {
      return loadConversations();
    },
    applyConversationReadState: handleConversationReadState,
    applyNotificationPreference: handleNotificationPreference,
    setOnSignedOut(callback) {
      onSignedOut = callback;
    },
  };
}
