/**
 * Presentation-free Conversation and Thread sync engine.
 *
 * Coordinates initial loading, older-page cursor pagination, optimistic
 * sending and idempotent retry, editing, Tombstone deletion, Reactions
 * (including `409 message_deleted` recovery), realtime event reconciliation,
 * Conversation sequence-gap resync, offline reconnect recovery, Read-position
 * advancement, and direct root-Message↔Thread-panel synchronization behind
 * `WebTransportPort` with zero React or DOM coupling.
 */
import type {
  Attachment,
  ConversationReadState,
  ConversationSummary,
  MemberDirectoryEntry,
  Message,
  MessageAuthor,
  ThreadReadState,
  ThreadSummary,
} from "../shared/api";
import {
  MESSAGE_PAGE_MAX_LIMIT,
  createClientMessageId,
  formatSequenceCursor,
} from "../shared/messages";
import type {
  MessageCreatedEvent,
  MessageDeletedEvent,
  MessageUpdatedEvent,
  MessageRefreshedEvent,
  RealtimeEvent,
  ReadStateUpdatedPayload,
} from "../shared/realtime";
import type { NewPoll } from "../shared/polls";
import { UNREAD_COUNT_CAP } from "../shared/read-state";
import { mergeThreadSummaries } from "../shared/threads";
import {
  hear,
  markUnreadFrom,
  NOTHING_READ,
  openAgain,
  readUpTo,
  sentSomething,
  type HeardReadState,
  type Reading,
} from "./reading";
import {
  applyThreadReadStateToViewerStates,
  replaceRootThreadViewerStatesFromMessages,
  seedRootThreadViewerStates,
  viewerThreadStateForRoot,
  type RootThreadViewerStates,
} from "./thread-viewer-state";
import {
  applyRootThreadUpdate,
  isNewerSequenceGap,
  mergeFetchedNewestPage,
  newestSentSequence,
  normalizeEntries,
  patchLocal,
  reconcileMessage,
  reconcileMessageSnapshot,
  sentEntry,
  trackObservedSequence,
  type LocalEntry,
  type SentEntry,
  type TimelineEntry,
} from "./timeline-state";
import { ApiRequestError, type WebTransportPort } from "./transport";

export type ConversationSyncTarget =
  | { kind: "conversation"; conversationId: string }
  | { kind: "new_dm"; recipients: readonly MemberDirectoryEntry[] };

export interface StreamOlderSnapshot {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface StreamNewerSnapshot {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface TimelineSyncSnapshot {
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly loadError: string | null;
  readonly entries: readonly TimelineEntry[];
  readonly older: StreamOlderSnapshot;
  readonly newer: StreamNewerSnapshot;
  /** Sequence currently targeted by an anchored jump, or null in live tail mode. */
  readonly anchoredSequence: number | null;
  /** True when newer root Messages exist beyond the currently loaded window. */
  readonly hasNewer: boolean;
  /** Highest observed Conversation sequence (including live tail events while anchored). */
  readonly latestSequence: number | null;
  /** Live root Messages observed while viewing an anchored historical window (`hasNewer === true`). */
  readonly newMessageCount: number;
  readonly sending: boolean;
  readonly reading: Reading;
  readonly newestReadableSequence: number | null;
}

export interface ThreadSyncSnapshot {
  readonly rootMessageId: string;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly loadError: string | null;
  readonly root: Message | null;
  readonly rootEntry: SentEntry | null;
  readonly rootTombstoned: boolean;
  readonly entries: readonly TimelineEntry[];
  readonly older: StreamOlderSnapshot;
  readonly sending: boolean;
  /** Whether the viewer takes part in the Thread, so that Replies can be unread for them. */
  readonly takesPart: boolean;
  readonly reading: Reading;
  readonly newestReadableSequence: number | null;
}

export interface ConversationSyncSnapshot {
  readonly timeline: TimelineSyncSnapshot;
  readonly thread: ThreadSyncSnapshot | null;
}

interface UnreadCounts {
  readonly unreadCount: number;
  readonly unreadMentionCount: number;
}

/** What the Member marked unread, before the server has counted it. */
export interface MarkedUnread extends UnreadCounts {
  readonly conversationId: string;
  /** The Thread, or null when a root Message was marked. */
  readonly rootMessageId: string | null;
}

export interface ConversationSyncCallbacks {
  onSignedOut?: () => void;
  /** `caught` is what the server answered, when it was a request that was refused. */
  onAccessLost?: (caught?: unknown) => Promise<void> | void;
  onRefreshConversations?: () => Promise<ConversationSummary[] | null>;
  onConversationReadState?: (state: ConversationReadState) => void;
  /** Shows at once what the Member marked unread. Returns how to take that back. */
  onMarkedUnread?: (marked: MarkedUnread) => () => void;
  onDirectMessageSent?: (
    conversation: ConversationSummary,
    message: Message,
  ) => void | Promise<void>;
}

/** The newest Messages of a Conversation, as they can be kept and shown again later. */
export interface NewestMessages {
  /** Oldest first. */
  readonly messages: readonly Message[];
  readonly hasOlder: boolean;
  readonly latestSequence: number;
  /** When the server was asked for them. */
  readonly refreshedAt: number;
}

export interface CreateConversationSyncOptions {
  target: ConversationSyncTarget;
  currentUser: MessageAuthor;
  transport: WebTransportPort;
  callbacks?: ConversationSyncCallbacks;
  initialThreadRootId?: string | null;
  /** Messages to show until the server's answer. They count as possibly out of date. */
  saved?: NewestMessages | null;
  /** Optional root sequence to anchor the initial window around (`?around=<seq>`). */
  initialAnchorSequence?: number | null;
  /**
   * When true, defers subscribing to realtime and starting initial HTTP loads
   * until `connect()` is called (useful under React StrictMode).
   */
  deferConnect?: boolean;
}

export interface SendMessageCommand {
  body: string;
  attachments?: Attachment[];
  poll?: NewPoll;
}

export interface ConversationSyncEngine {
  /** Subscribes to snapshot changes; returns an unsubscribe callback. */
  subscribe(listener: () => void): () => void;
  /** Returns the current immutable Conversation + Thread snapshot. */
  getSnapshot(): ConversationSyncSnapshot;
  /** Attaches realtime listeners and starts initial fetches if not yet loaded (idempotent). */
  connect(): void;
  /** Detaches realtime listeners and aborts in-flight initial fetches. */
  dispose(): void;
  /**
   * Off screen: keeps receiving events but requests nothing, closes the Thread, and lets go of
   * Messages far from the reading place (null: the newest Message).
   */
  pause(placeSequence: number | null): void;
  /**
   * On screen, first or again. Shows what is kept and fetches only what may have been missed,
   * down to the place where the Member is reading when the answer arrives.
   */
  resume(options: { anchorSequence: number | null; placeSequence: () => number | null }): void;
  /** The newest Messages, at most `limit`; null while an older part of the history is loaded. */
  getNewest(limit: number): NewestMessages | null;
  /** Updates volatile shell/page callbacks without recreating the engine. */
  setCallbacks(callbacks: ConversationSyncCallbacks): void;
  /** Updates the acting User author fields used for optimistic entries. */
  setCurrentUser(user: MessageAuthor): void;
  /** Changes who a new DM is for. A Message that failed is kept, and a retry goes to these people. */
  setRecipients(recipients: readonly MemberDirectoryEntry[]): void;

  // Timeline operations
  retryLoad(): void;
  loadOlder(): Promise<void>;
  loadNewer(): Promise<void>;
  jumpToSequence(sequence: number): Promise<void>;
  jumpToLatest(): Promise<void>;
  send(input: SendMessageCommand): Promise<void>;
  retry(entry: LocalEntry): Promise<void>;
  markConversationRead(sequence: number): Promise<number | null>;
  /**
   * Makes a loaded Message, and everything after it, unread again: in the Conversation, or in the
   * open Thread for a Reply. It stays so until the Member opens it again or sends something there.
   */
  markUnread(messageId: string): Promise<void>;
  /** The Member asked for the Conversation that is on screen already: it may be marked read again. */
  openAgain(): void;

  // Thread operations (directly coordinated with Timeline)
  /** Opens a Thread. For the one that is open already, it may be marked read again. */
  openThread(rootMessageId: string): void;
  closeThread(): void;
  retryThreadLoad(): void;
  loadOlderReplies(): Promise<void>;
  sendReply(input: SendMessageCommand): Promise<void>;
  retryReply(entry: LocalEntry): Promise<void>;
  markThreadRead(sequence: number): Promise<number | null>;

