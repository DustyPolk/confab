import {
  useCallback,
  useEffect,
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
import { AttachmentComposer } from "./AttachmentComposer";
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
  const composerDisabled =
    sending || !loaded || (scopeKind === "thread" && (root === null || rootTombstoned));
  const sendDisabled = composerDisabled || attachmentDrafts.uploading || attachmentDrafts.hasFailed;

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
        error.code === "forbidden"
      ) {
        await onAccessLostRef.current();
      }
    }
    throw error;
  }, []);

  const loadNewest = useCallback(
    async (options: LoadNewestOptions = {}): Promise<void> => {
      if (scopeKind === "new_dm" || conversationId === null) {
        return;
      }
      const seq = ++newestReloadSeq.current;
      const surfaceError = options.surfaceError === true;
      try {
        if (scopeKind === "conversation") {
          const result = await fetchMessages(conversationId, { signal: options.signal });
          if (seq !== newestReloadSeq.current || options.signal?.aborted === true) {
            return;
          }
          observedSequenceRef.current = trackObservedSequence(
            observedSequenceRef.current,
            result.latestSequence,
          );
          const merged = mergeFetchedNewestPage(
            entriesRef.current,
            nextCursorRef.current,
            result,
            userId,
            { resync: options.resync === true },
          );
          if (options.resync === true || options.refreshViewerStates === true) {
            replaceViewerStatesFromPage(result.messages);
          } else {
            seedViewerStates(result.messages);
          }
          commitEntries(applyPendingRootThreads(merged.entries));
          seedViewerStates(rootMessagesFromEntries(merged.entries));
          commitNextCursor(merged.nextCursor);
          setLoadError(null);
          loadedRef.current = true;
          setLoaded(true);
          loadingRef.current = false;
          setLoading(false);
          if (merged.needsRefetch && options.allowRefetch !== false) {
            void loadNewest({ allowRefetch: false });
          }
          return;
        }

        if (rootMessageId === null) {
          return;
        }
        const result = await fetchThread(conversationId, rootMessageId, {
          signal: options.signal,
        });
        if (seq !== newestReloadSeq.current || options.signal?.aborted === true) {
          return;
        }
        applyRootSnapshot(result.root);
        applyThreadState(result.threadState);
        observedSequenceRef.current = trackObservedSequence(
          observedSequenceRef.current,
          result.latestSequence,
        );
        const merged = mergeFetchedNewestPage(
          entriesRef.current,
          nextCursorRef.current,
          { messages: result.replies, nextCursor: result.nextCursor },
          userId,
          { resync: options.resync === true },
        );
        commitEntries(merged.entries);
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
          setLoadError(
            scopeKind === "thread"
              ? "Could not load this Thread. Please try again."
              : "Could not load messages. Please try again.",
          );
        }
      }
    },
    [
      scopeKind,
      conversationId,
      rootMessageId,
      userId,
      applyPendingRootThreads,
      applyRootSnapshot,
      applyThreadState,
      commitEntries,
      commitNextCursor,
      replaceViewerStatesFromPage,
      seedViewerStates,
    ],
  );

  const applyMutatedMessage = useCallback(
    (message: Message, rootThread: ThreadSummary | null): void => {
      if (scopeKind === "thread") {
        if (message.id === rootMessageId) {
          applyRootSnapshot(message);
        } else {
          commitEntries(reconcileMessage(entriesRef.current, message, userId));
          if (rootThread !== null) {
            applyThreadMetadata(rootThread);
          }
        }
        return;
      }
      commitEntries(
        applyPendingRootThreads(reconcileMessage(entriesRef.current, message, userId)),
      );
    },
    [
      scopeKind,
      rootMessageId,
      userId,
      applyPendingRootThreads,
      applyRootSnapshot,
      applyThreadMetadata,
      commitEntries,
    ],
  );

  const editMessage = useCallback(
    async (messageId: string, body: string): Promise<void> => {
      try {
        const result = await editMessageRequest(messageId, body);
        applyMutatedMessage(result.message, result.rootThread);
      } catch (error) {
        await handleMessageMutationError(error);
      }
    },
    [applyMutatedMessage, handleMessageMutationError],
  );

  const deleteMessage = useCallback(
    async (messageId: string): Promise<void> => {
      try {
        const result = await deleteMessageRequest(messageId);
        applyMutatedMessage(result.message, result.rootThread);
      } catch (error) {
        await handleMessageMutationError(error);
      }
    },
    [applyMutatedMessage, handleMessageMutationError],
  );

  const handleReaction = useCallback(
    async (messageId: string, emoji: string, action: "add" | "remove"): Promise<void> => {
      try {
        const result =
          action === "add"
            ? await addReactionRequest(messageId, emoji)
            : await removeReactionRequest(messageId, emoji);
        applyMutatedMessage(result.message, null);
      } catch (error) {
        if (error instanceof ApiRequestError && error.code === "message_deleted") {
          void loadNewest();
        }
        await handleMessageMutationError(error);
      }
    },
    [applyMutatedMessage, handleMessageMutationError, loadNewest],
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
  }, [scopeKind, conversationId]);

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

    if (scopeKind === "new_dm") {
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
  }, [
    scopeKind,
    conversationId,
    rootMessageId,
    recipientId,
    loadAttempt,
    loadNewest,
    commitViewerThreadStates,
  ]);

  // Realtime event reconciliation, sequence-gap resync, and access-loss handling.
  useEffect(() => {
    if (conversationId === null) {
      return;
    }
    return subscribe((event) => {
      if (event.type === "conversation.updated") {
        if (event.payload.conversationId === conversationId && event.payload.removed) {
          void onAccessLostRef.current();
        }
        return;
      }
      if (event.type === "read-state.updated") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        if (scopeKind === "conversation") {
          if (event.payload.conversationReadState !== null) {
            const state = event.payload.conversationReadState;
            setKnownReadSequence((previous) => Math.max(previous ?? 0, state.readSequence));
          }
          if (event.payload.threadReadState !== null) {
            applyThreadReadState(event.payload.threadReadState);
          }
        } else if (scopeKind === "thread") {
          const state = event.payload.threadReadState;
          if (state !== null && state.rootMessageId === rootMessageId) {
            applyThreadState(state);
          }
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
      if (event.payload.conversationId !== conversationId) {
        return;
      }

      const previousFrontier = observedSequenceRef.current;
      const { sequence, message, rootMessageId: eventRootId } = event.payload;
      const gap = isNewerSequenceGap(previousFrontier, sequence);
      observedSequenceRef.current = trackObservedSequence(previousFrontier, sequence);

      if (event.type === "message.created") {
        const { rootThread } = event.payload;
        if (scopeKind === "conversation") {
          if (eventRootId === null) {
            seedViewerStates([message]);
            commitEntries(
              applyPendingRootThreads(reconcileMessage(entriesRef.current, message, userId)),
            );
          } else if (rootThread !== null) {
            recordRootThread(eventRootId, rootThread);
            const updated = applyRootThreadUpdate(entriesRef.current, eventRootId, rootThread);
            if (updated.matched) {
              commitEntries(updated.entries);
            }
          }
        } else if (scopeKind === "thread" && eventRootId === rootMessageId) {
          if (rootThread !== null) {
            applyThreadMetadata(rootThread);
          }
          if (message.rootMessageId !== null) {
            commitEntries(reconcileMessage(entriesRef.current, message, userId));
          }
        }
      } else if (event.type === "message.updated" || event.type === "message.deleted") {
        const { rootThread } = event.payload;
        const known = entriesRef.current.some(
          (entry) => entry.kind === "sent" && entry.message.id === message.id,
        );
        const unseenNewer = previousFrontier === null || sequence > previousFrontier;
        if (scopeKind === "conversation") {
          if (eventRootId === null) {
            if (known || unseenNewer) {
              seedViewerStates([message]);
              commitEntries(
                applyPendingRootThreads(reconcileMessage(entriesRef.current, message, userId)),
              );
            }
          } else if (rootThread !== null) {
            recordRootThread(eventRootId, rootThread);
            const updated = applyRootThreadUpdate(entriesRef.current, eventRootId, rootThread);
            if (updated.matched) {
              commitEntries(updated.entries);
            }
          }
        } else if (scopeKind === "thread") {
          if (eventRootId === null) {
            if (message.id === rootMessageId) {
              applyRootSnapshot(message);
            }
          } else if (eventRootId === rootMessageId) {
            if (rootThread !== null) {
              applyThreadMetadata(rootThread);
            }
            if (message.rootMessageId !== null && (known || unseenNewer)) {
              commitEntries(reconcileMessage(entriesRef.current, message, userId));
            }
          }
        }
      } else {
        // reaction.updated
        const known = entriesRef.current.some(
          (entry) => entry.kind === "sent" && entry.message.id === message.id,
        );
        const unseenNewer = previousFrontier === null || sequence > previousFrontier;
        if (scopeKind === "conversation") {
          if (eventRootId === null) {
            if (known) {
              seedViewerStates([message]);
              commitEntries(
                applyPendingRootThreads(reconcileMessage(entriesRef.current, message, userId)),
              );
            } else if (unseenNewer) {
              void loadNewest();
            }
          }
        } else if (scopeKind === "thread") {
          if (eventRootId === null) {
            if (message.id === rootMessageId) {
              applyRootSnapshot(message);
            }
          } else if (eventRootId === rootMessageId && (known || unseenNewer)) {
            commitEntries(reconcileMessage(entriesRef.current, message, userId));
          }
        }
      }

      if (gap && !loadingRef.current) {
        void loadNewest({ resync: true });
      }
    });
  }, [
    scopeKind,
    conversationId,
    rootMessageId,
    subscribe,
    userId,
    applyPendingRootThreads,
    applyRootSnapshot,
    applyThreadMetadata,
    applyThreadReadState,
    applyThreadState,
    commitEntries,
    loadNewest,
    recordRootThread,
    seedViewerStates,
  ]);

  // Reconnect recovery: re-fetch the newest page so missed events are recovered.
  useEffect(() => {
    if (conversationId === null) {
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
      refreshViewerStates: scopeKind === "conversation",
      surfaceError: scopeKind === "thread" && rootRef.current === null,
    });
  }, [scopeKind, conversationId, reconnectCount, loadNewest]);

  const deliver = useCallback(
    async (entry: LocalEntry): Promise<void> => {
      const generation = streamGenerationRef.current;
      setSending(true);
      try {
        const attachmentIds = entry.attachments.map((attachment) => attachment.id);
        const currentScope = scopeRef.current;
        if (currentScope.kind === "conversation") {
          const result = await sendMessage(currentScope.conversationId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
            attachmentIds,
          });
          if (generation !== streamGenerationRef.current) {
            return;
          }
          observedSequenceRef.current = trackObservedSequence(
            observedSequenceRef.current,
            result.message.sequence,
          );
          commitEntries(
            applyPendingRootThreads(reconcileMessage(entriesRef.current, result.message, userId)),
          );
          setBodyError(null);
          await currentScope.onRefreshConversations();
        } else if (currentScope.kind === "new_dm") {
          const result = await sendDirectMessage(currentScope.recipient.id, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
            attachmentIds,
          });
          if (generation !== streamGenerationRef.current) {
            return;
          }
          commitEntries(
            applyPendingRootThreads(reconcileMessage(entriesRef.current, result.message, userId)),
          );
          setBodyError(null);
          await currentScope.onRefreshConversations();
          if (currentScope.onDirectMessageSent !== undefined) {
            await currentScope.onDirectMessageSent(result.conversation, result.message);
          }
        } else {
          const result = await sendReply(
            currentScope.conversationId,
            currentScope.rootMessageId,
            {
              body: entry.body,
              clientMessageId: entry.clientMessageId,
              attachmentIds,
            },
          );
          if (generation !== streamGenerationRef.current) {
            return;
          }
          observedSequenceRef.current = trackObservedSequence(
            observedSequenceRef.current,
            result.message.sequence,
          );
          commitEntries(reconcileMessage(entriesRef.current, result.message, userId));
          applyThreadMetadata(result.thread);
          setBodyError(null);
        }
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
            error:
              scopeKind === "thread"
                ? "Could not send the reply. Please try again."
                : "Could not send the message. Please try again.",
          }),
        );
      } finally {
        if (generation === streamGenerationRef.current) {
          setSending(false);
        }
      }
    },
    [scopeKind, userId, applyPendingRootThreads, applyThreadMetadata, commitEntries],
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
    if (loadingOlder || cursor === null || conversationId === null) {
      return;
    }
    const generation = streamGenerationRef.current;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      if (scopeKind === "conversation") {
        const result = await fetchMessages(conversationId, { before: cursor });
        if (generation !== streamGenerationRef.current) {
          return;
        }
        let nextEntries = entriesRef.current;
        for (const message of result.messages) {
          nextEntries = reconcileMessage(nextEntries, message, userId);
        }
        seedViewerStates(result.messages);
        commitEntries(applyPendingRootThreads(nextEntries));
        commitNextCursor(result.nextCursor);
      } else if (scopeKind === "thread" && rootMessageId !== null) {
        const result = await fetchThread(conversationId, rootMessageId, { before: cursor });
        if (generation !== streamGenerationRef.current) {
          return;
        }
        applyRootSnapshot(result.root);
        applyThreadState(result.threadState);
        let nextEntries = entriesRef.current;
        for (const reply of result.replies) {
          nextEntries = reconcileMessage(nextEntries, reply, userId);
        }
        commitEntries(nextEntries);
        commitNextCursor(result.nextCursor);
      }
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
      setOlderError(
        scopeKind === "thread"
          ? "Could not load older replies. Please try again."
          : "Could not load older messages. Please try again.",
      );
    } finally {
      if (generation === streamGenerationRef.current) {
        setLoadingOlder(false);
      }
    }
  }, [
    loadingOlder,
    conversationId,
    scopeKind,
    rootMessageId,
    userId,
    applyPendingRootThreads,
    applyRootSnapshot,
    applyThreadState,
    commitEntries,
    commitNextCursor,
    seedViewerStates,
  ]);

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

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): void => {
      if (mention.handleKeyDown(event)) {
        return;
      }
      if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
        return;
      }
      event.preventDefault();
      void handleSend();
    },
    [mention, handleSend],
  );

  // Read-position advancement scheduling (Conversation or Thread).
  const newestLoadedSequence =
    scopeKind === "conversation"
      ? !loaded
        ? null
        : newestSentSequence(entries)
      : scopeKind === "thread"
        ? root === null
          ? null
          : Math.max(root.sequence, newestSentSequence(entries) ?? 0)
        : null;

  const advanceRead = useCallback(
    async (sequence: number): Promise<number | null> => {
      if (conversationId === null) {
        return null;
      }
      try {
        if (scopeKind === "conversation") {
          const result = await markConversationReadRequest(conversationId, { sequence });
          const currentScope = scopeRef.current;
          if (currentScope.kind === "conversation") {
            currentScope.onConversationReadState?.(result.readState);
          }
          return result.readState.readSequence;
        }
        if (scopeKind === "thread" && rootMessageId !== null) {
          const result = await markThreadReadRequest(conversationId, rootMessageId, { sequence });
          applyThreadState(result.threadState);
          return result.threadState.participant
            ? (result.threadState.readSequence ?? sequence)
            : sequence;
        }
        return null;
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
    [scopeKind, conversationId, rootMessageId, applyThreadState],
  );

  const handleReadAdvanced = useCallback((sequence: number): void => {
    setKnownReadSequence((previous) => Math.max(previous ?? 0, sequence));
  }, []);

  useReadMarker({
    enabled:
      scopeKind === "conversation"
        ? conversationId !== null
        : scopeKind === "thread"
          ? root !== null
          : false,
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

/** Shared Message/Reply composer with Attachment drafts, `@handle` autocomplete, and Enter/Shift+Enter handling. */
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
    handleKeyDown,
  } = controller;

  return (
    <form
      className={className}
      noValidate
      aria-busy={sending || attachmentDrafts.uploading}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {bodyError !== null ? (
        <p className="field-error" id={errorId} role="alert">
          {bodyError}
        </p>
      ) : null}
      <AttachmentComposer
        controller={attachmentDrafts}
        inputId={attachmentsInputId}
        disabled={composerDisabled}
      />
      <div className="message-composer-row">
        <textarea
          ref={textareaRef}
          id={inputId}
          name="body"
          aria-label={ariaLabel}
          placeholder={placeholder}
          value={draft}
          rows={2}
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
        <button className="button button--primary" type="submit" disabled={sendDisabled}>
          {sending ? "Sending…" : attachmentDrafts.uploading ? "Uploading…" : submitLabel}
        </button>
      </div>
      {mention.open ? (
        <MentionSuggestions
          listboxId={mention.listboxId}
          options={mention.options}
          activeIndex={mention.activeIndex}
          onActive={mention.setActiveIndex}
          onChoose={mention.choose}
        />
      ) : null}
      <p className="field-hint" id={hintId}>
        Markdown and @mentions supported. Up to 10,000 characters. Attach up to 10 files (25 MB
        each). Enter sends; Shift+Enter adds a new line.
      </p>
    </form>
  );
}
