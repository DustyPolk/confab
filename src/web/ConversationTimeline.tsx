import { useCallback, useEffect, useRef, useState } from "react";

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
  markConversationRead as markConversationReadRequest,
  removeReaction as removeReactionRequest,
  sendDirectMessage,
  sendMessage,
} from "./api";
import { AttachmentComposer } from "./AttachmentComposer";
import {
  MentionSuggestions,
  useMentionAutocomplete,
  useMentionCandidates,
} from "./MentionAutocomplete";
import { MessageItem } from "./MessageItem";
import { ThreadPanel } from "./ThreadPanel";
import { useRealtime } from "./realtime";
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
  trackObservedSequence,
  type LocalEntry,
  type TimelineEntry,
} from "./timeline-state";
import { useAttachmentDrafts } from "./use-attachment-drafts";
import { useReadMarker } from "./use-read-marker";

/**
 * What this timeline is attached to. An existing Conversation (Channel or DM)
 * loads history and sends through the Conversation Messages API; a new-DM
 * target has no Conversation yet, shows an empty composer, and creates the DM
 * only when its first Message is sent through `POST /api/dm/:recipient/messages`.
 */
export type ConversationTimelineTarget =
  | { kind: "conversation"; conversationId: string }
  | { kind: "new_dm"; recipient: MemberDirectoryEntry };

/**
 * Which active Members are eligible for Handle autocomplete in this
 * Conversation: the Channel's members, or the DM's two participants.
 */
export type ConversationMentionScope =
  | { kind: "channel"; channelId: string }
  | { kind: "dm"; counterpart: MemberDirectoryEntry };

export interface ConversationTimelineProps {
  target: ConversationTimelineTarget;
  session: AuthSessionResponse;
  /**
   * True when the acting Member is an Admin viewing a public Channel; Admins
   * may delete any Message there (public-Channel moderation) but never edit
   * others' Messages and have no override in private Channels or DMs.
   */
  canModeratePublicChannel?: boolean;
  /** Accessible name of the timeline region, for example "#general Messages". */
  regionLabel: string;
  /** Composer placeholder, for example "Message #general" or "Message @ada". */
  placeholder: string;
  /** Empty-state description shown when the Conversation has no Messages. */
  emptyDescription: string;
  /** Empty-state title; defaults to "No messages yet". */
  emptyTitle?: string;
  onSignedOut: () => void;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  /** Called when the server reports the acting Member no longer has access. */
  onAccessLost: () => Promise<void>;
  /**
   * Eligibility scope for composer Handle autocomplete. A new-DM target derives
   * its candidates from the recipient; an existing Conversation passes the
   * Channel or DM scope so non-members and non-participants are never offered.
   */
  mentionScope?: ConversationMentionScope;
  /**
   * Reports the acting Member's updated Conversation read state (from a read
   * response) so the shell's sidebar unread badge clears without waiting for
   * the matching `read-state.updated` event.
   */
  onConversationReadState?: (state: ConversationReadState) => void;
  /**
   * Root Message ID from a `?thread=` deep link (for example a Reply Mention
   * link): mounts with that Thread panel open. Changes to this prop open the
   * requested Thread (and a cleared query closes it).
   */
  initialThreadRootId?: string | null;
  /**
   * Reports Thread open/close so the parent route can mirror the `?thread=`
   * deep-link query (`rootMessageId` when open, `null` when closed).
   */
  onThreadRouteChange?: (rootMessageId: string | null) => void;
  /**
   * Called after a new-DM first Message created or resolved its Conversation,
   * once the sidebar refresh has run. The parent navigates to the DM view.
   */
  onDirectMessageSent?: (
    conversation: ConversationSummary,
    message: Message,
  ) => void | Promise<void>;
}

/** Root Messages from timeline entries, for seeding viewer Thread indicator state. */
function rootMessagesFromEntries(entries: readonly TimelineEntry[]): Message[] {
  return entries.flatMap((entry) =>
    entry.kind === "sent" && entry.message.rootMessageId === null ? [entry.message] : [],
  );
}

interface ReloadNewestOptions {
  /** Live sequence gap detected: replace the loaded window with the newest page. */
  resync?: boolean;
  /** Whether a stale partial fetch may trigger one automatic follow-up fetch. */
  allowRefetch?: boolean;
  /** Reconnect: replace live viewer indicators with the fresh authoritative page. */
  refreshViewerStates?: boolean;
}