  // Unified message mutations (atomically sync both Timeline and open Thread)
  editMessage(messageId: string, body: string): Promise<void>;
  deleteMessage(messageId: string): Promise<void>;
  addReaction(messageId: string, emoji: string): Promise<void>;
  removeReaction(messageId: string, emoji: string): Promise<void>;
  /** Replaces the Member's vote with these choices. */
  voteInPoll(messageId: string, options: readonly number[]): Promise<void>;
  closePoll(messageId: string): Promise<void>;
}

interface LoadNewestOptions {
  resync?: boolean;
  allowRefetch?: boolean;
  refreshViewerStates?: boolean;
  surfaceError?: boolean;
  signal?: AbortSignal;
  /** Fetches further pages until this sequence is among them, for a reading place there. */
  downToSequence?: () => number | null;
}

type StreamMessageEvent =
  | MessageCreatedEvent
  | MessageUpdatedEvent
  | MessageDeletedEvent
  | MessageRefreshedEvent;

interface InternalThreadState {
  readonly rootMessageId: string;
  root: Message | null;
  rootThread: ThreadSummary | null;
  entries: TimelineEntry[];
  nextCursor: string | null;
  observedSequence: number | null;
  loading: boolean;
  loaded: boolean;
  loadError: string | null;
  loadingOlder: boolean;
  olderError: string | null;
  sending: boolean;
  reading: Reading;
  abortController: AbortController | null;
}

/** Messages kept above the reading place of a Conversation that is not on screen: one page. */
const KEPT_ABOVE_PLACE = 50;
/** The most Messages kept for a Conversation that is not on screen. */
const MAX_KEPT_MESSAGES = 500;
/** How many may arrive off screen before older ones are let go of again. */
const TRIM_EVERY = 50;

const TIMELINE_LOAD_ERROR = "Could not load messages. Please try again.";
const TIMELINE_OLDER_ERROR = "Could not load older messages. Please try again.";
const TIMELINE_NEWER_ERROR = "Could not load newer messages. Please try again.";
const TIMELINE_SEND_ERROR = "Could not send the message. Please try again.";
const THREAD_LOAD_ERROR = "Could not load this Thread. Please try again.";
const THREAD_OLDER_ERROR = "Could not load older replies. Please try again.";
const THREAD_SEND_ERROR = "Could not send the reply. Please try again.";

function rootMessagesFromEntries(entries: readonly TimelineEntry[]): Message[] {
  return entries.flatMap((entry) =>
    entry.kind === "sent" && entry.message.rootMessageId === null ? [entry.message] : [],
  );
}

/**
 * Projects live viewer-specific Thread participation and unread-reply counts
 * directly onto root timeline entries so presentation components never need
 * a side-channel lookup callback.
 */
function projectTimelineEntries(
  entries: readonly TimelineEntry[],
  viewerThreadStates: RootThreadViewerStates,
): TimelineEntry[] {
  let changed = false;
  const projected = entries.map((entry) => {
    if (entry.kind !== "sent" || entry.message.rootMessageId !== null) {
      return entry;
    }
    const indicator = viewerThreadStateForRoot(viewerThreadStates, entry.message);
    if (
      entry.message.threadParticipant === indicator.threadParticipant &&
      entry.message.unreadReplyCount === indicator.unreadReplyCount
    ) {
      return entry;
    }
    changed = true;
    return sentEntry({
      ...entry.message,
      threadParticipant: indicator.threadParticipant,
      unreadReplyCount: indicator.unreadReplyCount,
    });
  });
  return changed ? projected : [...entries];
}

function createInitialThreadState(rootMessageId: string): InternalThreadState {
  return {
    rootMessageId,
    root: null,
    rootThread: null,
    entries: [],
    nextCursor: null,
    observedSequence: null,
    loading: true,
    loaded: false,
    loadError: null,
    loadingOlder: false,
    olderError: null,
    sending: false,
    reading: NOTHING_READ,
    abortController: null,
  };
}

export function createConversationSyncEngine(
  options: CreateConversationSyncOptions,
): ConversationSyncEngine {
  const { target, transport } = options;
  const conversationId = target.kind === "conversation" ? target.conversationId : null;
  let recipients = target.kind === "new_dm" ? target.recipients : [];
  let currentUser: MessageAuthor = options.currentUser;
  let callbacks: ConversationSyncCallbacks = options.callbacks ?? {};

  // Timeline state
  let timelineRawEntries: TimelineEntry[] = [];
  let timelineNextCursor: string | null = null;
  let timelineNextAfterCursor: string | null = null;
  let timelineHasNewer = false;
  let timelineAnchoredSequence: number | null =
    conversationId !== null &&
    options.initialAnchorSequence !== undefined &&
    options.initialAnchorSequence !== null &&
    Number.isSafeInteger(options.initialAnchorSequence) &&
    options.initialAnchorSequence >= 1
      ? options.initialAnchorSequence
      : null;
  let timelineObservedSequence: number | null = null;
  let timelineNewMessageCount = 0;
  let timelineLoading = target.kind === "conversation";
  let timelineLoaded = target.kind === "new_dm";
  let timelineLoadError: string | null = null;
  let timelineLoadingOlder = false;
  let timelineOlderError: string | null = null;
  let timelineLoadingNewer = false;
  let timelineNewerError: string | null = null;
  let timelineSending = false;
  let timelineReading: Reading = NOTHING_READ;
  let conversationReadRealtimeSeq = 0;
  let viewerThreadStates: RootThreadViewerStates = {};
  const pendingRootThreads = new Map<string, ThreadSummary>();
  let timelineReloadSeq = 0;
  let timelineGeneration = 0;
  let timelineAbortController: AbortController | null = null;

  // Active Thread state (null when closed)
  let activeThread: InternalThreadState | null =
    conversationId !== null &&
    options.initialThreadRootId !== undefined &&
    options.initialThreadRootId !== null
      ? createInitialThreadState(options.initialThreadRootId)
      : null;
  let threadReloadSeq = 0;
  let threadGeneration = 0;

  let paused = false;
  let pausedPlaceSequence: number | null = null;
  let lengthAfterTrim = 0;
  /** Counts the times that events may have been missed, and how many of them a load made up for. */
  let missedCount = 0;
  let caughtUpCount = 0;
  /** After catching up with only the newest page: what is older than this may be out of date. */
  let currentFromSequence: number | null = null;
  /** When the server was asked for the newest Messages that are loaded. */
  let refreshedAt = 0;
  /** What is loaded comes from the Device copy, and the server has not answered yet. */
  let onlySaved = false;

  let connected = false;
  let unsubscribeEvents: (() => void) | null = null;
  let unsubscribeReconnect: (() => void) | null = null;
  const listeners = new Set<() => void>();

  function buildSnapshot(): ConversationSyncSnapshot {
    const timelineEntries = projectTimelineEntries(timelineRawEntries, viewerThreadStates);
    const timelineSnapshot: TimelineSyncSnapshot = {
      loading: timelineLoading,
      loaded: timelineLoaded,
      loadError: timelineLoadError,
      entries: timelineEntries,
      older: {
        hasMore: timelineNextCursor !== null,
        loading: timelineLoadingOlder,
        error: timelineOlderError,
      },
      newer: {
        hasMore: timelineHasNewer && timelineNextAfterCursor !== null,
        loading: timelineLoadingNewer,
        error: timelineNewerError,
      },
      anchoredSequence: timelineAnchoredSequence,
      hasNewer: timelineHasNewer,
      latestSequence: timelineObservedSequence,
      newMessageCount: timelineNewMessageCount,
      sending: timelineSending,
      reading: timelineReading,
      newestReadableSequence:
        target.kind === "conversation" && timelineLoaded && !onlySaved
          ? newestSentSequence(timelineRawEntries)
          : null,
    };

    const threadSnapshot: ThreadSyncSnapshot | null =
      activeThread === null
        ? null
        : {
            rootMessageId: activeThread.rootMessageId,
            loading: activeThread.loading,
            loaded: activeThread.loaded,
            loadError: activeThread.loadError,
            root: activeThread.root,
            rootEntry: activeThread.root !== null ? sentEntry(activeThread.root) : null,
            rootTombstoned: activeThread.root !== null && activeThread.root.deletedAt !== null,
            entries: activeThread.entries,
            older: {
              hasMore: activeThread.nextCursor !== null,
              loading: activeThread.loadingOlder,
              error: activeThread.olderError,
            },
            sending: activeThread.sending,
            takesPart: viewerThreadStates[activeThread.rootMessageId]?.threadParticipant ?? false,
            reading: activeThread.reading,
            newestReadableSequence:
              activeThread.root === null
                ? null
                : Math.max(
                    activeThread.root.sequence,
                    newestSentSequence(activeThread.entries) ?? 0,
                  ),
          };

    return {
      timeline: timelineSnapshot,
      thread: threadSnapshot,
    };
  }

  let snapshot: ConversationSyncSnapshot = buildSnapshot();

  function publish(): void {
    snapshot = buildSnapshot();
    for (const listener of [...listeners]) {
      listener();
    }
  }

  // --- Shared root-Message / Thread synchronization helpers ---

  function seedViewerStates(messages: readonly Message[]): void {
    const next = seedRootThreadViewerStates(viewerThreadStates, messages);
    if (next !== viewerThreadStates) {
      viewerThreadStates = next;
    }
  }

  function replaceViewerStatesFromPage(messages: readonly Message[]): void {
    const rootsFromEntries = rootMessagesFromEntries(timelineRawEntries);
    viewerThreadStates = seedRootThreadViewerStates(
      replaceRootThreadViewerStatesFromMessages(messages),
      rootsFromEntries,
    );
  }

  /** `onOpening` when the state came with the first Replies of a Thread that was just opened. */
  function applyThreadReadState(state: ThreadReadState, onOpening = false): void {
    const next = applyThreadReadStateToViewerStates(viewerThreadStates, state);
    if (next !== viewerThreadStates) {
      viewerThreadStates = next;
    }
    if (activeThread !== null && activeThread.rootMessageId === state.rootMessageId) {
      // The revisions start again for someone who takes part again later.
      const known = state.participant
        ? activeThread.reading
        : { ...activeThread.reading, revision: null };
      activeThread.reading = hear(known, threadReadState(state), onOpening);
    }
  }

  /** Nothing is ever unread in a Thread for someone who takes no part in it. */
  function threadReadState(state: ThreadReadState): HeardReadState & { state: ThreadReadState } {
    const { readRevision, markedUnread, latestSequence } = state;
    const readSequence = state.participant ? (state.readSequence ?? 0) : latestSequence;
    return { readRevision, markedUnread, readSequence, state };
  }

  function recordRootThread(targetRootId: string, summary: ThreadSummary): void {
    const existing = pendingRootThreads.get(targetRootId) ?? null;
    const merged = mergeThreadSummaries(existing, summary);
    if (merged !== null) {
      pendingRootThreads.set(targetRootId, merged);
    }
  }

  function applyPendingRootThreads(entries: TimelineEntry[]): TimelineEntry[] {
    let next = entries;
    for (const [targetRootId, summary] of pendingRootThreads) {
      next = applyRootThreadUpdate(next, targetRootId, summary).entries;
    }
    return next;
  }

  function applyTimelineRootThread(targetRootId: string, summary: ThreadSummary): void {
    recordRootThread(targetRootId, summary);
    if (!timelineLoaded) {
      return;
    }
    const updated = applyRootThreadUpdate(timelineRawEntries, targetRootId, summary);
    if (updated.matched) {
      timelineRawEntries = updated.entries;
    }
  }

  function reconcileTimelineMessage(message: Message): void {
    timelineRawEntries = applyPendingRootThreads(
      reconcileMessage(timelineRawEntries, message, currentUser.id),
    );
  }

  function applyThreadMetadata(threadState: InternalThreadState, summary: ThreadSummary): void {
    const merged = mergeThreadSummaries(threadState.rootThread, summary);
    if (merged === null) {
      return;
    }
    threadState.rootThread = merged;
    if (threadState.root !== null) {
      const nextThread = mergeThreadSummaries(threadState.root.thread, merged) ?? merged;
      if (nextThread !== threadState.root.thread) {
        threadState.root = { ...threadState.root, thread: nextThread };
      }
    }
    // Synchronize directly to the main timeline root entry.
    applyTimelineRootThread(threadState.rootMessageId, merged);
  }

  function applyThreadRootSnapshot(threadState: InternalThreadState, incoming: Message): void {
    if (incoming.id !== threadState.rootMessageId) {
      return;
    }
    const nextRoot = reconcileMessageSnapshot(threadState.root, incoming, currentUser.id);
    threadState.rootThread = nextRoot.thread;
    threadState.root = nextRoot;

    // Synchronize directly to the main timeline root entry and viewer states.
    if (nextRoot.thread !== null) {
      applyTimelineRootThread(threadState.rootMessageId, nextRoot.thread);
    }
    seedViewerStates([nextRoot]);
    if (timelineLoaded) {
      reconcileTimelineMessage(nextRoot);
    }
  }

  function applyMutationToStreams(message: Message, rootThread: ThreadSummary | null): void {
    if (message.rootMessageId === null) {
      seedViewerStates([message]);
      if (timelineLoaded) {
        reconcileTimelineMessage(message);
      }
      if (activeThread !== null && activeThread.rootMessageId === message.id) {
        const nextRoot = reconcileMessageSnapshot(activeThread.root, message, currentUser.id);
        activeThread.rootThread = nextRoot.thread;
        activeThread.root = nextRoot;
      }
      publish();
      return;
    }

    // Reply mutation: update open Thread entries and synchronize root Thread summary to both.
    if (activeThread !== null && activeThread.rootMessageId === message.rootMessageId) {
      activeThread.entries = reconcileMessage(activeThread.entries, message, currentUser.id);
      if (rootThread !== null) {
        applyThreadMetadata(activeThread, rootThread);
      }
    } else if (rootThread !== null) {
      applyTimelineRootThread(message.rootMessageId, rootThread);
    }
    publish();
  }

  async function handleStreamRequestError(
    caught: unknown,
    errorOptions: {
      fallbackMessage: string;
      onError?: (message: string) => void;
      publishOnUnauthorized?: boolean;
    },
  ): Promise<void> {
    if (caught instanceof ApiRequestError) {
      if (caught.status === 401) {
        if (errorOptions.publishOnUnauthorized === true) {
          publish();
        }
        callbacks.onSignedOut?.();
        return;
      }
      if (errorOptions.onError !== undefined) {
        errorOptions.onError(caught.message);
        publish();
      }
      if (caught.status === 403 || caught.status === 404) {
        await callbacks.onAccessLost?.(caught);
      }
      return;
    }
    if (errorOptions.onError !== undefined) {
      errorOptions.onError(errorOptions.fallbackMessage);
      publish();
    }
  }

  async function handleMutationError(caught: unknown): Promise<never> {
    if (caught instanceof ApiRequestError) {
      if (caught.status === 401) {
        callbacks.onSignedOut?.();
      } else if (
        caught.code === "channel_member_required" ||
        caught.code === "channel_not_found" ||
        caught.code === "message_not_found" ||
        caught.code === "forbidden"
      ) {
        await callbacks.onAccessLost?.(caught);
      }
    }
    throw caught;
  }

  // --- Timeline loading & pagination ---

  /** A refused load means that access is lost: forgets the Messages at once. */
  function forgetTimelineIfRefused(caught: unknown): void {
    if (caught instanceof ApiRequestError && (caught.status === 403 || caught.status === 404)) {
      timelineRawEntries = [];
      timelineNextCursor = null;
      timelineNextAfterCursor = null;
      timelineHasNewer = false;
      viewerThreadStates = {};
      pendingRootThreads.clear();
      timelineLoaded = false;
      timelineLoading = false;
      timelineLoadError = caught.message;
      publish();
    }
  }

  /** Fetches the newest page, and older ones until `downToSequence` is reached. */
  async function fetchNewest(
    ofConversationId: string,
    { signal, downToSequence }: LoadNewestOptions,
  ): Promise<{ messages: Message[]; nextCursor: string | null; latestSequence: number }> {
    const newest = await transport.fetchMessages(ofConversationId, { signal });
    const messages = [...newest.messages];
    let nextCursor = newest.nextBeforeCursor ?? newest.nextCursor;
    const isShortOfPlace = (): boolean => {
      const place = downToSequence?.() ?? null;
      return place !== null && (messages.at(-1)?.sequence ?? 0) > place;
    };
    while (nextCursor !== null && messages.length < MAX_KEPT_MESSAGES && isShortOfPlace()) {
      const older = await transport.fetchMessages(ofConversationId, {
        before: nextCursor,
        limit: MESSAGE_PAGE_MAX_LIMIT,
        signal,
      });
      messages.push(...older.messages);
      nextCursor = older.nextBeforeCursor ?? older.nextCursor;
    }
    return { messages, nextCursor, latestSequence: newest.latestSequence };
  }

  async function loadNewestTimeline(loadOptions: LoadNewestOptions = {}): Promise<void> {
    if (conversationId === null) {
      return;
    }
    const seq = ++timelineReloadSeq;
    const surfaceError = loadOptions.surfaceError === true;
    const missedBefore = missedCount;
    const askedAt = Date.now();
    try {
      const page = await fetchNewest(conversationId, loadOptions);
      if (seq !== timelineReloadSeq || loadOptions.signal?.aborted === true) {
        return;
      }
      timelineObservedSequence = trackObservedSequence(
        timelineObservedSequence,
        page.latestSequence,
      );
      const merged = mergeFetchedNewestPage(
        timelineRawEntries,
        timelineNextCursor,
        page,
        currentUser.id,
        { resync: loadOptions.resync === true },
      );
      if (missedBefore > caughtUpCount) {
        caughtUpCount = missedBefore;
        currentFromSequence =
          page.nextCursor === null ? null : (page.messages.at(-1)?.sequence ?? null);
      }
      const refreshViewerStates =
        loadOptions.resync === true || loadOptions.refreshViewerStates === true;
      if (refreshViewerStates) {
        replaceViewerStatesFromPage(page.messages);
      } else {
        seedViewerStates(page.messages);
      }
      timelineRawEntries = applyPendingRootThreads(merged.entries);
      seedViewerStates(rootMessagesFromEntries(merged.entries));
      timelineNextCursor = merged.nextCursor;
      timelineHasNewer = false;
      timelineNextAfterCursor = null;
      timelineNewMessageCount = 0;
      timelineLoadingNewer = false;
      timelineNewerError = null;
      timelineLoadError = null;
      timelineLoaded = true;
      timelineLoading = false;
      refreshedAt = askedAt;
      onlySaved = false;
      publish();

      if (merged.needsRefetch && loadOptions.allowRefetch !== false) {
        void loadNewestTimeline({ allowRefetch: false });
      }
    } catch (caught) {
      if (seq !== timelineReloadSeq || loadOptions.signal?.aborted === true) {
        return;
      }
      if (surfaceError) {
        timelineLoading = false;
      }
      forgetTimelineIfRefused(caught);
      await handleStreamRequestError(caught, {
        fallbackMessage: TIMELINE_LOAD_ERROR,
        publishOnUnauthorized: surfaceError,
        onError: surfaceError
          ? (message) => {
              timelineLoadError = message;
            }
          : undefined,
      });
    }
  }

  async function loadAroundTimeline(
    sequence: number,
    loadOptions: { surfaceError?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    if (conversationId === null) {
      return;
    }
    const seq = ++timelineReloadSeq;
    const surfaceError = loadOptions.surfaceError === true;
    const missedBefore = missedCount;
    const askedAt = Date.now();
    try {
      const page = await transport.fetchMessages(conversationId, {
        around: formatSequenceCursor(sequence),
        signal: loadOptions.signal,
      });
      if (seq !== timelineReloadSeq || loadOptions.signal?.aborted === true) {
        return;
      }
      timelineObservedSequence = trackObservedSequence(
        timelineObservedSequence,
        page.latestSequence,
      );
      caughtUpCount = missedBefore;
      currentFromSequence = null;
      const localEntries = timelineRawEntries.filter(
        (entry): entry is LocalEntry => entry.kind === "local",
      );
      let nextEntries: TimelineEntry[] = [...localEntries];
      for (const message of page.messages) {
        nextEntries = reconcileMessage(nextEntries, message, currentUser.id);
      }
      replaceViewerStatesFromPage(page.messages);
      timelineRawEntries = applyPendingRootThreads(nextEntries);
      seedViewerStates(rootMessagesFromEntries(timelineRawEntries));
      timelineNextCursor = page.nextBeforeCursor ?? page.nextCursor;
      timelineHasNewer = page.hasNewer;
      timelineNextAfterCursor = page.hasNewer ? page.nextAfterCursor : null;
      timelineNewMessageCount = 0;
      timelineLoadingOlder = false;
      timelineOlderError = null;
      timelineLoadingNewer = false;
      timelineNewerError = null;
      timelineLoadError = null;
      timelineLoaded = true;
      timelineLoading = false;
      refreshedAt = askedAt;
      onlySaved = false;
      publish();
    } catch (caught) {
      if (seq !== timelineReloadSeq || loadOptions.signal?.aborted === true) {
        return;
      }
      if (surfaceError) {
        timelineLoading = false;
      }
      forgetTimelineIfRefused(caught);
      await handleStreamRequestError(caught, {
        fallbackMessage: TIMELINE_LOAD_ERROR,
        publishOnUnauthorized: surfaceError,
        onError: surfaceError
          ? (message) => {
              timelineLoadError = message;
            }
          : undefined,
      });
    }
  }

  async function loadOlderTimeline(): Promise<void> {
    const cursor = timelineNextCursor;
    if (timelineLoadingOlder || cursor === null || conversationId === null) {
      return;
    }
    const generation = timelineGeneration;
    timelineLoadingOlder = true;
    timelineOlderError = null;
    publish();

    try {
      const page = await transport.fetchMessages(conversationId, { before: cursor });
      if (generation !== timelineGeneration) {
        return;
      }
      if (cursor !== timelineNextCursor) {
        // The Messages this page continues were let go of meanwhile.
        timelineLoadingOlder = false;
        publish();
        return;
      }
      let nextEntries = timelineRawEntries;
      for (const message of page.messages) {
        nextEntries = reconcileMessage(nextEntries, message, currentUser.id);
      }
      seedViewerStates(page.messages);
      timelineRawEntries = applyPendingRootThreads(nextEntries);
      timelineNextCursor = page.nextBeforeCursor ?? page.nextCursor;
      timelineLoadingOlder = false;
      publish();
    } catch (caught) {
      if (generation !== timelineGeneration) {
        return;
      }
      timelineLoadingOlder = false;
      await handleStreamRequestError(caught, {
        fallbackMessage: TIMELINE_OLDER_ERROR,
        publishOnUnauthorized: true,
        onError: (message) => {
          timelineOlderError = message;
        },
      });
    }
  }

  async function loadNewerTimeline(): Promise<void> {
    const cursor = timelineNextAfterCursor;
    if (
      timelineLoadingNewer ||
      !timelineHasNewer ||
      cursor === null ||
      conversationId === null
    ) {
      return;
    }
    const generation = timelineGeneration;
    timelineLoadingNewer = true;
    timelineNewerError = null;
    publish();

    try {
      const page = await transport.fetchMessages(conversationId, { after: cursor });
      if (generation !== timelineGeneration) {
        return;
      }
      timelineObservedSequence = trackObservedSequence(
        timelineObservedSequence,
        page.latestSequence,
      );
      let nextEntries = timelineRawEntries;
      for (const message of page.messages) {
        nextEntries = reconcileMessage(nextEntries, message, currentUser.id);
      }
      seedViewerStates(page.messages);
      timelineRawEntries = applyPendingRootThreads(nextEntries);
      timelineHasNewer = page.hasNewer;
      timelineNextAfterCursor = page.hasNewer ? page.nextAfterCursor : null;
      if (!page.hasNewer) {
        timelineNewMessageCount = 0;
        timelineAnchoredSequence = null;
      }
      timelineLoadingNewer = false;
      publish();

      if (
        !page.hasNewer &&
        timelineObservedSequence !== null &&
        timelineObservedSequence > page.latestSequence
      ) {
        void loadNewestTimeline();
      }
    } catch (caught) {
      if (generation !== timelineGeneration) {
        return;
      }
      timelineLoadingNewer = false;
      await handleStreamRequestError(caught, {
        fallbackMessage: TIMELINE_NEWER_ERROR,
        publishOnUnauthorized: true,
        onError: (message) => {
          timelineNewerError = message;
        },
      });
    }
  }

  async function jumpToSequence(sequence: number): Promise<void> {
    if (conversationId === null || !Number.isSafeInteger(sequence) || sequence < 1) {
      return;
    }
    if (
      timelineLoaded &&
      !timelineLoading &&
      timelineRawEntries.some(
        (entry) => entry.kind === "sent" && entry.message.sequence === sequence,
      )
    ) {
      timelineAnchoredSequence = sequence;
      publish();
      return;
    }
    timelineAbortController?.abort();
    timelineGeneration += 1;
    timelineReloadSeq += 1;
    timelineRawEntries = [];
    timelineNextCursor = null;
    timelineNextAfterCursor = null;
    timelineHasNewer = false;
    timelineAnchoredSequence = sequence;
    timelineNewMessageCount = 0;
    // The answer to a Message still being sent is ignored from here on.
    timelineSending = false;
    timelineLoadingOlder = false;
    timelineOlderError = null;
    timelineLoadingNewer = false;
    timelineNewerError = null;
    timelineLoadError = null;
    timelineLoading = true;
    timelineLoaded = false;
    publish();
    if (!connected) {
      return;
    }
    const controller = new AbortController();
    timelineAbortController = controller;
    await loadAroundTimeline(sequence, { surfaceError: true, signal: controller.signal });
  }

  async function jumpToLatest(): Promise<void> {
    if (conversationId === null) {
      return;
    }
    timelineAbortController?.abort();
    timelineGeneration += 1;
    timelineReloadSeq += 1;
    timelineObservedSequence = null;
    timelineRawEntries = [];
    timelineNextCursor = null;
    timelineNextAfterCursor = null;
    timelineHasNewer = false;
    timelineAnchoredSequence = null;
    timelineNewMessageCount = 0;
    // The answer to a Message still being sent is ignored from here on.
    timelineSending = false;
    timelineLoadingOlder = false;
    timelineOlderError = null;
    timelineLoadingNewer = false;
    timelineNewerError = null;
    timelineLoadError = null;
    timelineLoading = true;
    timelineLoaded = false;
    publish();
    if (!connected) {
      return;
    }
    const controller = new AbortController();
    timelineAbortController = controller;
    await loadNewestTimeline({
      surfaceError: true,
      refreshViewerStates: true,
      signal: controller.signal,
    });
  }

  // --- Thread loading & pagination ---

  async function loadNewestThread(loadOptions: LoadNewestOptions = {}): Promise<void> {
    if (conversationId === null || activeThread === null) {
      return;
    }
    const threadState = activeThread;
    const seq = ++threadReloadSeq;
    const generation = threadGeneration;
    const surfaceError = loadOptions.surfaceError === true;

    try {
      const page = await transport.fetchThread(conversationId, threadState.rootMessageId, {
        signal: loadOptions.signal,
      });
      if (
        seq !== threadReloadSeq ||
        generation !== threadGeneration ||
        activeThread !== threadState ||
        loadOptions.signal?.aborted === true
      ) {
        return;
      }
      applyThreadRootSnapshot(threadState, page.root);
      applyThreadReadState(page.threadState, !threadState.loaded);
      threadState.observedSequence = trackObservedSequence(
        threadState.observedSequence,
        page.latestSequence,
      );
      const merged = mergeFetchedNewestPage(
        threadState.entries,
        threadState.nextCursor,
        { messages: page.replies, nextCursor: page.nextCursor },
        currentUser.id,
        { resync: loadOptions.resync === true },
      );
      threadState.entries = merged.entries;
      threadState.nextCursor = merged.nextCursor;
      threadState.loadError = null;
      threadState.loaded = true;
      threadState.loading = false;
      publish();

      if (merged.needsRefetch && loadOptions.allowRefetch !== false) {
        void loadNewestThread({ allowRefetch: false });
      }
    } catch (caught) {
      if (
        seq !== threadReloadSeq ||
        generation !== threadGeneration ||
        activeThread !== threadState ||
        loadOptions.signal?.aborted === true
      ) {
        return;
      }
      if (surfaceError) {
        threadState.loading = false;
      }
      await handleStreamRequestError(caught, {
        fallbackMessage: THREAD_LOAD_ERROR,
        publishOnUnauthorized: surfaceError,
        onError: surfaceError
          ? (message) => {
              threadState.loadError = message;
            }
          : undefined,
      });
    }
  }

  async function loadOlderReplies(): Promise<void> {
    if (
      conversationId === null ||
      activeThread === null ||
      activeThread.loadingOlder ||
      activeThread.nextCursor === null
    ) {
      return;
    }
    const threadState = activeThread;
    const cursor = threadState.nextCursor;
    const generation = threadGeneration;
    threadState.loadingOlder = true;
    threadState.olderError = null;
    publish();

    try {
      const page = await transport.fetchThread(conversationId, threadState.rootMessageId, {
        before: cursor,
      });
      if (generation !== threadGeneration || activeThread !== threadState) {
        return;
      }
      applyThreadRootSnapshot(threadState, page.root);
      applyThreadReadState(page.threadState);
      let nextEntries = threadState.entries;
      for (const message of page.replies) {
        nextEntries = reconcileMessage(nextEntries, message, currentUser.id);
      }
      threadState.entries = nextEntries;
      threadState.nextCursor = page.nextCursor;
      threadState.loadingOlder = false;
      publish();
    } catch (caught) {
      if (generation !== threadGeneration || activeThread !== threadState) {
        return;
      }
      threadState.loadingOlder = false;
      await handleStreamRequestError(caught, {
        fallbackMessage: THREAD_OLDER_ERROR,
        publishOnUnauthorized: true,
        onError: (message) => {
          threadState.olderError = message;
        },
      });
    }
  }

  // --- Optimistic send & retry ---

  async function deliverTimelineEntry(entry: LocalEntry): Promise<void> {
    const generation = timelineGeneration;
    timelineSending = true;
    publish();

    try {
      const attachmentIds = entry.attachments.map((attachment) => attachment.id);
      if (target.kind === "conversation") {
        const result = await transport.sendMessage(target.conversationId, {
          body: entry.body,
          clientMessageId: entry.clientMessageId,
          attachmentIds,
          poll: entry.poll,
        });
        if (generation !== timelineGeneration) {
          return;
        }
        timelineObservedSequence = trackObservedSequence(
          timelineObservedSequence,
          result.message.sequence,
        );
        const wasAnchored = timelineHasNewer;
        if (wasAnchored) {
          timelineHasNewer = false;
          timelineNextAfterCursor = null;
          timelineAnchoredSequence = null;
          timelineNewMessageCount = 0;
        }
        reconcileTimelineMessage(result.message);
        timelineReading = sentSomething(timelineReading);
        publish();
        if (wasAnchored) {
          void loadNewestTimeline({ resync: true, refreshViewerStates: true });
        }
        await callbacks.onRefreshConversations?.();
      } else {
        const result = await transport.sendDirectMessage(
          recipients.map(({ id }) => id),
          { body: entry.body, clientMessageId: entry.clientMessageId, attachmentIds },
        );
        if (generation !== timelineGeneration) {
          return;
        }
        reconcileTimelineMessage(result.message);
        publish();
        await callbacks.onRefreshConversations?.();
        await callbacks.onDirectMessageSent?.(result.conversation, result.message);
      }
    } catch (caught) {
      if (generation !== timelineGeneration) {
        return;
      }
      await handleStreamRequestError(caught, {
        fallbackMessage: TIMELINE_SEND_ERROR,
        onError: (message) => {
          timelineRawEntries = patchLocal(timelineRawEntries, entry.clientMessageId, {
            state: "failed",
            error: message,
          });
        },
      });
    } finally {
      if (generation === timelineGeneration) {
        timelineSending = false;
        publish();
      }
    }
  }

  async function sendTimelineMessage(input: SendMessageCommand): Promise<void> {
    if (timelineSending || !timelineLoaded) {
      return;
    }
    const optimistic: LocalEntry = {
      kind: "local",
      clientMessageId: createClientMessageId(),
      body: input.body,
      attachments: input.attachments ?? [],
      poll: input.poll,
      author: {
        id: currentUser.id,
        handle: currentUser.handle,
        displayName: currentUser.displayName,
        avatar: currentUser.avatar,
      },
      createdAt: new Date().toISOString(),
      state: "pending",
      error: null,
    };
    timelineRawEntries = normalizeEntries([...timelineRawEntries, optimistic]);
    publish();
    await deliverTimelineEntry(optimistic);
  }

  async function retryTimelineMessage(entry: LocalEntry): Promise<void> {
    if (timelineSending || !timelineLoaded) {
      return;
    }
    timelineRawEntries = patchLocal(timelineRawEntries, entry.clientMessageId, {
      state: "pending",
      error: null,
    });
    publish();
    await deliverTimelineEntry({ ...entry, state: "pending", error: null });
  }

  async function deliverThreadReply(
    threadState: InternalThreadState,
    entry: LocalEntry,
  ): Promise<void> {
    if (conversationId === null) {
      return;
    }
    const generation = threadGeneration;
    threadState.sending = true;
    publish();

    try {
      const attachmentIds = entry.attachments.map((attachment) => attachment.id);
      const result = await transport.sendReply(conversationId, threadState.rootMessageId, {
        body: entry.body,
        clientMessageId: entry.clientMessageId,
        attachmentIds,
      });
      if (generation !== threadGeneration || activeThread !== threadState) {
        return;
      }
      threadState.observedSequence = trackObservedSequence(
        threadState.observedSequence,
        result.message.sequence,
      );
      threadState.entries = reconcileMessage(
        threadState.entries,
        result.message,
        currentUser.id,
      );
      applyThreadMetadata(threadState, result.thread);
      threadState.reading = sentSomething(threadState.reading);
      publish();
    } catch (caught) {
      if (generation !== threadGeneration || activeThread !== threadState) {
        return;
      }
      await handleStreamRequestError(caught, {
        fallbackMessage: THREAD_SEND_ERROR,
        onError: (message) => {
          threadState.entries = patchLocal(threadState.entries, entry.clientMessageId, {
            state: "failed",
            error: message,
          });
        },
      });
    } finally {
      if (generation === threadGeneration && activeThread === threadState) {
        threadState.sending = false;
        publish();
      }
    }
  }

  function isThreadComposerBlocked(threadState: InternalThreadState | null): boolean {
    if (threadState === null) {
      return true;
    }
    return (
      threadState.sending ||
      !threadState.loaded ||
      threadState.root === null ||
      threadState.root.deletedAt !== null
    );
  }

  async function sendThreadReply(input: SendMessageCommand): Promise<void> {
    if (activeThread === null || isThreadComposerBlocked(activeThread)) {
      return;
    }
    const threadState = activeThread;
    const optimistic: LocalEntry = {
      kind: "local",
      clientMessageId: createClientMessageId(),
      body: input.body,
      attachments: input.attachments ?? [],
      author: {
        id: currentUser.id,
        handle: currentUser.handle,
        displayName: currentUser.displayName,
        avatar: currentUser.avatar,
      },
      createdAt: new Date().toISOString(),
      state: "pending",
      error: null,
    };
    threadState.entries = normalizeEntries([...threadState.entries, optimistic]);
    publish();
    await deliverThreadReply(threadState, optimistic);
  }

  async function retryThreadReply(entry: LocalEntry): Promise<void> {
    if (activeThread === null || isThreadComposerBlocked(activeThread)) {
      return;
    }
    const threadState = activeThread;
    threadState.entries = patchLocal(threadState.entries, entry.clientMessageId, {
      state: "pending",
      error: null,
    });
    publish();
    await deliverThreadReply(threadState, { ...entry, state: "pending", error: null });
  }

  // --- Read markers ---

  async function markConversationRead(sequence: number): Promise<number | null> {
    if (conversationId === null) {
      return null;
    }
    const realtimeSeqBefore = conversationReadRealtimeSeq;
    try {
      const readState = await readUpTo(sequence, {
        get: () => timelineReading,
        set: (next) => {
          timelineReading = next;
        },
        ask: async (seenRevision) =>
          (await transport.markConversationRead(conversationId, { sequence, seenRevision }))
            .readState,
      });
      publish();
      // Do not overwrite a newer realtime `read-state.updated` frame (for
      // example a concurrent Thread read that already cleared Reply Mentions)
      // with a stale HTTP response from an earlier Conversation read.
      if (conversationReadRealtimeSeq === realtimeSeqBefore) {
        callbacks.onConversationReadState?.(readState);
      }
      return readState.readSequence;
    } catch (caught) {
      void handleStreamRequestError(caught, { fallbackMessage: "" });
      return null;
    }
  }

  async function markThreadRead(sequence: number): Promise<number | null> {
    if (conversationId === null || activeThread === null) {
      return null;
    }
    const thread = activeThread;
    try {
      const { state, readSequence } = await readUpTo(sequence, {
        get: () => thread.reading,
        set: (next) => {
          thread.reading = next;
        },
        ask: async (seenRevision) => {
          const { threadState } = await transport.markThreadRead(
            conversationId,
            thread.rootMessageId,
            { sequence, seenRevision },
          );
          return threadReadState(threadState);
        },
      });
      applyThreadReadState(state);
      publish();
      return readSequence;
    } catch (caught) {
      void handleStreamRequestError(caught, { fallbackMessage: "" });
      return null;
    }
  }

  // --- Marking unread ---

  /** What is unread from `sequence` on, as far as it is loaded: others' Messages. */
  function countFrom(entries: readonly TimelineEntry[], sequence: number): UnreadCounts {
    const unread = entries.flatMap((entry) =>
      entry.kind === "sent" &&
      entry.message.sequence >= sequence &&
      entry.message.deletedAt === null &&
      entry.message.author.id !== currentUser.id
        ? [entry.message]
        : [],
    );
    return {
      unreadCount: Math.min(unread.length, UNREAD_COUNT_CAP),
      unreadMentionCount: unread.filter(({ mentions }) =>
        mentions.some(({ id }) => id === currentUser.id),
      ).length,
    };
  }

  /** Shows it at once, and takes it back when the server refuses. */
  async function markUnreadIn(place: {
    message: Message;
    entries: readonly TimelineEntry[];
    get: () => Reading;
    set: (reading: Reading) => void;
    request: (ofConversationId: string) => Promise<void>;
  }): Promise<void> {
    if (conversationId === null) {
      return;
    }
    const { sequence, rootMessageId } = place.message;
    const before = place.get();
    const marked = markUnreadFrom(before, sequence);
    const counts = countFrom(place.entries, sequence);
    const threadBefore = rootMessageId === null ? undefined : viewerThreadStates[rootMessageId];
    place.set(marked);
    if (rootMessageId !== null && threadBefore !== undefined) {
      viewerThreadStates = {
        ...viewerThreadStates,
        [rootMessageId]: { ...threadBefore, unreadReplyCount: counts.unreadCount },
      };
    }
    const takeBack = callbacks.onMarkedUnread?.({ conversationId, rootMessageId, ...counts });
    publish();
    try {
      await place.request(conversationId);
      place.set({ ...place.get(), marking: false });
      publish();
    } catch (caught) {
      const now = place.get();
      if (now.visit === marked.visit) {
        place.set({ ...before, revision: now.revision, visit: now.visit + 1 });
      } else {
        place.set({ ...now, marking: false });
      }
      if (rootMessageId !== null && threadBefore !== undefined) {
        viewerThreadStates = { ...viewerThreadStates, [rootMessageId]: threadBefore };
      }
      takeBack?.();
      publish();
      await handleMutationError(caught);
    }
  }

  async function markUnread(messageId: string): Promise<void> {
    const thread = activeThread;
    const find = (entries: readonly TimelineEntry[]): Message | null =>
      entries.flatMap((entry) =>
        entry.kind === "sent" && entry.message.id === messageId ? [entry.message] : [],
      )[0] ?? null;
    const reply = thread === null ? null : find(thread.entries);
    if (thread !== null && reply !== null) {
      await markUnreadIn({
        message: reply,
        entries: thread.entries,
        get: () => thread.reading,
        set: (next) => {
          thread.reading = next;
        },
        request: async (ofConversationId) => {
          const { threadState } = await transport.markThreadUnread(
            ofConversationId,
            thread.rootMessageId,
            messageId,
          );
          applyThreadReadState(threadState);
        },
      });
      return;
    }
    const message =
      find(timelineRawEntries) ?? (thread?.root?.id === messageId ? thread.root : null);
    if (message === null) {
      return;
    }
    await markUnreadIn({
      message,
      entries: timelineRawEntries,
      get: () => timelineReading,
      set: (next) => {
        timelineReading = next;
      },
      request: async (ofConversationId) => {
        const realtimeSeqBefore = conversationReadRealtimeSeq;
        const { readState } = await transport.markConversationUnread(ofConversationId, messageId);
        timelineReading = hear(timelineReading, readState);
        if (conversationReadRealtimeSeq === realtimeSeqBefore) {
          callbacks.onConversationReadState?.(readState);
        }
      },
    });
  }

  function openConversationAgain(): void {
    const next = openAgain(timelineReading);
    if (next !== timelineReading) {
      timelineReading = next;
      publish();
    }
  }

  // --- Message mutations (edit / Tombstone delete / Reactions) ---

  async function editMessage(messageId: string, body: string): Promise<void> {
    try {
      const result = await transport.editMessage(messageId, body);
      applyMutationToStreams(result.message, result.rootThread);
    } catch (caught) {
      await handleMutationError(caught);
    }
  }

  async function deleteMessage(messageId: string): Promise<void> {
    try {
      const result = await transport.deleteMessage(messageId);
      applyMutationToStreams(result.message, result.rootThread);
    } catch (caught) {
      await handleMutationError(caught);
    }
  }

  async function mutateReaction(
    messageId: string,
    emoji: string,
    action: "add" | "remove",
  ): Promise<void> {
    try {
      const result =
        action === "add"
          ? await transport.addReaction(messageId, emoji)
          : await transport.removeReaction(messageId, emoji);
      applyMutationToStreams(result.message, null);
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.code === "message_deleted") {
        if (timelineHasNewer && timelineAnchoredSequence !== null) {
          void loadAroundTimeline(timelineAnchoredSequence);
        } else {
          void loadNewestTimeline();
        }
        if (activeThread !== null) {
          void loadNewestThread();
        }
      }
      await handleMutationError(caught);
    }
  }

  async function changePoll(change: Promise<{ message: Message }>): Promise<void> {
    try {
      applyMutationToStreams((await change).message, null);
    } catch (caught) {
      await handleMutationError(caught);
    }
  }

  // --- Realtime event handling ---

  function handleReadStateEvent(payload: ReadStateUpdatedPayload): void {
    let changed = false;
    if (payload.conversationReadState !== null) {
      conversationReadRealtimeSeq += 1;
      const next = hear(timelineReading, payload.conversationReadState);
      if (next !== timelineReading) {
        timelineReading = next;
        changed = true;
      }
    }
    if (payload.threadReadState !== null) {
      applyThreadReadState(payload.threadReadState);
      changed = true;
    }
    if (changed) {
      publish();
    }
  }

  function handleTimelineMessageEvent(
    event: StreamMessageEvent,
    known: boolean,
    unseenNewer: boolean,
  ): void {
    const { message, rootMessageId: eventRootId } = event.payload;
    if (event.type === "message.created") {
      if (eventRootId === null) {
        if (timelineHasNewer) {
          const newestLoaded = newestSentSequence(timelineRawEntries);
          if (!known && (unseenNewer || newestLoaded === null || message.sequence > newestLoaded)) {
            timelineNewMessageCount += 1;
          }
          return;
        }
        seedViewerStates([message]);
        reconcileTimelineMessage(message);
      } else if (event.payload.rootThread !== null) {
        applyTimelineRootThread(eventRootId, event.payload.rootThread);
      }
      return;
    }
    if (event.type === "message.updated" || event.type === "message.deleted") {
      if (eventRootId === null) {
        if (timelineHasNewer) {
          if (known) {
            seedViewerStates([message]);
            reconcileTimelineMessage(message);
          }
          return;
        }
        if (known || unseenNewer) {
          seedViewerStates([message]);
          reconcileTimelineMessage(message);
        }
      } else if (event.payload.rootThread !== null) {
        applyTimelineRootThread(eventRootId, event.payload.rootThread);
      }
      return;
    }
    // reaction.updated, link-preview.updated, and poll.updated
    if (eventRootId === null) {
      if (known) {
        seedViewerStates([message]);
        reconcileTimelineMessage(message);
      } else if (unseenNewer && !timelineHasNewer) {
        if (paused) {
          missedCount += 1;
        } else {
          void loadNewestTimeline();
        }
      }
    }
  }

  function handleThreadMessageEvent(
    threadState: InternalThreadState,
    event: StreamMessageEvent,
    known: boolean,
    unseenNewer: boolean,
  ): void {
    const { message, rootMessageId: eventRootId } = event.payload;
    if (event.type === "message.created") {
      if (eventRootId !== threadState.rootMessageId) {
        return;
      }
      if (event.payload.rootThread !== null) {
        applyThreadMetadata(threadState, event.payload.rootThread);
      }
      if (message.rootMessageId !== null) {
        threadState.entries = reconcileMessage(threadState.entries, message, currentUser.id);
      }
      return;
    }
    if (event.type === "message.updated" || event.type === "message.deleted") {
      if (eventRootId === null) {
        if (message.id === threadState.rootMessageId) {
          applyThreadRootSnapshot(threadState, message);
        }
      } else if (eventRootId === threadState.rootMessageId) {
        if (event.payload.rootThread !== null) {
          applyThreadMetadata(threadState, event.payload.rootThread);
        }
        if (message.rootMessageId !== null && (known || unseenNewer)) {
          threadState.entries = reconcileMessage(threadState.entries, message, currentUser.id);
        }
      }
      return;
    }
    // reaction.updated, link-preview.updated, and poll.updated
    if (eventRootId === null) {
      if (message.id === threadState.rootMessageId) {
        applyThreadRootSnapshot(threadState, message);
      }
    } else if (eventRootId === threadState.rootMessageId && (known || unseenNewer)) {
      threadState.entries = reconcileMessage(threadState.entries, message, currentUser.id);
    }
  }

  function handleRealtimeEvent(event: RealtimeEvent): void {
    if (conversationId === null) {
      return;
    }
    if (event.type === "conversation.updated") {
      if (event.payload.conversationId === conversationId && event.payload.removed) {
        void callbacks.onAccessLost?.();
      }
      return;
    }
    if (event.type === "read-state.updated") {
      if (event.payload.conversationId === conversationId) {
        handleReadStateEvent(event.payload);
      }
      return;
    }
    if (
      event.type !== "message.created" &&
      event.type !== "message.updated" &&
      event.type !== "message.deleted" &&
      event.type !== "reaction.updated" &&
      event.type !== "link-preview.updated" &&
      event.type !== "poll.updated"
    ) {
      return;
    }
    if (event.payload.conversationId !== conversationId) {
      return;
    }

    const { sequence, message } = event.payload;

    // 1. Timeline frontier & reconciliation
    const prevTimelineFrontier = timelineObservedSequence;
    const timelineGap = isNewerSequenceGap(prevTimelineFrontier, sequence);
    timelineObservedSequence = trackObservedSequence(prevTimelineFrontier, sequence);
    const knownInTimeline = timelineRawEntries.some(
      (entry) => entry.kind === "sent" && entry.message.id === message.id,
    );
    const unseenNewerInTimeline =
      prevTimelineFrontier === null || sequence > prevTimelineFrontier;
    handleTimelineMessageEvent(event, knownInTimeline, unseenNewerInTimeline);

    // 2. Open Thread frontier & reconciliation
    let threadGap = false;
    const currentThread = activeThread;
    if (currentThread !== null) {
      const prevThreadFrontier = currentThread.observedSequence;
      threadGap = isNewerSequenceGap(prevThreadFrontier, sequence);
      currentThread.observedSequence = trackObservedSequence(prevThreadFrontier, sequence);
      const knownInThread = currentThread.entries.some(
        (entry) => entry.kind === "sent" && entry.message.id === message.id,
      );
      const unseenNewerInThread =
        prevThreadFrontier === null || sequence > prevThreadFrontier;
      handleThreadMessageEvent(currentThread, event, knownInThread, unseenNewerInThread);
    }

    if (timelineGap) {
      missedCount += 1;
    }
    if (paused && timelineLoaded && timelineRawEntries.length > lengthAfterTrim + TRIM_EVERY) {
      trimTimeline();
    }

    publish();

    if (timelineGap && !paused && !timelineLoading && !timelineHasNewer) {
      void loadNewestTimeline({ resync: true });
    }
    if (currentThread !== null && threadGap && !currentThread.loading) {
      void loadNewestThread({ resync: true });
    }
  }

  function handleReconnect(): void {
    if (conversationId === null) {
      return;
    }
    missedCount += 1;
    if (!paused && !timelineLoading && !timelineHasNewer) {
      void loadNewestTimeline({
        refreshViewerStates: true,
        surfaceError: false,
      });
    }
    if (activeThread !== null && !activeThread.loading) {
      void loadNewestThread({
        refreshViewerStates: false,
        surfaceError: activeThread.root === null,
      });
    }
  }

  // --- Lifecycle & Thread open/close ---

  function startInitialTimelineLoad(): void {
    if (conversationId === null) {
      return;
    }
    timelineAbortController?.abort();
    const controller = new AbortController();
    timelineAbortController = controller;
    timelineLoading = true;
    timelineLoaded = false;
    timelineLoadError = null;
    publish();
    if (timelineAnchoredSequence !== null) {
      void loadAroundTimeline(timelineAnchoredSequence, {
        surfaceError: true,
        signal: controller.signal,
      });
    } else {
      void loadNewestTimeline({ surfaceError: true, signal: controller.signal });
    }
  }

  function startInitialThreadLoad(threadState: InternalThreadState): void {
    if (conversationId === null) {
      return;
    }
    threadState.abortController?.abort();
    const controller = new AbortController();
    threadState.abortController = controller;
    threadState.loading = true;
    threadState.loaded = false;
    threadState.loadError = null;
    publish();
    void loadNewestThread({ surfaceError: true, signal: controller.signal });
  }

  function retryLoad(): void {
    if (conversationId === null) {
      return;
    }
    timelineGeneration += 1;
    timelineReloadSeq += 1;
    timelineObservedSequence = null;
    timelineRawEntries = [];
    timelineNextCursor = null;
    timelineNextAfterCursor = null;
    timelineHasNewer = false;
    timelineNewMessageCount = 0;
    viewerThreadStates = {};
    timelineLoadError = null;
    timelineOlderError = null;
    timelineLoadingOlder = false;
    timelineNewerError = null;
    timelineLoadingNewer = false;
    timelineSending = false;
    if (connected) {
      startInitialTimelineLoad();
    } else {
      timelineLoading = true;
      timelineLoaded = false;
      publish();
    }
  }

  function openThreadAgain(thread: InternalThreadState): void {
    const next = openAgain(thread.reading);
    if (next !== thread.reading) {
      thread.reading = next;
      publish();
    }
  }

  function openThread(rootMessageId: string): void {
    if (conversationId === null) {
      return;
    }
    if (activeThread !== null && activeThread.rootMessageId === rootMessageId) {
      openThreadAgain(activeThread);
      return;
    }
    if (activeThread !== null) {
      activeThread.abortController?.abort();
    }
    threadGeneration += 1;
    threadReloadSeq += 1;
    const nextThread = createInitialThreadState(rootMessageId);
    activeThread = nextThread;
    if (connected) {
      startInitialThreadLoad(nextThread);
    } else {
      publish();
    }
  }

  function closeThread(): void {
    if (activeThread === null) {
      return;
    }
    activeThread.abortController?.abort();
    threadGeneration += 1;
    threadReloadSeq += 1;
    activeThread = null;
    publish();
  }

  function retryThreadLoad(): void {
    if (conversationId === null || activeThread === null) {
      return;
    }
    const targetRootId = activeThread.rootMessageId;
    activeThread.abortController?.abort();
    threadGeneration += 1;
    threadReloadSeq += 1;
    const resetThread = createInitialThreadState(targetRootId);
    activeThread = resetThread;
    if (connected) {
      startInitialThreadLoad(resetThread);
    } else {
      publish();
    }
  }

  /** Lets go of Messages far above the reading place, and of older ones that may be out of date. */
  function trimTimeline(): void {
    const sent = timelineRawEntries.filter((entry): entry is SentEntry => entry.kind === "sent");
    const firstFrom = (sequence: number): number => {
      const index = sent.findIndex((entry) => entry.message.sequence >= sequence);
      return index === -1 ? sent.length : index;
    };
    const place = pausedPlaceSequence === null ? sent.length : firstFrom(pausedPlaceSequence);
    let first = Math.max(place - KEPT_ABOVE_PLACE, sent.length - MAX_KEPT_MESSAGES, 0);
    if (currentFromSequence !== null) {
      const firstCurrent = firstFrom(currentFromSequence);
      if (firstCurrent <= place) {
        first = Math.max(first, firstCurrent);
      } else {
        missedCount += 1;
      }
      currentFromSequence = null;
    }
    const oldest = sent[first];
    if (first > 0 && oldest !== undefined) {
      timelineRawEntries = normalizeEntries([
        ...sent.slice(first),
        ...timelineRawEntries.filter((entry) => entry.kind === "local"),
      ]);
      timelineNextCursor = formatSequenceCursor(oldest.message.sequence);
    }
    lengthAfterTrim = timelineRawEntries.length;

    // Thread details of Messages that are not loaded come with them when they load.
    const loadedIds = new Set(sent.slice(first).map((entry) => entry.message.id));
    for (const rootId of pendingRootThreads.keys()) {
      if (!loadedIds.has(rootId)) {
        pendingRootThreads.delete(rootId);
      }
    }
    viewerThreadStates = Object.fromEntries(
      Object.entries(viewerThreadStates).filter(([rootId]) => loadedIds.has(rootId)),
    );
  }

  /** Whether the Messages are an old part of the history, or are about to be. */
  function isInHistory(): boolean {
    return timelineHasNewer || (timelineLoading && timelineAnchoredSequence !== null);
  }

  function pause(placeSequence: number | null): void {
    if (conversationId === null || paused) {
      return;
    }
    paused = true;
    pausedPlaceSequence = placeSequence;
    closeThread();
    if (isInHistory()) {
      // Going back shows the newest Messages, so have them ready.
      if (!timelineSending) {
        void jumpToLatest();
      }
      return;
    }
    timelineAnchoredSequence = null;
    timelineOlderError = null;
    if (timelineLoaded) {
      trimTimeline();
    }
    publish();
  }

  function resume({
    anchorSequence,
    placeSequence,
  }: {
    anchorSequence: number | null;
    placeSequence: () => number | null;
  }): void {
    paused = false;
    openConversationAgain();
    if (!connected) {
      if (anchorSequence !== null && !timelineLoaded) {
        timelineAnchoredSequence = anchorSequence;
      }
      connect();
      if (!onlySaved) {
        return;
      }
    }
    if (anchorSequence !== null) {
      void jumpToSequence(anchorSequence);
    } else if (isInHistory()) {
      void jumpToLatest();
    }
    if (timelineLoading) {
      return;
    }
    if (!timelineLoaded) {
      retryLoad();
    } else if (onlySaved && anchorSequence !== null) {
      void loadAroundTimeline(anchorSequence);
    } else if (missedCount > caughtUpCount) {
      void loadNewestTimeline({
        resync: true,
        refreshViewerStates: true,
        downToSequence: anchorSequence === null ? placeSequence : () => anchorSequence,
      });
    }
  }

  function connect(): void {
    if (connected) {
      return;
    }
    connected = true;
    if (conversationId !== null) {
      unsubscribeEvents = transport.realtime.subscribe(handleRealtimeEvent);
      unsubscribeReconnect = transport.realtime.onReconnect(handleReconnect);
      if (!timelineLoaded) {
        startInitialTimelineLoad();
      }
      if (activeThread !== null && !activeThread.loaded) {
        startInitialThreadLoad(activeThread);
      }
    }
  }

  function dispose(): void {
    if (!connected) {
      return;
    }
    connected = false;
    if (timelineAbortController !== null) {
      timelineAbortController.abort();
      timelineAbortController = null;
    }
    if (activeThread?.abortController !== null && activeThread !== null) {
      activeThread.abortController.abort();
      activeThread.abortController = null;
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

  function getNewest(limit: number): NewestMessages | null {
    if (!timelineLoaded || timelineHasNewer || refreshedAt === 0) {
      return null;
    }
    const sent = snapshot.timeline.entries.flatMap((entry) =>
      entry.kind === "sent" ? [entry.message] : [],
    );
    return {
      messages: sent.slice(-limit),
      hasOlder: sent.length > limit || timelineNextCursor !== null,
      latestSequence: timelineObservedSequence ?? 0,
      refreshedAt,
    };
  }

  function showSaved(saved: NewestMessages): void {
    timelineRawEntries = normalizeEntries(saved.messages.map((message) => sentEntry(message)));
    seedViewerStates(saved.messages);
    const oldest = saved.messages[0];
    timelineNextCursor =
      saved.hasOlder && oldest !== undefined ? formatSequenceCursor(oldest.sequence) : null;
    timelineObservedSequence = saved.latestSequence;
    refreshedAt = saved.refreshedAt;
    timelineLoading = false;
    timelineLoaded = true;
    onlySaved = true;
    missedCount = 1;
    snapshot = buildSnapshot();
  }

  if (
    conversationId !== null &&
    options.saved != null &&
    (timelineAnchoredSequence === null ||
      options.saved.messages.some(({ sequence }) => sequence === timelineAnchoredSequence))
  ) {
    showSaved(options.saved);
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
    pause,
    resume,
    getNewest,
    setCallbacks(next) {
      callbacks = next;
    },
    setCurrentUser(user) {
      currentUser = user;
    },
    setRecipients(next) {
      recipients = next;
    },
    retryLoad,
    loadOlder: loadOlderTimeline,
    loadNewer: loadNewerTimeline,
    jumpToSequence,
    jumpToLatest,
    send: sendTimelineMessage,
    retry: retryTimelineMessage,
    markConversationRead,
    markUnread,
    openAgain: openConversationAgain,
    openThread,
    closeThread,
    retryThreadLoad,
    loadOlderReplies,
    sendReply: sendThreadReply,
    retryReply: retryThreadReply,
    markThreadRead,
    editMessage,
    deleteMessage,
    addReaction(messageId, emoji) {
      return mutateReaction(messageId, emoji, "add");
    },
    removeReaction(messageId, emoji) {
      return mutateReaction(messageId, emoji, "remove");
    },
    voteInPoll: (messageId, options) => changePoll(transport.voteInPoll(messageId, options)),
    closePoll: (messageId) => changePoll(transport.closePoll(messageId)),
  };
}
