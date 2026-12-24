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
import type { FavoriteUpdatedPayload, RealtimeEvent } from "../shared/realtime";
import { isNewerReadState } from "../shared/read-state";
import type { MarkedUnread } from "./conversation-sync";
import {
  applyConversationReadStateToSummaries,
  applyConversationUpdated,
  applyMarkedUnreadToSummaries,
  applyMessageActivity,
  applyFavoriteToSummaries,
  applyNotificationPreferenceToSummaries,
  applyThreadReadStateToSummaries,
  computeAlertUnreadCount,
  replaySidebarEventsWithMatch,
  type ConversationSettingUpdate,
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
  /** When the server was asked for the list; null while it comes from the Device copy. */
  readonly refreshedAt: number | null;
}

export interface CreateSidebarSyncOptions {
  transport: WebTransportPort;
  /** The list to show until the first load succeeds. */
  saved?: readonly ConversationSummary[] | null;
  /** Acting Member's User ID, used to exclude own Replies/Mentions from live `"all"` alert counts. */
  currentUserId?: string;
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
  /**
   * Shows at once what the Member marked unread, until the server's answer. Returns how to take
   * that back when there is none.
   */
  showMarkedUnread(marked: MarkedUnread): () => void;
  /** Applies a local Notification preference update immediately (e.g. after PUT). */
  applyNotificationPreference(conversationId: string, level: NotificationPreferenceLevel): void;
  /** Asks the server to change a Favorite, and shows the answer unless something newer is shown by then. */
  changeFavorite(conversationId: string, request: () => Promise<FavoriteUpdatedPayload>): Promise<void>;
  /**
   * Clears live non-participated `"all"` Thread Reply counts for one
   * Conversation (or one Thread within it when `rootMessageId` is given), e.g.
   * when the Member opens that Conversation or Thread.
   */
  clearLiveThreadReplies(conversationId: string, rootMessageId?: string): void;
  /** Updates the acting Member's User ID without recreating the store. */
  setCurrentUserId(userId: string | undefined): void;
  /** Updates the 401 sign-out callback without recreating the store. */
  setOnSignedOut(callback: (() => void) | undefined): void;
}