/**
 * Shared Message timeline and composer for Channels and DMs, plus the inline
 * Thread panel opened from a root Message.
 *
 * History loads oldest-first for display from newest-first API pages; older
 * Messages page in by sequence cursor. Sends are optimistic: a pending Message
 * with a client-generated idempotency key is appended immediately, reconciled
 * to the canonical server Message on success (HTTP response or matching
 * `message.created` event), or marked failed with a Retry that reuses the same
 * key. A new-DM target starts with an empty composer and creates nothing until
 * the first send succeeds.
 *
 * Live updates: roots and Replies share the Conversation sequence, so root
 * sequences are not contiguous once Replies exist. Gap detection therefore
 * compares an event's sequence against the Conversation sequence frontier
 * (`latestSequence` from the newest-page response plus every observed event,
 * roots and Replies alike) instead of assuming `newestRoot + 1`. A missing
 * event triggers a resync newest-page fetch. Matching root events reconcile
 * into the main timeline; Reply events update the corresponding root's Thread
 * metadata live (versioned merge) and never enter the main timeline. A
 * `conversation.updated` removal reports access loss to the parent.
 *
 * Edit and delete: authors can edit their own Messages inline and delete any
 * Message they authored; Admins may additionally delete any Message in a
 * public Channel. `message.updated` and `message.deleted` events reconcile
 * edited Messages and content-free Tombstones in place; a deleted Reply lowers
 * the root's reply count through the versioned `rootThread` summary. Tombstoned
 * roots stay in place and remain openable to read existing Replies, but offer
 * no Reply, Edit, or Delete action.
 *
 * Opening a root's Reply affordance or reply count shows the Thread panel
 * beside the timeline; the panel fetches the root and Replies, paginates older
 * Replies, sends optimistic Replies, receives live Replies, and re-fetches on
 * reconnect. Closing the panel returns to the Conversation.
 *
 * Reactions: live roots render `ReactionBar` controls (counts, who-reacted,
 * own toggle, built-in Unicode picker). The acting Member's own add/remove is
 * reconciled from the canonical response; `reaction.updated` events update the
 * matching loaded root in place with viewer-specific summaries (Replies are
 * rendered only in the Thread panel, which has its own subscription). Reaction
 * events never enter the main timeline as new Messages, no-op requests emit no
 * event, a `409 message_deleted` response triggers a newest-page refresh so the
 * Tombstone replaces the Message and its controls disappear, and reconnect
 * re-fetches history including Reactions.
 */
