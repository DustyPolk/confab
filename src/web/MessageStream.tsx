import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

import type {
  AuthSessionResponse,
  ConversationReadState,
  ConversationSummary,
  MemberDirectoryEntry,
  Message,
  ThreadReadState,
  ThreadSummary,
} from "../shared/api";
import { createClientMessageId } from "../shared/messages";
import type {
  MessageCreatedEvent,
  MessageDeletedEvent,
  MessageUpdatedEvent,
  ReactionUpdatedEvent,
  ReadStateUpdatedPayload,
} from "../shared/realtime";
import { mergeThreadSummaries } from "../shared/threads";
import { validateMessageComposition } from "../shared/validation";
import {
  ApiRequestError,
  addReaction as addReactionRequest,
  deleteMessage as deleteMessageRequest,
  editMessage as editMessageRequest,
  fetchMessages,
  fetchThread,
  markConversationRead as markConversationReadRequest,
  markThreadRead as markThreadReadRequest,
  removeReaction as removeReactionRequest,
  sendDirectMessage,
  sendMessage,
  sendReply,
} from "./api";
import { AttachmentDraftList, AttachmentPickerButton } from "./AttachmentComposer";
import {
  applyMarkdownFormat,
  insertMentionTrigger,
  type MarkdownFormatAction,
} from "./composer-formatting";
import {
  AtSignIcon,
  BoldIcon,
  CodeBlockIcon,
  CodeIcon,
  ItalicIcon,
  LinkIcon,
  QuoteIcon,
  SendIcon,
  StrikethroughIcon,
} from "./Icons";
import { MentionSuggestions, useMentionAutocomplete } from "./MentionAutocomplete";
import { useRealtime } from "./realtime";
import {
  applyThreadReadStateToViewerStates,
  replaceRootThreadViewerStatesFromMessages,
  seedRootThreadViewerStates,
  viewerThreadStateForRoot,
  type RootThreadViewerStates,
  type ViewerThreadIndicator,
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
import {
  useAttachmentDrafts,
  type AttachmentDraftController,
} from "./use-attachment-drafts";
import { useReadMarker } from "./use-read-marker";

export type MessageStreamScope =
  | {
      kind: "conversation";
      conversationId: string;
      onRefreshConversations: () => Promise<ConversationSummary[] | null>;
      onConversationReadState?: (state: ConversationReadState) => void;
    }
  | {
      kind: "new_dm";
      recipient: MemberDirectoryEntry;
      onRefreshConversations: () => Promise<ConversationSummary[] | null>;
      onDirectMessageSent?: (
        conversation: ConversationSummary,
        message: Message,
      ) => void | Promise<void>;
    }
  | {
      kind: "thread";
      conversationId: string;
      rootMessageId: string;
      onRootUpdated: (rootMessageId: string, summary: ThreadSummary) => void;
      onRootMessageChanged: (message: Message) => void;
      onThreadReadState?: (state: ThreadReadState) => void;
    };

export interface UseMessageStreamOptions {
  scope: MessageStreamScope;
  session: AuthSessionResponse;
  mentionCandidates: readonly MemberDirectoryEntry[];
  mentionListboxId: string;
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
}

export interface MessageStreamOlderState {
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  load: () => void;
}

export interface MessageStreamComposerController {
  draft: string;
  bodyError: string | null;
  sending: boolean;
  composerDisabled: boolean;
  sendDisabled: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  attachmentDrafts: AttachmentDraftController;
  mention: ReturnType<typeof useMentionAutocomplete>;
  submit: () => void;
  applyFormat: (action: MarkdownFormatAction) => void;
  insertMention: () => void;
  handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}

export interface MessageStreamController {
  loading: boolean;
  loadError: string | null;
  retryLoad: () => void;
  entries: readonly TimelineEntry[];
  root: Message | null;
  rootEntry: SentEntry | null;
  rootTombstoned: boolean;
  older: MessageStreamOlderState;
  sending: boolean;
  retry: (entry: LocalEntry) => void;
  editMessage: (messageId: string, body: string) => Promise<void>;
  deleteMessage: (messageId: string) => Promise<void>;
  addReaction: (messageId: string, emoji: string) => Promise<void>;
  removeReaction: (messageId: string, emoji: string) => Promise<void>;
  handleRootUpdated: (rootMessageId: string, summary: ThreadSummary) => void;
  handleRootMessageChanged: (message: Message) => void;
  handleThreadReadState: (state: ThreadReadState) => void;
  viewerThreadStateFor: (message: Message) => ViewerThreadIndicator | null;
  composer: MessageStreamComposerController;
}

interface LoadNewestOptions {
  /** Live sequence gap detected: replace the loaded window with the newest page. */
  resync?: boolean;
  /** Whether a stale partial fetch may trigger one automatic follow-up fetch. */
  allowRefetch?: boolean;
  /** Reconnect/gap: replace live viewer indicators with the fresh authoritative page. */
  refreshViewerStates?: boolean;
  /** Initial load (or empty-root reconnect): surface errors and clear loading state. */
  surfaceError?: boolean;
  signal?: AbortSignal;
}

interface ScopeLoadedPage {
  messages: Message[];
  nextCursor: string | null;
  latestSequence: number;
  applyMeta?: () => void;
}

interface ScopeOlderPage {
  messages: Message[];
  nextCursor: string | null;
  applyMeta?: () => void;
}

interface ScopeSendOutcome {
  observedSequence: number | null;
  commit: () => void;
  afterCommit: () => Promise<void>;
}

type StreamMessageEvent =
  | MessageCreatedEvent
  | MessageUpdatedEvent
  | MessageDeletedEvent
  | ReactionUpdatedEvent;

/**
 * Internal per-scope adapter isolating Conversation, New DM, and Thread
 * specifics behind one contract so `useMessageStream` avoids repeated
 * `scopeKind` cascades.
 */
interface MessageStreamScopeAdapter {
  readonly conversationId: string | null;
  readonly requiresInitialLoad: boolean;
  readonly refreshViewerStatesOnReconnect: boolean;
  readonly loadErrorMessage: string;
  readonly olderErrorMessage: string;
  readonly sendErrorMessage: string;
  isComposerBlocked(root: Message | null, rootTombstoned: boolean): boolean;
  isReadMarkerEnabled(root: Message | null): boolean;
  newestReadableSequence(
    loaded: boolean,
    root: Message | null,
    entries: readonly TimelineEntry[],
  ): number | null;
  shouldSurfaceReconnectError(root: Message | null): boolean;
  loadInitial(signal?: AbortSignal): Promise<ScopeLoadedPage | null>;
  commitNewestPage(
    pageMessages: readonly Message[],
    mergedEntries: TimelineEntry[],
    options: { refreshViewerStates: boolean },
  ): void;
  loadOlder(cursor: string): Promise<ScopeOlderPage | null>;
  commitOlderPage(pageMessages: readonly Message[], mergedEntries: TimelineEntry[]): void;
  send(entry: LocalEntry, attachmentIds: string[]): Promise<ScopeSendOutcome>;
  applyMutation(message: Message, rootThread: ThreadSummary | null): void;
  markRead(sequence: number): Promise<number | null>;
  handleReadStateEvent(payload: ReadStateUpdatedPayload): void;
  handleMessageEvent(
    event: StreamMessageEvent,
    context: { known: boolean; unseenNewer: boolean; requestReload: () => void },
  ): void;
}

/** Root Messages from timeline entries, for seeding viewer Thread indicator state. */
function rootMessagesFromEntries(entries: readonly TimelineEntry[]): Message[] {
  return entries.flatMap((entry) =>
    entry.kind === "sent" && entry.message.rootMessageId === null ? [entry.message] : [],
  );
}

function resetKeyForScope(scope: MessageStreamScope): string {
  switch (scope.kind) {
    case "conversation":
      return `conversation:${scope.conversationId}`;
    case "new_dm":
      return `new_dm:${scope.recipient.id}`;
    case "thread":
      return `thread:${scope.conversationId}:${scope.rootMessageId}`;
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

/**
 * Deep Web Message-stream controller backing both Conversation timelines
 * (Channels, existing DMs, and new-DM compose) and inline Thread panels.
 *
 * Encapsulates history loading, older-page cursor pagination, optimistic
 * send/retry with client idempotency reconciliation, edit/delete/Reaction
 * mutations (including `409 message_deleted` refetch), realtime event
 * reconciliation, Conversation sequence-gap resync, reconnect recovery,
 * Read-position advancement scheduling, Attachment drafts, and `@handle`
 * Mention autocomplete. Pure timeline and viewer-state reducers stay internal.
 */
export function useMessageStream({
  scope,
  session,
  mentionCandidates,
  mentionListboxId,
  onSignedOut,
  onAccessLost,
}: UseMessageStreamOptions): MessageStreamController {
  const scopeKind = scope.kind;
  const conversationId =
    scope.kind === "conversation" || scope.kind === "thread" ? scope.conversationId : null;
  const rootMessageId = scope.kind === "thread" ? scope.rootMessageId : null;
  const recipientId = scope.kind === "new_dm" ? scope.recipient.id : null;
  const userId = session.user.id;

  const { subscribe, reconnectCount } = useRealtime();
  const attachmentDrafts = useAttachmentDrafts({
    resetKey: resetKeyForScope(scope),
    onUnauthorized: onSignedOut,
  });

  // Keep volatile callback props in refs so effects depend only on primitive scope keys.
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  const onAccessLostRef = useRef(onAccessLost);
  onAccessLostRef.current = onAccessLost;

  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const entriesRef = useRef<TimelineEntry[]>([]);
  const [root, setRoot] = useState<Message | null>(null);
  const rootRef = useRef<Message | null>(null);
  const rootThreadRef = useRef<ThreadSummary | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  /** Highest Conversation sequence observed from newest-page fetches and live events. */
  const observedSequenceRef = useRef<number | null>(null);
  const [loading, setLoading] = useState<boolean>(() => scopeKind !== "new_dm");
  const loadingRef = useRef<boolean>(scopeKind !== "new_dm");
  const [loaded, setLoaded] = useState<boolean>(() => scopeKind === "new_dm");
  const loadedRef = useRef<boolean>(scopeKind === "new_dm");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [knownReadSequence, setKnownReadSequence] = useState<number | null>(null);
  const [viewerThreadStates, setViewerThreadStates] = useState<RootThreadViewerStates>({});
  const viewerThreadStatesRef = useRef<RootThreadViewerStates>({});
  /** Authoritative root Thread summaries learned from live Reply events or ThreadPanel. */
  const pendingRootThreadsRef = useRef<Map<string, ThreadSummary>>(new Map());

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const newestReloadSeq = useRef(0);
  const streamGenerationRef = useRef(0);
  const seenReconnectCount = useRef(reconnectCount);

  const rootTombstoned = root !== null && root.deletedAt !== null;

  const commitEntries = useCallback((next: TimelineEntry[]): void => {
    entriesRef.current = next;
    setEntries(next);
  }, []);

  const commitNextCursor = useCallback((next: string | null): void => {
    nextCursorRef.current = next;
    setNextCursor(next);
  }, []);

  const commitViewerThreadStates = useCallback((next: RootThreadViewerStates): void => {
    viewerThreadStatesRef.current = next;
    setViewerThreadStates(next);
  }, []);

  const seedViewerStates = useCallback(
    (messages: readonly Message[]): void => {
      const current = viewerThreadStatesRef.current;
      const next = seedRootThreadViewerStates(current, messages);
      if (next !== current) {
        commitViewerThreadStates(next);
      }
    },
    [commitViewerThreadStates],
  );

  const replaceViewerStatesFromPage = useCallback(
    (messages: readonly Message[]): void => {
      const rootsFromEntries = rootMessagesFromEntries(entriesRef.current);
      commitViewerThreadStates(
        seedRootThreadViewerStates(
          replaceRootThreadViewerStatesFromMessages(messages),
          rootsFromEntries,
        ),
      );
    },
    [commitViewerThreadStates],
  );

  const applyThreadReadState = useCallback(
    (state: ThreadReadState): void => {
      const current = viewerThreadStatesRef.current;
      const next = applyThreadReadStateToViewerStates(current, state);
      if (next !== current) {
        commitViewerThreadStates(next);
      }
    },
    [commitViewerThreadStates],
  );

  const applyThreadState = useCallback((state: ThreadReadState): void => {
    const handledSequence = state.participant
      ? (state.readSequence ?? 0)
      : state.latestSequence;
    setKnownReadSequence((previous) => Math.max(previous ?? 0, handledSequence));
    const currentScope = scopeRef.current;
    if (currentScope.kind === "thread") {
      currentScope.onThreadReadState?.(state);
    }
  }, []);

  const recordRootThread = useCallback((targetRootId: string, summary: ThreadSummary): void => {
    const existing = pendingRootThreadsRef.current.get(targetRootId) ?? null;
    const merged = mergeThreadSummaries(existing, summary);
    if (merged !== null) {
      pendingRootThreadsRef.current.set(targetRootId, merged);
    }
  }, []);

  const applyPendingRootThreads = useCallback((current: TimelineEntry[]): TimelineEntry[] => {
    let next = current;
    for (const [targetRootId, summary] of pendingRootThreadsRef.current) {
      next = applyRootThreadUpdate(next, targetRootId, summary).entries;
    }
    return next;
  }, []);

  const applyThreadMetadata = useCallback(
    (summary: ThreadSummary): void => {
      if (rootMessageId === null) {
        return;
      }
      const merged = mergeThreadSummaries(rootThreadRef.current, summary);
      if (merged === null) {
        return;
      }
      rootThreadRef.current = merged;
      const currentRoot = rootRef.current;
      if (currentRoot !== null) {
        const nextThread = mergeThreadSummaries(currentRoot.thread, merged) ?? merged;
        if (nextThread !== currentRoot.thread) {
          const nextRoot = { ...currentRoot, thread: nextThread };
          rootRef.current = nextRoot;
          setRoot(nextRoot);
        }
      }
      const currentScope = scopeRef.current;
      if (currentScope.kind === "thread") {
        currentScope.onRootUpdated(rootMessageId, merged);
      }
    },
    [rootMessageId],
  );

  const applyRootSnapshot = useCallback(
    (incoming: Message): void => {
      if (rootMessageId === null || incoming.id !== rootMessageId) {
        return;
      }
      const nextRoot = reconcileMessageSnapshot(rootRef.current, incoming, userId);
      rootThreadRef.current = nextRoot.thread;
      rootRef.current = nextRoot;
      setRoot(nextRoot);
      const currentScope = scopeRef.current;
      if (currentScope.kind === "thread") {
        if (nextRoot.thread !== null) {
          currentScope.onRootUpdated(rootMessageId, nextRoot.thread);
        }
        currentScope.onRootMessageChanged(nextRoot);
      }
    },
    [rootMessageId, userId],
  );

  const handleRootUpdated = useCallback(
    (targetRootId: string, summary: ThreadSummary): void => {
      recordRootThread(targetRootId, summary);
      if (!loadedRef.current) {
        return;
      }
      const updated = applyRootThreadUpdate(entriesRef.current, targetRootId, summary);
      if (updated.matched) {
        commitEntries(updated.entries);
      }
    },
    [commitEntries, recordRootThread],
  );

  const handleRootMessageChanged = useCallback(
    (message: Message): void => {
      if (message.rootMessageId !== null) {
        return;
      }
      seedViewerStates([message]);
      if (!loadedRef.current) {
        return;
      }
      commitEntries(
        applyPendingRootThreads(reconcileMessage(entriesRef.current, message, userId)),
      );
    },
    [applyPendingRootThreads, commitEntries, seedViewerStates, userId],
  );

  const handleThreadReadState = useCallback(
    (state: ThreadReadState): void => {
      applyThreadReadState(state);
    },
    [applyThreadReadState],
  );

  const handleMessageMutationError = useCallback(async (error: unknown): Promise<never> => {
    if (error instanceof ApiRequestError) {
      if (error.status === 401) {
        onSignedOutRef.current();
      } else if (
        error.code === "channel_member_required" ||
        error.code === "channel_not_found" ||
        error.code === "message_not_found" ||
        error.code === "forbidden"
      ) {
        await onAccessLostRef.current();
      }
    }
    throw error;
  }, []);

  const adapter = useMemo<MessageStreamScopeAdapter>(() => {
    const commitConversationMessage = (message: Message): void => {
      commitEntries(
        applyPendingRootThreads(reconcileMessage(entriesRef.current, message, userId)),
      );
    };

    const applyConversationRootThread = (
      eventRootId: string,
      rootThread: ThreadSummary | null,
    ): void => {
      if (rootThread === null) {
        return;
      }
      recordRootThread(eventRootId, rootThread);
      const updated = applyRootThreadUpdate(entriesRef.current, eventRootId, rootThread);
      if (updated.matched) {
        commitEntries(updated.entries);
      }
    };

    if (scopeKind === "conversation" && conversationId !== null) {
      return {
        conversationId,
        requiresInitialLoad: true,
        refreshViewerStatesOnReconnect: true,
        loadErrorMessage: "Could not load messages. Please try again.",
        olderErrorMessage: "Could not load older messages. Please try again.",
        sendErrorMessage: "Could not send the message. Please try again.",
        isComposerBlocked: () => false,
        isReadMarkerEnabled: () => true,
        newestReadableSequence: (isLoaded, _root, currentEntries) =>
          isLoaded ? newestSentSequence(currentEntries) : null,
        shouldSurfaceReconnectError: () => false,
        async loadInitial(signal) {
          const result = await fetchMessages(conversationId, { signal });
          return {
            messages: result.messages,
            nextCursor: result.nextCursor,
            latestSequence: result.latestSequence,
          };
        },
        commitNewestPage(pageMessages, mergedEntries, { refreshViewerStates }) {
          if (refreshViewerStates) {
            replaceViewerStatesFromPage(pageMessages);
          } else {
            seedViewerStates(pageMessages);
          }
          commitEntries(applyPendingRootThreads(mergedEntries));
          seedViewerStates(rootMessagesFromEntries(mergedEntries));
        },
        async loadOlder(cursor) {
          const result = await fetchMessages(conversationId, { before: cursor });
          return { messages: result.messages, nextCursor: result.nextCursor };
        },
        commitOlderPage(pageMessages, mergedEntries) {
          seedViewerStates(pageMessages);
          commitEntries(applyPendingRootThreads(mergedEntries));
        },
        async send(entry, attachmentIds) {
          const result = await sendMessage(conversationId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
            attachmentIds,
          });
          return {
            observedSequence: result.message.sequence,
            commit: () => commitConversationMessage(result.message),
            afterCommit: async () => {
              const currentScope = scopeRef.current;
              if (currentScope.kind === "conversation") {
                await currentScope.onRefreshConversations();
              }
            },
          };
        },
        applyMutation: (message) => commitConversationMessage(message),
        async markRead(sequence) {
          const result = await markConversationReadRequest(conversationId, { sequence });
          const currentScope = scopeRef.current;
          if (currentScope.kind === "conversation") {
            currentScope.onConversationReadState?.(result.readState);
          }
          return result.readState.readSequence;
        },
        handleReadStateEvent(payload) {
          if (payload.conversationReadState !== null) {
            const state = payload.conversationReadState;
            setKnownReadSequence((previous) => Math.max(previous ?? 0, state.readSequence));
          }
          if (payload.threadReadState !== null) {
            applyThreadReadState(payload.threadReadState);
          }
        },
        handleMessageEvent(event, { known, unseenNewer, requestReload }) {
          const { message, rootMessageId: eventRootId } = event.payload;
          if (event.type === "message.created") {
            if (eventRootId === null) {
              seedViewerStates([message]);
              commitConversationMessage(message);
            } else {
              applyConversationRootThread(eventRootId, event.payload.rootThread);
            }
            return;
          }
          if (event.type === "message.updated" || event.type === "message.deleted") {
            if (eventRootId === null) {
              if (known || unseenNewer) {
                seedViewerStates([message]);
                commitConversationMessage(message);
              }
            } else {
              applyConversationRootThread(eventRootId, event.payload.rootThread);
            }
            return;
          }
          if (eventRootId === null) {
            if (known) {
              seedViewerStates([message]);
              commitConversationMessage(message);
            } else if (unseenNewer) {
              requestReload();
            }
          }
        },
      };
    }

    if (scopeKind === "thread" && conversationId !== null && rootMessageId !== null) {
      return {
        conversationId,
        requiresInitialLoad: true,
        refreshViewerStatesOnReconnect: false,
        loadErrorMessage: "Could not load this Thread. Please try again.",
        olderErrorMessage: "Could not load older replies. Please try again.",
        sendErrorMessage: "Could not send the reply. Please try again.",
        isComposerBlocked: (currentRoot, isTombstoned) => currentRoot === null || isTombstoned,
        isReadMarkerEnabled: (currentRoot) => currentRoot !== null,
        newestReadableSequence: (_isLoaded, currentRoot, currentEntries) =>
          currentRoot === null
            ? null
            : Math.max(currentRoot.sequence, newestSentSequence(currentEntries) ?? 0),
        shouldSurfaceReconnectError: (currentRoot) => currentRoot === null,
        async loadInitial(signal) {
          const result = await fetchThread(conversationId, rootMessageId, { signal });
          return {
            messages: result.replies,
            nextCursor: result.nextCursor,
            latestSequence: result.latestSequence,
            applyMeta: () => {
              applyRootSnapshot(result.root);
              applyThreadState(result.threadState);
            },
          };
        },
        commitNewestPage(_pageMessages, mergedEntries) {
          commitEntries(mergedEntries);
        },
        async loadOlder(cursor) {
          const result = await fetchThread(conversationId, rootMessageId, { before: cursor });
          return {
            messages: result.replies,
            nextCursor: result.nextCursor,
            applyMeta: () => {
              applyRootSnapshot(result.root);
              applyThreadState(result.threadState);
            },
          };
        },
        commitOlderPage(_pageMessages, mergedEntries) {
          commitEntries(mergedEntries);
        },
        async send(entry, attachmentIds) {
          const result = await sendReply(conversationId, rootMessageId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
            attachmentIds,
          });
          return {
            observedSequence: result.message.sequence,
            commit: () => {
              commitEntries(reconcileMessage(entriesRef.current, result.message, userId));
              applyThreadMetadata(result.thread);
            },
            afterCommit: async () => {},
          };
        },
        applyMutation(message, rootThread) {
          if (message.id === rootMessageId) {
            applyRootSnapshot(message);
            return;
          }
          commitEntries(reconcileMessage(entriesRef.current, message, userId));
          if (rootThread !== null) {
            applyThreadMetadata(rootThread);
          }
        },
        async markRead(sequence) {
          const result = await markThreadReadRequest(conversationId, rootMessageId, { sequence });
          applyThreadState(result.threadState);
          return result.threadState.participant
            ? (result.threadState.readSequence ?? sequence)
            : sequence;
        },
        handleReadStateEvent(payload) {
          const state = payload.threadReadState;
          if (state !== null && state.rootMessageId === rootMessageId) {
            applyThreadState(state);
          }
        },
        handleMessageEvent(event, { known, unseenNewer }) {
          const { message, rootMessageId: eventRootId } = event.payload;
          if (event.type === "message.created") {
            if (eventRootId !== rootMessageId) {
              return;
            }
            if (event.payload.rootThread !== null) {
              applyThreadMetadata(event.payload.rootThread);
            }
            if (message.rootMessageId !== null) {
              commitEntries(reconcileMessage(entriesRef.current, message, userId));
            }
            return;
          }
          if (event.type === "message.updated" || event.type === "message.deleted") {
            if (eventRootId === null) {
              if (message.id === rootMessageId) {
                applyRootSnapshot(message);
              }
            } else if (eventRootId === rootMessageId) {
              if (event.payload.rootThread !== null) {
                applyThreadMetadata(event.payload.rootThread);
              }
              if (message.rootMessageId !== null && (known || unseenNewer)) {
                commitEntries(reconcileMessage(entriesRef.current, message, userId));
              }
            }
            return;
          }
          if (eventRootId === null) {
            if (message.id === rootMessageId) {
              applyRootSnapshot(message);
            }
          } else if (eventRootId === rootMessageId && (known || unseenNewer)) {
            commitEntries(reconcileMessage(entriesRef.current, message, userId));
          }
        },
      };
    }

    return {
      conversationId: null,
      requiresInitialLoad: false,
      refreshViewerStatesOnReconnect: false,
      loadErrorMessage: "Could not load messages. Please try again.",
      olderErrorMessage: "Could not load older messages. Please try again.",
      sendErrorMessage: "Could not send the message. Please try again.",
      isComposerBlocked: () => false,
      isReadMarkerEnabled: () => false,
      newestReadableSequence: () => null,
      shouldSurfaceReconnectError: () => false,
      loadInitial: async () => null,
      commitNewestPage: () => {},
      loadOlder: async () => null,
      commitOlderPage: () => {},
      async send(entry, attachmentIds) {
        const currentScope = scopeRef.current;
        const targetRecipientId =
          currentScope.kind === "new_dm" ? currentScope.recipient.id : recipientId ?? "";
        const result = await sendDirectMessage(targetRecipientId, {
          body: entry.body,
          clientMessageId: entry.clientMessageId,
          attachmentIds,
        });
        return {
          observedSequence: null,
          commit: () => commitConversationMessage(result.message),
          afterCommit: async () => {
            const latestScope = scopeRef.current;
            if (latestScope.kind === "new_dm") {
              await latestScope.onRefreshConversations();
              if (latestScope.onDirectMessageSent !== undefined) {
                await latestScope.onDirectMessageSent(result.conversation, result.message);
              }
            }
          },
        };
      },
      applyMutation: (message) => commitConversationMessage(message),
      markRead: async () => null,
      handleReadStateEvent: () => {},
      handleMessageEvent: () => {},
    };
  }, [
    scopeKind,
    conversationId,
    rootMessageId,
    recipientId,
    userId,
    applyPendingRootThreads,
    applyRootSnapshot,
    applyThreadMetadata,
    applyThreadReadState,
    applyThreadState,
    commitEntries,
    recordRootThread,
    replaceViewerStatesFromPage,
    seedViewerStates,
  ]);

  const composerDisabled = sending || !loaded || adapter.isComposerBlocked(root, rootTombstoned);
  const sendDisabled = composerDisabled || attachmentDrafts.uploading || attachmentDrafts.hasFailed;

  const loadNewest = useCallback(
    async (options: LoadNewestOptions = {}): Promise<void> => {
      if (!adapter.requiresInitialLoad) {
        return;
      }
      const seq = ++newestReloadSeq.current;
      const surfaceError = options.surfaceError === true;
      try {
        const page = await adapter.loadInitial(options.signal);
        if (page === null || seq !== newestReloadSeq.current || options.signal?.aborted === true) {
          return;
        }
        page.applyMeta?.();
        observedSequenceRef.current = trackObservedSequence(
          observedSequenceRef.current,
          page.latestSequence,
        );
        const merged = mergeFetchedNewestPage(
          entriesRef.current,
          nextCursorRef.current,
          { messages: page.messages, nextCursor: page.nextCursor },
          userId,
          { resync: options.resync === true },
        );
        adapter.commitNewestPage(page.messages, merged.entries, {
          refreshViewerStates: options.resync === true || options.refreshViewerStates === true,
        });
        commitNextCursor(merged.nextCursor);
        setLoadError(null);
        loadedRef.current = true;
        setLoaded(true);
        loadingRef.current = false;
        setLoading(false);
        if (merged.needsRefetch && options.allowRefetch !== false) {
          void loadNewest({ allowRefetch: false });
        }
      } catch (error) {
        if (seq !== newestReloadSeq.current || options.signal?.aborted === true) {
          return;
        }
        if (surfaceError) {
          loadingRef.current = false;
          setLoading(false);
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOutRef.current();
            return;
          }
          if (surfaceError) {
            setLoadError(error.message);
          }
          if (error.status === 403 || error.status === 404) {
            await onAccessLostRef.current();
          }
          return;
        }
        if (surfaceError) {
          setLoadError(adapter.loadErrorMessage);
        }
      }
    },
    [adapter, userId, commitNextCursor],
  );

  const editMessage = useCallback(
    async (messageId: string, body: string): Promise<void> => {
      try {
        const result = await editMessageRequest(messageId, body);
        adapter.applyMutation(result.message, result.rootThread);
      } catch (error) {
        await handleMessageMutationError(error);
      }
    },
    [adapter, handleMessageMutationError],
  );

  const deleteMessage = useCallback(
    async (messageId: string): Promise<void> => {
      try {
        const result = await deleteMessageRequest(messageId);
        adapter.applyMutation(result.message, result.rootThread);
      } catch (error) {
        await handleMessageMutationError(error);
      }
    },
    [adapter, handleMessageMutationError],
  );

  const handleReaction = useCallback(
    async (messageId: string, emoji: string, action: "add" | "remove"): Promise<void> => {
      try {
        const result =
          action === "add"
            ? await addReactionRequest(messageId, emoji)
            : await removeReactionRequest(messageId, emoji);
        adapter.applyMutation(result.message, null);
      } catch (error) {
        if (error instanceof ApiRequestError && error.code === "message_deleted") {
          void loadNewest();
        }
        await handleMessageMutationError(error);
      }
    },
    [adapter, handleMessageMutationError, loadNewest],
  );

  const addReaction = useCallback(
    (messageId: string, emoji: string): Promise<void> => handleReaction(messageId, emoji, "add"),
    [handleReaction],
  );

  const removeReaction = useCallback(
    (messageId: string, emoji: string): Promise<void> =>
      handleReaction(messageId, emoji, "remove"),
    [handleReaction],
  );

  // Clear cached cross-panel root Thread summaries when switching Conversations.
  useEffect(() => {
    pendingRootThreadsRef.current = new Map();
  }, [adapter]);

  // Initial load & reset on scope change or manual retry.
  useEffect(() => {
    const controller = new AbortController();
    streamGenerationRef.current += 1;
    newestReloadSeq.current += 1;
    observedSequenceRef.current = null;
    rootThreadRef.current = null;
    rootRef.current = null;
    setRoot(null);
    entriesRef.current = [];
    setEntries([]);
    nextCursorRef.current = null;
    setNextCursor(null);
    setKnownReadSequence(null);
    commitViewerThreadStates({});
    setLoadError(null);
    setOlderError(null);
    setLoadingOlder(false);
    setBodyError(null);
    setDraft("");
    setSending(false);

    if (!adapter.requiresInitialLoad) {
      loadingRef.current = false;
      setLoading(false);
      loadedRef.current = true;
      setLoaded(true);
      return () => {
        controller.abort();
      };
    }

    loadingRef.current = true;
    setLoading(true);
    loadedRef.current = false;
    setLoaded(false);
    void loadNewest({ surfaceError: true, signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [adapter, loadAttempt, loadNewest, commitViewerThreadStates]);

  // Realtime event reconciliation, sequence-gap resync, and access-loss handling.
  useEffect(() => {
    const activeConversationId = adapter.conversationId;
    if (activeConversationId === null) {
      return;
    }
    return subscribe((event) => {
      if (event.type === "conversation.updated") {
        if (event.payload.conversationId === activeConversationId && event.payload.removed) {
          void onAccessLostRef.current();
        }
        return;
      }
      if (event.type === "read-state.updated") {
        if (event.payload.conversationId === activeConversationId) {
          adapter.handleReadStateEvent(event.payload);
        }
        return;
      }
      if (
        event.type !== "message.created" &&
        event.type !== "message.updated" &&
        event.type !== "message.deleted" &&
        event.type !== "reaction.updated"
      ) {
        return;
      }
      if (event.payload.conversationId !== activeConversationId) {
        return;
      }

      const previousFrontier = observedSequenceRef.current;
      const { sequence, message } = event.payload;
      const gap = isNewerSequenceGap(previousFrontier, sequence);
      observedSequenceRef.current = trackObservedSequence(previousFrontier, sequence);

      const known = entriesRef.current.some(
        (entry) => entry.kind === "sent" && entry.message.id === message.id,
      );
      const unseenNewer = previousFrontier === null || sequence > previousFrontier;
      adapter.handleMessageEvent(event, {
        known,
        unseenNewer,
        requestReload: () => {
          void loadNewest();
        },
      });

      if (gap && !loadingRef.current) {
        void loadNewest({ resync: true });
      }
    });
  }, [adapter, subscribe, loadNewest]);

  // Reconnect recovery: re-fetch the newest page so missed events are recovered.
  useEffect(() => {
    if (adapter.conversationId === null) {
      seenReconnectCount.current = reconnectCount;
      return;
    }
    if (reconnectCount === seenReconnectCount.current) {
      return;
    }
    seenReconnectCount.current = reconnectCount;
    if (loadingRef.current) {
      return;
    }
    void loadNewest({
      refreshViewerStates: adapter.refreshViewerStatesOnReconnect,
      surfaceError: adapter.shouldSurfaceReconnectError(rootRef.current),
    });
  }, [adapter, reconnectCount, loadNewest]);

  const deliver = useCallback(
    async (entry: LocalEntry): Promise<void> => {
      const generation = streamGenerationRef.current;
      setSending(true);
      try {
        const attachmentIds = entry.attachments.map((attachment) => attachment.id);
        const delivered = await adapter.send(entry, attachmentIds);
        if (generation !== streamGenerationRef.current) {
          return;
        }
        if (delivered.observedSequence !== null) {
          observedSequenceRef.current = trackObservedSequence(
            observedSequenceRef.current,
            delivered.observedSequence,
          );
        }
        delivered.commit();
        setBodyError(null);
        await delivered.afterCommit();
      } catch (error) {
        if (generation !== streamGenerationRef.current) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOutRef.current();
            return;
          }
          commitEntries(
            patchLocal(entriesRef.current, entry.clientMessageId, {
              state: "failed",
              error: error.message,
            }),
          );
          if (error.status === 403 || error.status === 404) {
            await onAccessLostRef.current();
          }
          return;
        }
        commitEntries(
          patchLocal(entriesRef.current, entry.clientMessageId, {
            state: "failed",
            error: adapter.sendErrorMessage,
          }),
        );
      } finally {
        if (generation === streamGenerationRef.current) {
          setSending(false);
        }
      }
    },
    [adapter, commitEntries],
  );

  const handleSend = useCallback(async (): Promise<void> => {
    if (composerDisabled || attachmentDrafts.uploading || attachmentDrafts.hasFailed) {
      return;
    }
    const uploadedAttachments = attachmentDrafts.attachments.flatMap((item) =>
      item.state === "uploaded" && item.attachment !== null ? [item.attachment] : [],
    );
    const validation = validateMessageComposition(draft, uploadedAttachments.length);
    if (!validation.ok) {
      setBodyError(validation.message);
      textareaRef.current?.focus();
      return;
    }
    const optimistic: LocalEntry = {
      kind: "local",
      clientMessageId: createClientMessageId(),
      body: validation.value,
      attachments: uploadedAttachments,
      author: {
        id: session.user.id,
        handle: session.user.handle,
        displayName: session.user.displayName,
        avatar: session.user.avatar,
      },
      createdAt: new Date().toISOString(),
      state: "pending",
      error: null,
    };
    setBodyError(null);
    setDraft("");
    attachmentDrafts.clear();
    commitEntries(normalizeEntries([...entriesRef.current, optimistic]));
    await deliver(optimistic);
  }, [
    composerDisabled,
    attachmentDrafts,
    draft,
    session.user,
    commitEntries,
    deliver,
  ]);

  const handleRetry = useCallback(
    (entry: LocalEntry): void => {
      if (sending || composerDisabled) {
        return;
      }
      commitEntries(
        patchLocal(entriesRef.current, entry.clientMessageId, {
          state: "pending",
          error: null,
        }),
      );
      void deliver({ ...entry, state: "pending", error: null });
    },
    [sending, composerDisabled, commitEntries, deliver],
  );

  const handleLoadOlder = useCallback(async (): Promise<void> => {
    const cursor = nextCursorRef.current;
    if (loadingOlder || cursor === null || !adapter.requiresInitialLoad) {
      return;
    }
    const generation = streamGenerationRef.current;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const page = await adapter.loadOlder(cursor);
      if (page === null || generation !== streamGenerationRef.current) {
        return;
      }
      page.applyMeta?.();
      let nextEntries = entriesRef.current;
      for (const message of page.messages) {
        nextEntries = reconcileMessage(nextEntries, message, userId);
      }
      adapter.commitOlderPage(page.messages, nextEntries);
      commitNextCursor(page.nextCursor);
    } catch (error) {
      if (generation !== streamGenerationRef.current) {
        return;
      }
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOutRef.current();
          return;
        }
        setOlderError(error.message);
        if (error.status === 403 || error.status === 404) {
          await onAccessLostRef.current();
        }
        return;
      }
      setOlderError(adapter.olderErrorMessage);
    } finally {
      if (generation === streamGenerationRef.current) {
        setLoadingOlder(false);
      }
    }
  }, [loadingOlder, adapter, userId, commitNextCursor]);

  const mention = useMentionAutocomplete({
    listboxId: mentionListboxId,
    value: draft,
    candidates: mentionCandidates,
    disabled: composerDisabled,
    textareaRef,
    onChange: (next) => {
      setDraft(next);
      if (bodyError !== null) {
        setBodyError(null);
      }
    },
  });

  const applyComposerEdit = useCallback(
    (edit: { value: string; selectionStart: number; selectionEnd: number }): void => {
      setDraft(edit.value);
      if (bodyError !== null) {
        setBodyError(null);
      }
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (textarea === null) {
          return;
        }
        textarea.focus();
        textarea.setSelectionRange(edit.selectionStart, edit.selectionEnd);
        mention.syncCaret();
      });
    },
    [bodyError, mention],
  );

  const applyFormat = useCallback(
    (action: MarkdownFormatAction): void => {
      if (composerDisabled) {
        return;
      }
      const textarea = textareaRef.current;
      const start = textarea?.selectionStart ?? draft.length;
      const end = textarea?.selectionEnd ?? draft.length;
      applyComposerEdit(applyMarkdownFormat(draft, start, end, action));
    },
    [applyComposerEdit, composerDisabled, draft],
  );

  const insertMention = useCallback((): void => {
    if (composerDisabled) {
      return;
    }
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? draft.length;
    const end = textarea?.selectionEnd ?? draft.length;
    applyComposerEdit(insertMentionTrigger(draft, start, end));
  }, [applyComposerEdit, composerDisabled, draft]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): void => {
      if (mention.handleKeyDown(event)) {
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey && !event.nativeEvent.isComposing) {
        const key = event.key.toLowerCase();
        if (key === "b" && !event.shiftKey) {
          event.preventDefault();
          applyFormat("bold");
          return;
        }
        if (key === "i" && !event.shiftKey) {
          event.preventDefault();
          applyFormat("italic");
          return;
        }
        if (key === "x" && event.shiftKey) {
          event.preventDefault();
          applyFormat("strike");
          return;
        }
        if (key === "e" && !event.shiftKey) {
          event.preventDefault();
          applyFormat("inline-code");
          return;
        }
        if ((key === "9" || key === "(") && event.shiftKey) {
          event.preventDefault();
          applyFormat("blockquote");
          return;
        }
      }
      if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
        return;
      }
      event.preventDefault();
      void handleSend();
    },
    [mention, applyFormat, handleSend],
  );

  // Read-position advancement scheduling (Conversation or Thread).
  const newestLoadedSequence = adapter.newestReadableSequence(loaded, root, entries);

  const advanceRead = useCallback(
    async (sequence: number): Promise<number | null> => {
      try {
        return await adapter.markRead(sequence);
      } catch (error) {
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOutRef.current();
          } else if (error.status === 403 || error.status === 404) {
            void onAccessLostRef.current();
          }
        }
        return null;
      }
    },
    [adapter],
  );

  const handleReadAdvanced = useCallback((sequence: number): void => {
    setKnownReadSequence((previous) => Math.max(previous ?? 0, sequence));
  }, []);

  useReadMarker({
    enabled: adapter.isReadMarkerEnabled(root),
    newestSequence: newestLoadedSequence,
    knownReadSequence,
    advance: advanceRead,
    onAdvanced: handleReadAdvanced,
  });

  const retryLoad = useCallback((): void => {
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  const submit = useCallback((): void => {
    void handleSend();
  }, [handleSend]);

  const loadOlder = useCallback((): void => {
    void handleLoadOlder();
  }, [handleLoadOlder]);

  const viewerThreadStateFor = useCallback(
    (message: Message): ViewerThreadIndicator | null =>
      message.rootMessageId === null
        ? viewerThreadStateForRoot(viewerThreadStates, message)
        : null,
    [viewerThreadStates],
  );

  return {
    loading,
    loadError,
    retryLoad,
    entries,
    root,
    rootEntry: root !== null ? sentEntry(root) : null,
    rootTombstoned,
    older: {
      hasMore: nextCursor !== null,
      loading: loadingOlder,
      error: olderError,
      load: loadOlder,
    },
    sending,
    retry: handleRetry,
    editMessage,
    deleteMessage,
    addReaction,
    removeReaction,
    handleRootUpdated,
    handleRootMessageChanged,
    handleThreadReadState,
    viewerThreadStateFor,
    composer: {
      draft,
      bodyError,
      sending,
      composerDisabled,
      sendDisabled,
      textareaRef,
      attachmentDrafts,
      mention,
      submit,
      applyFormat,
      insertMention,
      handleKeyDown,
    },
  };
}

export interface MessageStreamOlderPaginationProps {
  older: MessageStreamOlderState;
  noun: "messages" | "replies";
}

/** Shared older-history pagination control for Conversation timelines and Thread panels. */
export function MessageStreamOlderPagination({
  older,
  noun,
}: MessageStreamOlderPaginationProps): React.JSX.Element | null {
  if (!older.hasMore && !older.loading && older.error === null) {
    return null;
  }
  return (
    <div className="timeline-older">
      {older.error !== null ? (
        <>
          <div className="alert alert--error" role="alert">
            {older.error}
          </div>
          <button
            className="button button--ghost"
            type="button"
            disabled={older.loading}
            onClick={older.load}
          >
            {older.loading ? `Loading older ${noun}…` : "Try again"}
          </button>
        </>
      ) : older.loading ? (
        <p className="muted" role="status">
          Loading older {noun}…
        </p>
      ) : (
        <button className="button button--ghost" type="button" onClick={older.load}>
          Load older {noun}
        </button>
      )}
    </div>
  );
}

export interface MessageStreamComposerProps {
  controller: MessageStreamComposerController;
  className?: string;
  inputId: string;
  attachmentsInputId: string;
  errorId: string;
  hintId: string;
  ariaLabel: string;
  placeholder: string;
  submitLabel: string;
}

/**
 * Slack-style Message/Reply composer with 1:1 Markdown formatting toolbar,
 * auto-growing textarea, floating `@handle` popover above the box, Attachment
 * drafts, and Slack-green Send button.
 */
export function MessageStreamComposer({
  controller,
  className = "message-composer",
  inputId,
  attachmentsInputId,
  errorId,
  hintId,
  ariaLabel,
  placeholder,
  submitLabel,
}: MessageStreamComposerProps): React.JSX.Element {
  const {
    draft,
    bodyError,
    sending,
    composerDisabled,
    sendDisabled,
    textareaRef,
    attachmentDrafts,
    mention,
    submit,
    applyFormat,
    insertMention,
    handleKeyDown,
  } = controller;

  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea === null) {
      return;
    }
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
  }, [draft, textareaRef]);

  return (
    <div className="composer-dock">
      <form
        className={className}
        noValidate
        aria-busy={sending || attachmentDrafts.uploading}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {mention.open ? (
          <MentionSuggestions
            listboxId={mention.listboxId}
            options={mention.options}
            activeIndex={mention.activeIndex}
            onActive={mention.setActiveIndex}
            onChoose={mention.choose}
          />
        ) : null}

        {bodyError !== null ? (
          <p className="field-error" id={errorId} role="alert">
            {bodyError}
          </p>
        ) : null}

        <div className="slack-composer-box">
          <div className="composer-toolbar" role="toolbar" aria-label="Formatting">
            <button
              type="button"
              className="composer-tool-btn"
              title="Bold (⌘B)"
              aria-label="Bold"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("bold")}
            >
              <BoldIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title="Italic (⌘I)"
              aria-label="Italic"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("italic")}
            >
              <ItalicIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title="Strikethrough (⌘⇧X)"
              aria-label="Strikethrough"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("strike")}
            >
              <StrikethroughIcon size={15} />
            </button>
            <span className="composer-toolbar-sep" aria-hidden="true" />
            <button
              type="button"
              className="composer-tool-btn"
              title="Link"
              aria-label="Link"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("link")}
            >
              <LinkIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title="Blockquote (⌘⇧9)"
              aria-label="Blockquote"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("blockquote")}
            >
              <QuoteIcon size={15} />
            </button>
            <span className="composer-toolbar-sep" aria-hidden="true" />
            <button
              type="button"
              className="composer-tool-btn"
              title="Inline code (⌘E)"
              aria-label="Inline code"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("inline-code")}
            >
              <CodeIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title="Code block"
              aria-label="Code block"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("code-block")}
            >
              <CodeBlockIcon size={15} />
            </button>
          </div>

          <textarea
            ref={textareaRef}
            id={inputId}
            name="body"
            className="composer-textarea"
            aria-label={ariaLabel}
            placeholder={placeholder}
            value={draft}
            rows={1}
            role="combobox"
            aria-expanded={mention.open}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-controls={mention.open ? mention.listboxId : undefined}
            aria-activedescendant={mention.activeOptionId}
            onChange={mention.handleChange}
            onKeyDown={handleKeyDown}
            onBlur={mention.handleBlur}
            onSelect={mention.syncCaret}
            onClick={mention.syncCaret}
            disabled={composerDisabled}
            aria-invalid={bodyError !== null ? true : undefined}
            aria-describedby={bodyError !== null ? `${errorId} ${hintId}` : hintId}
          />

          <AttachmentDraftList controller={attachmentDrafts} disabled={composerDisabled} />

          <div className="composer-footer">
            <div className="composer-footer-left">
              <AttachmentPickerButton
                controller={attachmentDrafts}
                inputId={attachmentsInputId}
                disabled={composerDisabled}
              />
              <button
                type="button"
                className="composer-tool-btn"
                title="Mention someone (@)"
                aria-label="Mention someone"
                disabled={composerDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={insertMention}
              >
                <AtSignIcon size={16} />
              </button>
            </div>
            <button
              className="composer-send-btn"
              type="submit"
              disabled={sendDisabled}
              aria-label={
                sending ? "Sending…" : attachmentDrafts.uploading ? "Uploading…" : submitLabel
              }
              title={submitLabel}
            >
              <SendIcon size={14} />
              <span>
                {sending ? "Sending…" : attachmentDrafts.uploading ? "Uploading…" : submitLabel}
              </span>
            </button>
          </div>
        </div>

        <p className="composer-hint-line" id={hintId}>
          Enter to send · Shift+Enter for new line
        </p>
      </form>
    </div>
  );
}