export function createSidebarSyncStore(options: CreateSidebarSyncOptions): SidebarSyncStore {
  const { transport } = options;
  const refreshDebounceMs = options.refreshDebounceMs ?? DEFAULT_SIDEBAR_REFRESH_DEBOUNCE_MS;
  let currentUserId = options.currentUserId;
  let onSignedOut = options.onSignedOut;

  let conversations: ConversationSummary[] | null =
    options.saved == null ? null : [...options.saved];
  let refreshedAt: number | null = null;
  let error: string | null = null;
  let alertUnreadCount = 0;
  const threadUnreadByConversation = new Map<string, Map<string, TrackedThreadUnread>>();
  // Tracks live non-participated Replies by others in `"all"` Conversations:
  // conversationId -> rootMessageId -> Map<messageId, sequence>.
  const liveAllThreadRepliesByConversation = new Map<string, Map<string, Map<string, number>>>();
  /** The newest read state of each Conversation, so that a late answer never undoes a newer one. */
  const readStates = new Map<string, ConversationReadState>();
  let snapshot: SidebarSyncSnapshot = {
    conversations,
    alertUnreadCount: computeAlertUnreadCount(conversations, new Map(), new Map()),
    error,
    refreshedAt,
  };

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

  function countLiveAllThreadReplies(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const [conversationId, byRoot] of liveAllThreadRepliesByConversation) {
      let total = 0;
      for (const replyMap of byRoot.values()) {
        total += replyMap.size;
      }
      if (total > 0) {
        counts.set(conversationId, total);
      }
    }
    return counts;
  }

  function publish(): void {
    const nextAlertUnreadCount = computeAlertUnreadCount(
      conversations,
      threadUnreadByConversation,
      countLiveAllThreadReplies(),
    );
    if (
      snapshot.conversations === conversations &&
      snapshot.alertUnreadCount === nextAlertUnreadCount &&
      snapshot.error === error &&
      snapshot.refreshedAt === refreshedAt
    ) {
      return;
    }
    alertUnreadCount = nextAlertUnreadCount;
    snapshot = { conversations, alertUnreadCount, error, refreshedAt };
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function recordLiveAllThreadReply(
    conversationId: string,
    rootMessageId: string,
    messageId: string,
    sequence: number,
  ): boolean {
    let byRoot = liveAllThreadRepliesByConversation.get(conversationId);
    if (byRoot === undefined) {
      byRoot = new Map<string, Map<string, number>>();
      liveAllThreadRepliesByConversation.set(conversationId, byRoot);
    }
    let replyMap = byRoot.get(rootMessageId);
    if (replyMap === undefined) {
      replyMap = new Map<string, number>();
      byRoot.set(rootMessageId, replyMap);
    }
    if (replyMap.get(messageId) === sequence) {
      return false;
    }
    replyMap.set(messageId, sequence);
    return true;
  }

  function removeLiveAllThreadReply(
    conversationId: string,
    rootMessageId: string,
    messageId: string,
  ): boolean {
    const byRoot = liveAllThreadRepliesByConversation.get(conversationId);
    const replyMap = byRoot?.get(rootMessageId);
    if (byRoot === undefined || replyMap === undefined || !replyMap.delete(messageId)) {
      return false;
    }
    if (replyMap.size === 0) {
      byRoot.delete(rootMessageId);
      if (byRoot.size === 0) {
        liveAllThreadRepliesByConversation.delete(conversationId);
      }
    }
    return true;
  }

  function clearLiveAllThreadRepliesForTarget(
    conversationId: string,
    rootMessageId?: string,
  ): boolean {
    const byRoot = liveAllThreadRepliesByConversation.get(conversationId);
    if (byRoot === undefined) {
      return false;
    }
    if (rootMessageId === undefined) {
      return liveAllThreadRepliesByConversation.delete(conversationId);
    }
    if (!byRoot.delete(rootMessageId)) {
      return false;
    }
    if (byRoot.size === 0) {
      liveAllThreadRepliesByConversation.delete(conversationId);
    }
    return true;
  }

  function pruneLiveAllThreadRepliesUpTo(conversationId: string, readSequence: number): boolean {
    const byRoot = liveAllThreadRepliesByConversation.get(conversationId);
    if (byRoot === undefined) {
      return false;
    }
    let changed = false;
    for (const [rootId, replyMap] of [...byRoot.entries()]) {
      for (const [messageId, seq] of [...replyMap.entries()]) {
        if (seq <= readSequence) {
          replyMap.delete(messageId);
          changed = true;
        }
      }
      if (replyMap.size === 0) {
        byRoot.delete(rootId);
      }
    }
    if (byRoot.size === 0) {
      liveAllThreadRepliesByConversation.delete(conversationId);
    }
    return changed;
  }

  function applyTrackedThreadReadState(threadState: ThreadReadState): void {
    clearLiveAllThreadRepliesForTarget(threadState.conversationId, threadState.rootMessageId);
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
    for (const conversationId of [...liveAllThreadRepliesByConversation.keys()]) {
      if (!activeIds.has(conversationId)) {
        liveAllThreadRepliesByConversation.delete(conversationId);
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
    const askedAt = Date.now();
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
      threadUnreadByConversation.clear();
      const replayed = replaySidebarEventsWithMatch(result.conversations, queued);
      for (const queuedEvent of queued) {
        if (queuedEvent.type === "read-state.updated" && queuedEvent.payload.threadReadState !== null) {
          applyTrackedThreadReadState(queuedEvent.payload.threadReadState);
        }
      }
      conversations = replayed.conversations;
      refreshedAt = askedAt;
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

  /** False when a newer state is known already. */
  function isNews(state: ConversationReadState): boolean {
    if (!isNewerReadState(readStates.get(state.conversationId), state)) {
      return false;
    }
    readStates.set(state.conversationId, state);
    return true;
  }

  function handleConversationReadState(state: ConversationReadState): void {
    if (!isNews(state)) {
      return;
    }
    pruneLiveAllThreadRepliesUpTo(state.conversationId, state.readSequence);
    if (state.unreadCount === 0) {
      clearLiveAllThreadRepliesForTarget(state.conversationId);
    }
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

  function showMarkedUnread(marked: MarkedUnread): () => void {
    if (conversations === null) {
      return () => undefined;
    }
    const before = conversations;
    const { conversationId, rootMessageId, unreadCount, unreadMentionCount } = marked;
    const threadsBefore = threadUnreadByConversation.get(conversationId);
    conversations = applyMarkedUnreadToSummaries(conversations, marked);
    if (rootMessageId !== null) {
      threadUnreadByConversation.set(
        conversationId,
        new Map(threadsBefore).set(rootMessageId, {
          unreadReplyCount: unreadCount,
          unreadMentionCount,
        }),
      );
    }
    publish();
    const shown = conversations;
    return () => {
      if (conversations !== shown) {
        // Something else changed meanwhile, so only the server can tell how it was.
        void loadConversations();
        return;
      }
      conversations = before;
      if (threadsBefore === undefined) {
        threadUnreadByConversation.delete(conversationId);
      } else {
        threadUnreadByConversation.set(conversationId, threadsBefore);
      }
      publish();
    };
  }

  /** Counts requests and events, and for each Conversation keeps which of them its Favorite was last shown from. */
  let favoriteChanges = 0;
  const favoriteShownFrom = new Map<string, number>();

  async function changeFavorite(
    conversationId: string,
    request: () => Promise<FavoriteUpdatedPayload>,
  ): Promise<void> {
    favoriteChanges += 1;
    const change = favoriteChanges;
    const favorite = await request();
    if ((favoriteShownFrom.get(conversationId) ?? 0) < change) {
      favoriteShownFrom.set(conversationId, change);
      applySetting((shown) => applyFavoriteToSummaries(shown, favorite));
    }
  }

  /** Shows a setting of one Conversation, or asks for the list when that is not in it. */
  function applySetting(
    apply: (conversations: readonly ConversationSummary[]) => ConversationSettingUpdate,
  ): void {
    if (conversations === null) {
      scheduleRefresh();
      return;
    }
    const update = apply(conversations);
    conversations = update.conversations;
    publish();
    if (!update.matched) {
      scheduleRefresh();
    }
  }

  function handleClearLiveThreadReplies(conversationId: string, rootMessageId?: string): void {
    if (clearLiveAllThreadRepliesForTarget(conversationId, rootMessageId)) {
      publish();
    }
  }

  function handleRealtimeEvent(event: RealtimeEvent): void {
    if (event.type === "conversation.updated") {
      recordEvent(event);
      threadUnreadByConversation.delete(event.payload.conversationId);
      if (event.payload.removed) {
        liveAllThreadRepliesByConversation.delete(event.payload.conversationId);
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
    if (event.type === "notification-preference.updated" || event.type === "favorite.updated") {
      recordEvent(event);
      if (event.type === "favorite.updated") {
        favoriteChanges += 1;
        favoriteShownFrom.set(event.payload.conversationId, favoriteChanges);
      }
      if (conversations === null && inFlightLoads > 0) {
        return;
      }
      applySetting((shown) =>
        event.type === "favorite.updated"
          ? applyFavoriteToSummaries(shown, event.payload)
          : applyNotificationPreferenceToSummaries(shown, event.payload),
      );
      return;
    }
    if (event.type === "message.created") {
      if (event.payload.rootMessageId !== null) {
        const { conversationId, rootMessageId, sequence, message } = event.payload;
        if (currentUserId !== undefined && message.author.id === currentUserId) {
          if (clearLiveAllThreadRepliesForTarget(conversationId, rootMessageId)) {
            publish();
          }
          return;
        }
        if (
          currentUserId !== undefined &&
          message.mentions.some((mention) => mention.id === currentUserId)
        ) {
          return;
        }
        if (threadUnreadByConversation.get(conversationId)?.has(rootMessageId) === true) {
          return;
        }
        const conversation = conversations?.find((entry) => entry.id === conversationId);
        if (conversation !== undefined && conversation.notificationPreference === "all") {
          if (recordLiveAllThreadReply(conversationId, rootMessageId, message.id, sequence)) {
            publish();
          }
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
      const update = applyMessageActivity(conversations, event.payload);
      if (!update.matched) {
        scheduleRefresh();
        return;
      }
      conversations = update.conversations;
      publish();
      return;
    }
    if (event.type === "message.deleted") {
      if (
        event.payload.rootMessageId !== null &&
        removeLiveAllThreadReply(
          event.payload.conversationId,
          event.payload.rootMessageId,
          event.payload.message.id,
        )
      ) {
        publish();
      }
      return;
    }
    if (event.type === "read-state.updated") {
      const readState = event.payload.conversationReadState;
      const threadState = event.payload.threadReadState;
      recordEvent(event);
      if (threadState !== null) {
        applyTrackedThreadReadState(threadState);
        const existing = conversations?.find((entry) => entry.id === threadState.conversationId);
        if (existing !== undefined && existing.unreadThreadReplyCount > 0) {
          scheduleRefresh();
        }
        if (conversations !== null) {
          const update = applyThreadReadStateToSummaries(conversations, threadState);
          conversations = update.conversations;
          if (!update.matched) {
            scheduleRefresh();
          }
        }
      }
      if (readState === null || !isNews(readState)) {
        if (conversations !== null) {
          publish();
        }
        return;
      }
      pruneLiveAllThreadRepliesUpTo(readState.conversationId, readState.readSequence);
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
    if (refreshedAt === null) {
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
    showMarkedUnread,
    applyNotificationPreference: (conversationId, level) =>
      applySetting((shown) => applyNotificationPreferenceToSummaries(shown, { conversationId, level })),
    changeFavorite,
    clearLiveThreadReplies: handleClearLiveThreadReplies,
    setCurrentUserId(userId) {
      currentUserId = userId;
    },
    setOnSignedOut(callback) {
      onSignedOut = callback;
    },
  };
}