export function ConversationTimeline({
  target,
  session,
  canModeratePublicChannel = false,
  regionLabel,
  placeholder,
  emptyDescription,
  emptyTitle = "No messages yet",
  onSignedOut,
  onRefreshConversations,
  onAccessLost,
  onConversationReadState,
  initialThreadRootId = null,
  onThreadRouteChange,
  onDirectMessageSent,
  mentionScope,
}: ConversationTimelineProps): React.JSX.Element {
  const targetKind = target.kind;
  const conversationId = target.kind === "conversation" ? target.conversationId : null;
  const recipientId = target.kind === "new_dm" ? target.recipient.id : null;
  const userId = session.user.id;
  const { subscribe, reconnectCount } = useRealtime();
  const attachmentDrafts = useAttachmentDrafts({
    resetKey:
      target.kind === "conversation"
        ? `conversation:${target.conversationId}`
        : `new_dm:${target.recipient.id}`,
    onUnauthorized: onSignedOut,
  });

  const [entries, setEntries] = useState<TimelineEntry[] | null>(() =>
    conversationId === null ? [] : null,
  );
  const entriesRef = useRef<TimelineEntry[] | null>(conversationId === null ? [] : null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  /** Highest Conversation sequence observed from the newest page and live events. */
  const observedSequenceRef = useRef<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [selectedRootId, setSelectedRootId] = useState<string | null>(
    initialThreadRootId ?? null,
  );
  /**
   * Authoritative Thread metadata learned from live Reply events or the Thread
   * panel before/while its root is loaded. Applying it after every page merge
   * prevents a stale fetch snapshot from hiding a live Reply count.
   */
  const pendingRootThreadsRef = useRef<Map<string, ThreadSummary>>(new Map());
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const newestReloadSeq = useRef(0);
  const seenReconnectCount = useRef(reconnectCount);
  const [knownReadSequence, setKnownReadSequence] = useState<number | null>(null);
  const [viewerThreadStates, setViewerThreadStates] = useState<RootThreadViewerStates>({});
  const viewerThreadStatesRef = useRef<RootThreadViewerStates>({});
  const onConversationReadStateRef = useRef(onConversationReadState);
  onConversationReadStateRef.current = onConversationReadState;
  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  const onAccessLostRef = useRef(onAccessLost);
  onAccessLostRef.current = onAccessLost;

  const commitEntries = useCallback((next: TimelineEntry[] | null): void => {
    entriesRef.current = next;
    setEntries(next);
  }, []);

  const commitViewerThreadStates = useCallback((next: RootThreadViewerStates): void => {
    viewerThreadStatesRef.current = next;
    setViewerThreadStates(next);
  }, []);

  /**
   * Seeds viewer-specific Thread indicator state for root Messages that are not
   * known yet (first load, older pages, new roots). Existing entries, including
   * live read-state updates, are never overwritten by a Message snapshot.
   */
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

  /**
   * Reconnect/gap refresh: rebuild viewer indicators from the fresh newest page
   * (authoritative) and then seed any loaded roots outside that page from their
   * current timeline snapshots.
   */
  const replaceViewerStatesFromPage = useCallback(
    (messages: readonly Message[]): void => {
      const rootsFromEntries = rootMessagesFromEntries(entriesRef.current ?? []);
      commitViewerThreadStates(
        seedRootThreadViewerStates(
          replaceRootThreadViewerStatesFromMessages(messages),
          rootsFromEntries,
        ),
      );
    },
    [commitViewerThreadStates],
  );

  /** Applies an ordered Thread read state (event, read response, or Thread fetch). */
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

  const commitNextCursor = useCallback((next: string | null): void => {
    nextCursorRef.current = next;
    setNextCursor(next);
  }, []);

  const mentionCandidates = useMentionCandidates({
    kind:
      targetKind === "new_dm"
        ? "new_dm"
        : mentionScope?.kind === "channel"
          ? "channel"
          : mentionScope?.kind === "dm"
            ? "dm"
            : "none",
    channelId: mentionScope?.kind === "channel" ? mentionScope.channelId : null,
    counterpart: mentionScope?.kind === "dm" ? mentionScope.counterpart : null,
    recipient: target.kind === "new_dm" ? target.recipient : null,
    session,
    onUnauthorized: onSignedOut,
  });

  const mention = useMentionAutocomplete({
    listboxId: "message-mention-listbox",
    value: draft,
    candidates: mentionCandidates,
    disabled: sending || entries === null,
    textareaRef,
    onChange: (next) => {
      setDraft(next);
      if (bodyError !== null) {
        setBodyError(null);
      }
    },
  });

  const handleOpenThread = useCallback((rootMessageId: string): void => {
    setSelectedRootId(rootMessageId);
    onThreadRouteChange?.(rootMessageId);
  }, [onThreadRouteChange]);

  const handleCloseThread = useCallback((): void => {
    setSelectedRootId(null);
    onThreadRouteChange?.(null);
  }, [onThreadRouteChange]);

  const recordRootThread = useCallback((rootMessageId: string, summary: ThreadSummary): void => {
    const existing = pendingRootThreadsRef.current.get(rootMessageId) ?? null;
    const merged = mergeThreadSummaries(existing, summary);
    if (merged !== null) {
      pendingRootThreadsRef.current.set(rootMessageId, merged);
    }
  }, []);

  const applyPendingRootThreads = useCallback((current: TimelineEntry[]): TimelineEntry[] => {
    let next = current;
    for (const [rootMessageId, summary] of pendingRootThreadsRef.current) {
      next = applyRootThreadUpdate(next, rootMessageId, summary).entries;
    }
    return next;
  }, []);

  /**
   * Reconciles authoritative root Thread metadata learned by the Thread panel
   * into a root already loaded in the main timeline. Merging is version-ordered
   * and idempotent, so the same Reply event or response may arrive in any order.
   */
  const handleRootUpdated = useCallback(
    (rootMessageId: string, summary: ThreadSummary): void => {
      recordRootThread(rootMessageId, summary);
      const current = entriesRef.current;
      if (current === null) {
        return;
      }
      const updated = applyRootThreadUpdate(current, rootMessageId, summary);
      if (updated.matched) {
        commitEntries(updated.entries);
      }
    },
    [commitEntries, recordRootThread],
  );

  /**
   * Reconciles a root Message changed from inside the open Thread panel (for
   * example the root author editing or deleting it there) so the main timeline
   * updates without waiting for the matching realtime event.
   */
  const handleRootMessageChanged = useCallback(
    (message: Message): void => {
      if (message.rootMessageId !== null) {
        return;
      }
      seedViewerStates([message]);
      const current = entriesRef.current;
      if (current === null) {
        return;
      }
      commitEntries(
        applyPendingRootThreads(reconcileMessage(current, message, userId)),
      );
    },
    [applyPendingRootThreads, commitEntries, seedViewerStates, userId],
  );

  /**
   * Turns an edit/delete API failure into the right session/access side effect
   * and rethrows so the Message's inline form can surface the structured error.
   */
  const handleMessageMutationError = useCallback(
    async (error: unknown): Promise<never> => {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
        } else if (
          error.code === "channel_member_required" ||
          error.code === "channel_not_found" ||
          error.code === "forbidden"
        ) {
          await onAccessLost();
        }
      }
      throw error;
    },
    [onAccessLost, onSignedOut],
  );

  /**
   * Saves one Message edit and reconciles the canonical edited Message into the
   * timeline in place. The author's other tabs also receive `message.updated`;
   * both paths are idempotent by Message ID and `editedAt`.
   */
  const handleEditMessage = useCallback(
    async (messageId: string, body: string): Promise<void> => {
      try {
        const result = await editMessageRequest(messageId, body);
        const next = reconcileMessage(entriesRef.current ?? [], result.message, userId);
        commitEntries(applyPendingRootThreads(next));
      } catch (error) {
        await handleMessageMutationError(error);
      }
    },
    [applyPendingRootThreads, commitEntries, handleMessageMutationError, userId],
  );

  /**
   * Deletes one Message and reconciles the canonical Tombstone into the
   * timeline in place, preserving its sequence and position. Deleting a root
   * keeps its Thread metadata so existing Replies remain reachable.
   */
  const handleDeleteMessage = useCallback(
    async (messageId: string): Promise<void> => {
      try {
        const result = await deleteMessageRequest(messageId);
        const next = reconcileMessage(entriesRef.current ?? [], result.message, userId);
        commitEntries(applyPendingRootThreads(next));
      } catch (error) {
        await handleMessageMutationError(error);
      }
    },
    [applyPendingRootThreads, commitEntries, handleMessageMutationError, userId],
  );

  /**
   * Re-fetches the newest root page and reconciles it into the current
   * timeline. Used after a reconnect and when a live event's Conversation
   * sequence gap is detected; failures leave the current entries intact and are
   * retried on the next event or reconnect. `resync` replaces a stale loaded
   * window with the fetched newest page (retaining optimistic entries) so a
   * detected gap never leaves a hole.
   */
  const reloadNewest = useCallback(
    async (options: ReloadNewestOptions = {}): Promise<void> => {
      if (conversationId === null) {
        return;
      }
      const targetConversationId = conversationId;
      const seq = ++newestReloadSeq.current;
      try {
        const result = await fetchMessages(targetConversationId);
        if (seq !== newestReloadSeq.current) {
          return;
        }
        observedSequenceRef.current = trackObservedSequence(
          observedSequenceRef.current,
          result.latestSequence,
        );
        const merged = mergeFetchedNewestPage(
          entriesRef.current ?? [],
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
        if (merged.needsRefetch && options.allowRefetch !== false) {
          void reloadNewest({ allowRefetch: false });
        }
      } catch (error) {
        if (seq !== newestReloadSeq.current) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          if (error.status === 403 || error.status === 404) {
            await onAccessLost();
          }
        }
      }
    },
    [
      conversationId,
      userId,
      applyPendingRootThreads,
      commitEntries,
      commitNextCursor,
      onAccessLost,
      onSignedOut,
      replaceViewerStatesFromPage,
      seedViewerStates,
    ],
  );

  /**
   * Applies one Reaction add/remove for a Message in the main timeline. The
   * canonical response carries the acting Member's updated summary and is
   * reconciled in place; access/session failures follow the edit/delete
   * handling, and a `message_deleted` conflict re-fetches so the Tombstone
   * replaces the stale Message (removing its Reaction controls).
   */
  const handleReaction = useCallback(
    async (messageId: string, emoji: string, action: "add" | "remove"): Promise<void> => {
      try {
        const result =
          action === "add"
            ? await addReactionRequest(messageId, emoji)
            : await removeReactionRequest(messageId, emoji);
        const next = reconcileMessage(entriesRef.current ?? [], result.message, userId);
        commitEntries(applyPendingRootThreads(next));
      } catch (error) {
        if (error instanceof ApiRequestError && error.code === "message_deleted") {
          // Tombstoned elsewhere: refresh so the Message is replaced in place.
          void reloadNewest();
        }
        await handleMessageMutationError(error);
      }
    },
    [
      applyPendingRootThreads,
      commitEntries,
      handleMessageMutationError,
      reloadNewest,
      userId,
    ],
  );

  const handleAddReaction = useCallback(
    (messageId: string, emoji: string): Promise<void> =>
      handleReaction(messageId, emoji, "add"),
    [handleReaction],
  );

  const handleRemoveReaction = useCallback(
    (messageId: string, emoji: string): Promise<void> =>
      handleReaction(messageId, emoji, "remove"),
    [handleReaction],
  );

  useEffect(() => {
    const controller = new AbortController();
    // Invalidate any background newest-page reload started for a previous target.
    newestReloadSeq.current += 1;
    observedSequenceRef.current = null;
    setKnownReadSequence(null);
    commitViewerThreadStates({});
    entriesRef.current = conversationId === null ? [] : null;
    setEntries(conversationId === null ? [] : null);
    nextCursorRef.current = null;
    setNextCursor(null);
    setLoadError(null);
    setOlderError(null);
    setLoadingOlder(false);
    setBodyError(null);
    setDraft("");
    setSending(false);

    if (conversationId === null) {
      return () => {
        controller.abort();
      };
    }

    const targetConversationId = conversationId;
    async function load(): Promise<void> {
      try {
        const result = await fetchMessages(targetConversationId, { signal: controller.signal });
        if (controller.signal.aborted) {
          return;
        }
        // Merging rather than replacing preserves a live Message that arrived
        // while this initial fetch was in flight.
        observedSequenceRef.current = trackObservedSequence(
          observedSequenceRef.current,
          result.latestSequence,
        );
        const merged = mergeFetchedNewestPage(
          entriesRef.current ?? [],
          nextCursorRef.current,
          result,
          userId,
        );
        seedViewerStates(result.messages);
        commitEntries(applyPendingRootThreads(merged.entries));
        seedViewerStates(rootMessagesFromEntries(merged.entries));
        commitNextCursor(merged.nextCursor);
        setLoadError(null);
        if (merged.needsRefetch) {
          void reloadNewest({ allowRefetch: false });
        }
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          setLoadError(error.message);
          if (error.status === 403 || error.status === 404) {
            await onAccessLost();
          }
          return;
        }
        setLoadError("Could not load messages. Please try again.");
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [
    conversationId,
    recipientId,
    loadAttempt,
    onAccessLost,
    onSignedOut,
    userId,
    applyPendingRootThreads,
    commitEntries,
    commitNextCursor,
    reloadNewest,
    seedViewerStates,
    commitViewerThreadStates,
  ]);

  // Opening a different Conversation closes any open Thread panel and clears
  // cached root Thread metadata; a `?thread=` deep link for the target route
  // opens the requested Thread again.
  useEffect(() => {
    pendingRootThreadsRef.current = new Map();
  }, [conversationId]);

  useEffect(() => {
    setSelectedRootId(initialThreadRootId ?? null);
  }, [conversationId, initialThreadRootId]);

  // Live server-push updates for the active Conversation. Root events reconcile
  // into the main timeline; Reply events update the matching root's Thread
  // metadata (and stay out of the main timeline). The Thread panel has its own
  // subscription for Replies and optimistic state. Sequence gaps trigger a
  // resync newest-page fetch; duplicate events are idempotent by Message ID.
  useEffect(() => {
    if (conversationId === null) {
      return;
    }
    return subscribe((event) => {
      if (event.type === "message.created") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        const { message, rootThread, rootMessageId, sequence } = event.payload;
        const gap = isNewerSequenceGap(observedSequenceRef.current, sequence);
        observedSequenceRef.current = trackObservedSequence(
          observedSequenceRef.current,
          sequence,
        );
        if (rootMessageId === null) {
          seedViewerStates([message]);
          commitEntries(
            applyPendingRootThreads(reconcileMessage(entriesRef.current ?? [], message, userId)),
          );
        } else if (rootThread !== null) {
          recordRootThread(rootMessageId, rootThread);
          const current = entriesRef.current ?? [];
          const updated = applyRootThreadUpdate(current, rootMessageId, rootThread);
          if (updated.matched) {
            commitEntries(updated.entries);
          }
        }
        if (gap) {
          void reloadNewest({ resync: true });
        }
        return;
      }
      if (event.type === "message.updated" || event.type === "message.deleted") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        const { message, rootThread, rootMessageId, sequence } = event.payload;
        const previousFrontier = observedSequenceRef.current;
        const gap = isNewerSequenceGap(previousFrontier, sequence);
        observedSequenceRef.current = trackObservedSequence(previousFrontier, sequence);
        const currentEntries = entriesRef.current ?? [];
        if (rootMessageId === null) {
          // A root edit or root Tombstone updates the main timeline in place.
          // The event is authoritative for a loaded root; an unseen root that
          // is older than the loaded window is left for history pagination.
          const known = currentEntries.some(
            (entry) => entry.kind === "sent" && entry.message.id === message.id,
          );
          const unseenNewer = previousFrontier === null || sequence > previousFrontier;
          if (known || unseenNewer) {
            seedViewerStates([message]);
            commitEntries(
              applyPendingRootThreads(reconcileMessage(currentEntries, message, userId)),
            );
          }
        } else if (rootThread !== null) {
          // A Reply edit/delete never enters the main timeline, but it may
          // change the root's Thread metadata (deletion lowers the count).
          recordRootThread(rootMessageId, rootThread);
          const updated = applyRootThreadUpdate(currentEntries, rootMessageId, rootThread);
          if (updated.matched) {
            commitEntries(updated.entries);
          }
        }
        if (gap) {
          void reloadNewest({ resync: true });
        }
        return;
      }
      if (event.type === "conversation.updated") {
        if (event.payload.conversationId === conversationId && event.payload.removed) {
          void onAccessLost();
        }
        return;
      }
      if (event.type === "reaction.updated") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        const { message, rootMessageId, sequence } = event.payload;
        const previousFrontier = observedSequenceRef.current;
        const gap = isNewerSequenceGap(previousFrontier, sequence);
        observedSequenceRef.current = trackObservedSequence(previousFrontier, sequence);
        // Replies never enter the main timeline; the Thread panel owns them.
        if (rootMessageId === null) {
          const currentEntries = entriesRef.current ?? [];
          const known = currentEntries.some(
            (entry) => entry.kind === "sent" && entry.message.id === message.id,
          );
          if (known) {
            seedViewerStates([message]);
            commitEntries(
              applyPendingRootThreads(reconcileMessage(currentEntries, message, userId)),
            );
          } else if (previousFrontier === null || sequence > previousFrontier) {
            // A Reaction for a root newer than anything loaded means its
            // `message.created` was missed; re-fetch rather than drop it.
            void reloadNewest();
          }
        }
        if (gap) {
          void reloadNewest({ resync: true });
        }
        return;
      }
      if (event.type === "read-state.updated") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        if (event.payload.conversationReadState !== null) {
          const state = event.payload.conversationReadState;
          setKnownReadSequence((previous) => Math.max(previous ?? 0, state.readSequence));
        }
        if (event.payload.threadReadState !== null) {
          applyThreadReadState(event.payload.threadReadState);
        }
      }
    });
  }, [
    conversationId,
    subscribe,
    userId,
    applyPendingRootThreads,
    applyThreadReadState,
    commitEntries,
    recordRootThread,
    reloadNewest,
    onAccessLost,
    seedViewerStates,
  ]);

  // After a reconnect, re-fetch the active Conversation's history so Messages
  // missed while disconnected are recovered (setup: pending/failed sends survive).
  useEffect(() => {
    if (conversationId === null) {
      seenReconnectCount.current = reconnectCount;
      return;
    }
    if (reconnectCount === seenReconnectCount.current) {
      return;
    }
    seenReconnectCount.current = reconnectCount;
    void reloadNewest({ refreshViewerStates: true });
  }, [conversationId, reconnectCount, reloadNewest]);

  const deliver = useCallback(
    async (entry: LocalEntry): Promise<void> => {
      setSending(true);
      try {
        const attachmentIds = entry.attachments.map((attachment) => attachment.id);
        if (targetKind === "conversation" && conversationId !== null) {
          const result = await sendMessage(conversationId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
            attachmentIds,
          });
          observedSequenceRef.current = trackObservedSequence(
            observedSequenceRef.current,
            result.message.sequence,
          );
          commitEntries(
            applyPendingRootThreads(
              reconcileMessage(entriesRef.current ?? [], result.message, userId),
            ),
          );
          setBodyError(null);
          await onRefreshConversations();
        } else if (targetKind === "new_dm" && recipientId !== null) {
          const result = await sendDirectMessage(recipientId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
            attachmentIds,
          });
          commitEntries(
            applyPendingRootThreads(
              reconcileMessage(entriesRef.current ?? [], result.message, userId),
            ),
          );
          setBodyError(null);
          await onRefreshConversations();
          if (onDirectMessageSent !== undefined) {
            await onDirectMessageSent(result.conversation, result.message);
          }
        }
      } catch (error) {
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          commitEntries(
            patchLocal(entriesRef.current ?? [], entry.clientMessageId, {
              state: "failed",
              error: error.message,
            }),
          );
          if (error.status === 403 || error.status === 404) {
            await onAccessLost();
          }
          return;
        }
        commitEntries(
          patchLocal(entriesRef.current ?? [], entry.clientMessageId, {
            state: "failed",
            error: "Could not send the message. Please try again.",
          }),
        );
      } finally {
        setSending(false);
      }
    },
    [
      conversationId,
      recipientId,
      targetKind,
      userId,
      applyPendingRootThreads,
      commitEntries,
      onAccessLost,
      onDirectMessageSent,
      onRefreshConversations,
      onSignedOut,
    ],
  );

  async function handleSend(): Promise<void> {
    if (
      sending ||
      entriesRef.current === null ||
      attachmentDrafts.uploading ||
      attachmentDrafts.hasFailed
    ) {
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
    commitEntries(normalizeEntries([...(entriesRef.current ?? []), optimistic]));
    await deliver(optimistic);
  }

  async function handleRetry(entry: LocalEntry): Promise<void> {
    if (sending) {
      return;
    }
    commitEntries(
      patchLocal(entriesRef.current ?? [], entry.clientMessageId, {
        state: "pending",
        error: null,
      }),
    );
    await deliver({ ...entry, state: "pending", error: null });
  }

  async function handleLoadOlder(): Promise<void> {
    if (loadingOlder || nextCursor === null || conversationId === null) {
      return;
    }
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const result = await fetchMessages(conversationId, { before: nextCursor });
      let nextEntries = entriesRef.current ?? [];
      for (const message of result.messages) {
        nextEntries = reconcileMessage(nextEntries, message, userId);
      }
      seedViewerStates(result.messages);
      commitEntries(applyPendingRootThreads(nextEntries));
      commitNextCursor(result.nextCursor);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setOlderError(error.message);
        if (error.status === 403 || error.status === 404) {
          await onAccessLost();
        }
        return;
      }
      setOlderError("Could not load older messages. Please try again.");
    } finally {
      setLoadingOlder(false);
    }
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (mention.handleKeyDown(event)) {
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    void handleSend();
  }

  /**
   * Reports authoritative Thread read state to the main timeline's root
   * indicator overlay (fetch, mark-read response, or read-state event).
   */
  const handleThreadReadState = useCallback(
    (state: ThreadReadState): void => {
      applyThreadReadState(state);
    },
    [applyThreadReadState],
  );

  // While the Conversation is open and the page is visible, advance the
  // Member's Conversation read position to the newest loaded root Message.
  // Explicit sequences, debouncing, visibility gating, monotonic responses, and
  // in-flight de-duplication live in `useReadMarker`.
  const newestLoadedSequence = entries === null ? null : newestSentSequence(entries);
  const advanceConversationRead = useCallback(
    async (sequence: number): Promise<number | null> => {
      if (conversationId === null) {
        return null;
      }
      try {
        const result = await markConversationReadRequest(conversationId, { sequence });
        onConversationReadStateRef.current?.(result.readState);
        return result.readState.readSequence;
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
    [conversationId],
  );
  const handleReadAdvanced = useCallback((sequence: number): void => {
    setKnownReadSequence((previous) => Math.max(previous ?? 0, sequence));
  }, []);
  useReadMarker({
    enabled: conversationId !== null,
    newestSequence: newestLoadedSequence,
    knownReadSequence,
    advance: advanceConversationRead,
    onAdvanced: handleReadAdvanced,
  });

  const composerDisabled = sending || entries === null;
  const sendDisabled = composerDisabled || attachmentDrafts.uploading || attachmentDrafts.hasFailed;
  const threadOpen = conversationId !== null && selectedRootId !== null;

  return (
    <div
      className={`conversation-workspace${threadOpen ? " conversation-workspace--thread-open" : ""}`}
    >
      <section className="channel-timeline" aria-label={regionLabel}>
        {loadError !== null ? (
          <div className="channel-list-state">
            <div className="alert alert--error" role="alert">
              {loadError}
            </div>
            <button
              className="button button--ghost"
              type="button"
              onClick={() => setLoadAttempt((attempt) => attempt + 1)}
            >
              Try again
            </button>
          </div>
        ) : entries === null ? (
          <p className="muted" role="status">
            Loading messages…
          </p>
        ) : (
          <>
            {nextCursor !== null || loadingOlder || olderError !== null ? (
              <div className="timeline-older">
                {olderError !== null ? (
                  <>
                    <div className="alert alert--error" role="alert">
                      {olderError}
                    </div>
                    <button
                      className="button button--ghost"
                      type="button"
                      disabled={loadingOlder}
                      onClick={() => {
                        void handleLoadOlder();
                      }}
                    >
                      {loadingOlder ? "Loading older messages…" : "Try again"}
                    </button>
                  </>
                ) : loadingOlder ? (
                  <p className="muted" role="status">
                    Loading older messages…
                  </p>
                ) : (
                  <button
                    className="button button--ghost"
                    type="button"
                    onClick={() => {
                      void handleLoadOlder();
                    }}
                  >
                    Load older messages
                  </button>
                )}
              </div>
            ) : null}

            {entries.length === 0 ? (
              <div className="conversation-empty">
                <p className="empty-title">{emptyTitle}</p>
                <p className="muted">{emptyDescription}</p>
              </div>
            ) : (
              <ol className="message-list" aria-label="Messages">
                {entries.map((entry) => (
                  <MessageItem
                    key={entry.kind === "sent" ? entry.message.id : `local:${entry.clientMessageId}`}
                    entry={entry}
                    currentUserId={userId}
                    canModeratePublicChannel={canModeratePublicChannel}
                    onOpenThread={conversationId !== null ? handleOpenThread : undefined}
                    onRetry={(failed) => {
                      void handleRetry(failed);
                    }}
                    retryDisabled={sending}
                    viewerThreadState={
                      entry.kind === "sent" && entry.message.rootMessageId === null
                        ? viewerThreadStateForRoot(viewerThreadStates, entry.message)
                        : null
                    }
                    onEditMessage={handleEditMessage}
                    onDeleteMessage={handleDeleteMessage}
                    onAddReaction={handleAddReaction}
                    onRemoveReaction={handleRemoveReaction}
                  />
                ))}
              </ol>
            )}
          </>
        )}

        <form
          className="message-composer"
          noValidate
          aria-busy={sending || attachmentDrafts.uploading}
          onSubmit={(event) => {
            event.preventDefault();
            void handleSend();
          }}
        >
          {bodyError !== null ? (
            <p className="field-error" id="message-body-error" role="alert">
              {bodyError}
            </p>
          ) : null}
          <AttachmentComposer
            controller={attachmentDrafts}
            inputId="message-composer-attachments"
            disabled={composerDisabled}
          />
          <div className="message-composer-row">
            <textarea
              ref={textareaRef}
              id="message-composer-input"
              name="body"
              aria-label="Message text"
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
              aria-describedby={
                bodyError !== null
                  ? "message-body-error message-composer-hint"
                  : "message-composer-hint"
              }
            />
            <button className="button button--primary" type="submit" disabled={sendDisabled}>
              {sending ? "Sending…" : attachmentDrafts.uploading ? "Uploading…" : "Send"}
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
          <p className="field-hint" id="message-composer-hint">
            Markdown and @mentions supported. Up to 10,000 characters. Attach up to 10 files
            (25 MB each). Enter sends; Shift+Enter adds a new line.
          </p>
        </form>
      </section>

      {threadOpen && conversationId !== null && selectedRootId !== null ? (
        <ThreadPanel
          key={`${conversationId}:${selectedRootId}`}
          conversationId={conversationId}
          rootMessageId={selectedRootId}
          session={session}
          canModeratePublicChannel={canModeratePublicChannel}
          onClose={handleCloseThread}
          onSignedOut={onSignedOut}
          onAccessLost={onAccessLost}
          onRootUpdated={handleRootUpdated}
          onRootMessageChanged={handleRootMessageChanged}
          mentionCandidates={mentionCandidates}
          onThreadReadState={handleThreadReadState}
        />
      ) : null}
    </div>
  );
}
