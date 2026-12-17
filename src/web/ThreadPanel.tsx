import { useCallback, useEffect, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  MemberDirectoryEntry,
  Message,
  ThreadReadState,
  ThreadSummary,
} from "../shared/api";
import { createClientMessageId } from "../shared/messages";
import { formatThreadReplyCount, mergeThreadSummaries } from "../shared/threads";
import { validateMessageComposition } from "../shared/validation";
import {
  ApiRequestError,
  addReaction as addReactionRequest,
  deleteMessage as deleteMessageRequest,
  editMessage as editMessageRequest,
  fetchThread,
  markThreadRead as markThreadReadRequest,
  removeReaction as removeReactionRequest,
  sendReply,
} from "./api";
import { AttachmentComposer } from "./AttachmentComposer";
import {
  MentionSuggestions,
  useMentionAutocomplete,
} from "./MentionAutocomplete";
import { MessageItem } from "./MessageItem";
import { useRealtime } from "./realtime";
import {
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
  type TimelineEntry,
} from "./timeline-state";
import { useAttachmentDrafts } from "./use-attachment-drafts";
import { useReadMarker } from "./use-read-marker";

export interface ThreadPanelProps {
  conversationId: string;
  rootMessageId: string;
  session: AuthSessionResponse;
  /**
   * True when the acting Member is an Admin viewing a public Channel; Admins
   * may delete any Message there, while private Channels and DMs stay
   * author-only.
   */
  canModeratePublicChannel?: boolean;
  onClose: () => void;
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
  /**
   * Reports authoritative Thread metadata for the root so the main timeline's
   * root entry stays consistent with the open Thread panel.
   */
  onRootUpdated: (rootMessageId: string, summary: ThreadSummary) => void;
  /**
   * Reports a changed root Message (edit or Tombstone) made in the panel so
   * the main timeline updates in place without waiting for a realtime event.
   */
  onRootMessageChanged: (message: Message) => void;
  /**
   * Active Members with access to this Conversation, used for Handle
   * autocomplete in the Reply composer. The parent timeline already loads them
   * for its own composer, so the Thread panel reuses the same list.
   */
  mentionCandidates: readonly MemberDirectoryEntry[];
  /**
   * Reports the acting Member's authoritative Thread read state (from the
   * Thread fetch, a read response, or a `read-state.updated` event) so the
   * main timeline's root unread indicator stays in sync without waiting for the
   * realtime event.
   */
  onThreadReadState?: (state: ThreadReadState) => void;
}

interface LoadNewestOptions {
  resync?: boolean;
  allowRefetch?: boolean;
  surfaceError?: boolean;
  signal?: AbortSignal;
}

/**
 * Inline Thread panel for one root Message. It loads the root and one
 * newest-first page of Replies (reversed for chronological display), pages
 * older Replies by sequence cursor, sends optimistic Replies with the same
 * idempotency/retry behavior as the main composer, and receives live Replies
 * over the shared realtime connection without duplicating optimistic entries.
 *
 * Replies support the same author-only edit and delete controls as roots
 * (Admins may delete any Message only in public Channels). Reply edits update
 * in place; Reply Tombstones remain as placeholders and update the root's
 * reply count and last-reply metadata from the versioned `rootThread` summary.
 * A Tombstoned root keeps its Replies readable, shows as a content-free
 * placeholder, and replaces the Reply composer with a closed-Replies note.
 *
 * Replies consume the Conversation's shared sequence, so Thread pages never
 * assume contiguous reply sequences: gap detection uses the Conversation
 * sequence frontier (`latestSequence` plus observed events, roots and Replies
 * alike) and reconnect re-fetches the newest Thread page. Reply-to-Reply is
 * never offered because only the root is rendered with Thread context; the
 * server also rejects a Reply ID as a root. Closing the panel returns to the
 * Conversation.
 *
 * Reactions: the panel's root and Replies render the same `ReactionBar` as the
 * main timeline (counts, who-reacted, own toggle, built-in Unicode picker).
 * Add/remove responses reconcile the affected Message in place (and report a
 * changed root back to the main timeline); live `reaction.updated` events
 * update the matching root or Reply with the viewer-specific summary without
 * changing Thread metadata, and a `409 message_deleted` conflict re-fetches the
 * Thread so a deleted Message becomes an inert Tombstone with no controls.
 */
export function ThreadPanel({
  conversationId,
  rootMessageId,
  session,
  canModeratePublicChannel = false,
  onClose,
  onSignedOut,
  onAccessLost,
  onRootUpdated,
  onRootMessageChanged,
  mentionCandidates,
  onThreadReadState,
}: ThreadPanelProps): React.JSX.Element {
  const userId = session.user.id;
  const { subscribe, reconnectCount } = useRealtime();
  const attachmentDrafts = useAttachmentDrafts({
    resetKey: `thread:${conversationId}:${rootMessageId}`,
    onUnauthorized: onSignedOut,
  });

  const [root, setRoot] = useState<Message | null>(null);
  const rootRef = useRef<Message | null>(null);
  const rootThreadRef = useRef<ThreadSummary | null>(null);
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const entriesRef = useRef<TimelineEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loadingRef = useRef(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const observedSequenceRef = useRef<number | null>(null);
  const newestSeqRef = useRef(0);
  const seenReconnectCount = useRef(reconnectCount);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const loadNewestPageRef = useRef<(options?: LoadNewestOptions) => Promise<void>>(async () => {});
  const rootTombstoned = root !== null && root.deletedAt !== null;

  const mention = useMentionAutocomplete({
    listboxId: "thread-mention-listbox",
    value: draft,
    candidates: mentionCandidates,
    disabled: sending || loading || root === null || rootTombstoned,
    textareaRef,
    onChange: (next) => {
      setDraft(next);
      if (bodyError !== null) {
        setBodyError(null);
      }
    },
  });
  const [knownReadSequence, setKnownReadSequence] = useState<number | null>(null);
  const onThreadReadStateRef = useRef(onThreadReadState);
  onThreadReadStateRef.current = onThreadReadState;
  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  const onAccessLostRef = useRef(onAccessLost);
  onAccessLostRef.current = onAccessLost;

  const commitEntries = useCallback((next: TimelineEntry[]): void => {
    entriesRef.current = next;
    setEntries(next);
  }, []);

  const commitNextCursor = useCallback((next: string | null): void => {
    nextCursorRef.current = next;
    setNextCursor(next);
  }, []);

  /**
   * Applies an authoritative Thread read state: advances the local known read
   * baseline (so auto-marking never re-submits an older position) and reports
   * the state to the main timeline's root indicator. For a non-participant the
   * newest Thread sequence counts as handled so opening a Thread does not spam
   * no-op reads; a later Reply (or ticket 17 mention participation) raises the
   * newest sequence again and triggers a real read.
   */
  const applyThreadState = useCallback((state: ThreadReadState): void => {
    const handledSequence = state.participant
      ? (state.readSequence ?? 0)
      : state.latestSequence;
    setKnownReadSequence((previous) => Math.max(previous ?? 0, handledSequence));
    onThreadReadStateRef.current?.(state);
  }, []);

  /**
   * Applies authoritative Thread metadata to the panel's root and reports it
   * to the main timeline. Merging is ordered by the Thread version, so
   * responses, live events, and fetches can arrive in any order without
   * regressing the reply count or last-reply metadata (even when deleting a
   * Reply lowers the count).
   */
  const applyThreadMetadata = useCallback(
    (summary: ThreadSummary): void => {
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
      onRootUpdated(rootMessageId, merged);
    },
    [onRootUpdated, rootMessageId],
  );

  /**
   * Applies a canonical root snapshot (from a fetch, a live edit/delete event,
   * or an edit/delete response) without regressing content or Thread metadata:
   * a Tombstone is terminal, an older edit never overwrites a newer one, and
   * Thread metadata merges by version. Reports the result to the main timeline
   * so both views stay consistent.
   */
  const applyRootSnapshot = useCallback(
    (incoming: Message): void => {
      if (incoming.id !== rootMessageId) {
        return;
      }
      const nextRoot = reconcileMessageSnapshot(rootRef.current, incoming, userId);
      rootThreadRef.current = nextRoot.thread;
      rootRef.current = nextRoot;
      setRoot(nextRoot);
      if (nextRoot.thread !== null) {
        onRootUpdated(rootMessageId, nextRoot.thread);
      }
      onRootMessageChanged(nextRoot);
    },
    [onRootMessageChanged, onRootUpdated, rootMessageId, userId],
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
   * Saves an edit from inside the Thread panel (root or Reply) and reconciles
   * the canonical result in place. A root change is also reported to the main
   * timeline; a Reply's root Thread summary is refreshed from the response.
   */
  const handleEditMessage = useCallback(
    async (messageId: string, body: string): Promise<void> => {
      try {
        const result = await editMessageRequest(messageId, body);
        if (result.message.id === rootMessageId) {
          applyRootSnapshot(result.message);
        } else {
          commitEntries(reconcileMessage(entriesRef.current, result.message, userId));
          if (result.rootThread !== null) {
            applyThreadMetadata(result.rootThread);
          }
        }
      } catch (error) {
        await handleMessageMutationError(error);
      }
    },
    [
      applyRootSnapshot,
      applyThreadMetadata,
      commitEntries,
      handleMessageMutationError,
      rootMessageId,
      userId,
    ],
  );

  /**
   * Deletes a Message from inside the Thread panel. Deleting a Reply replaces
   * only that Reply with a Tombstone and applies the root's updated Thread
   * summary from the response; deleting the root keeps existing Replies and
   * shows the root as a Tombstone with Replies closed.
   */
  const handleDeleteMessage = useCallback(
    async (messageId: string): Promise<void> => {
      try {
        const result = await deleteMessageRequest(messageId);
        if (result.message.id === rootMessageId) {
          applyRootSnapshot(result.message);
        } else {
          commitEntries(reconcileMessage(entriesRef.current, result.message, userId));
          if (result.rootThread !== null) {
            applyThreadMetadata(result.rootThread);
          }
        }
      } catch (error) {
        await handleMessageMutationError(error);
      }
    },
    [
      applyRootSnapshot,
      applyThreadMetadata,
      commitEntries,
      handleMessageMutationError,
      rootMessageId,
      userId,
    ],
  );

  /**
   * Applies one Reaction add/remove for the panel's root or a Reply. A root
   * change goes through `applyRootSnapshot` so the main timeline updates too;
   * a Reply change reconciles in place. Access/session failures follow the
   * edit/delete handling, and a `message_deleted` conflict re-fetches the
   * Thread so the Tombstone replaces the Message and its controls disappear.
   */
  const handleReaction = useCallback(
    async (messageId: string, emoji: string, action: "add" | "remove"): Promise<void> => {
      try {
        const result =
          action === "add"
            ? await addReactionRequest(messageId, emoji)
            : await removeReactionRequest(messageId, emoji);
        if (result.message.id === rootMessageId) {
          applyRootSnapshot(result.message);
        } else {
          commitEntries(reconcileMessage(entriesRef.current, result.message, userId));
        }
      } catch (error) {
        if (error instanceof ApiRequestError && error.code === "message_deleted") {
          // Tombstoned elsewhere: refresh the Thread so the Message turns inert.
          void loadNewestPageRef.current();
        }
        await handleMessageMutationError(error);
      }
    },
    [
      applyRootSnapshot,
      commitEntries,
      handleMessageMutationError,
      rootMessageId,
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

  /**
   * Fetches the newest Thread page (root + newest-first Replies) and merges it
   * into current state, preserving optimistic entries. Used for initial load,
   * reconnect, and gap resync; `resync` replaces a stale loaded Reply window
   * so a detected gap never leaves a hole.
   */
  const loadNewestPage = useCallback(
    async (options: LoadNewestOptions = {}): Promise<void> => {
      const seq = ++newestSeqRef.current;
      try {
        const result = await fetchThread(conversationId, rootMessageId, {
          signal: options.signal,
        });
        if (seq !== newestSeqRef.current || options.signal?.aborted === true) {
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
        if (options.surfaceError === true) {
          loadingRef.current = false;
          setLoading(false);
        }
        if (merged.needsRefetch && options.allowRefetch !== false) {
          void loadNewestPageRef.current({ allowRefetch: false });
        }
      } catch (error) {
        if (seq !== newestSeqRef.current || options.signal?.aborted === true) {
          return;
        }
        if (options.surfaceError === true) {
          loadingRef.current = false;
          setLoading(false);
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          if (options.surfaceError === true) {
            setLoadError(error.message);
          }
          if (error.status === 403 || error.status === 404) {
            await onAccessLost();
          }
          return;
        }
        if (options.surfaceError === true) {
          setLoadError("Could not load this Thread. Please try again.");
        }
      }
    },
    [
      conversationId,
      rootMessageId,
      userId,
      applyRootSnapshot,
      applyThreadState,
      commitEntries,
      commitNextCursor,
      onAccessLost,
      onSignedOut,
    ],
  );
  loadNewestPageRef.current = loadNewestPage;

  useEffect(() => {
    const controller = new AbortController();
    newestSeqRef.current += 1;
    observedSequenceRef.current = null;
    rootThreadRef.current = null;
    rootRef.current = null;
    setRoot(null);
    entriesRef.current = [];
    setEntries([]);
    nextCursorRef.current = null;
    setNextCursor(null);
    setKnownReadSequence(null);
    loadingRef.current = true;
    setLoading(true);
    setLoadError(null);
    setOlderError(null);
    setLoadingOlder(false);
    setBodyError(null);
    setDraft("");
    setSending(false);
    void loadNewestPage({ surfaceError: true, signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [conversationId, rootMessageId, loadAttempt, loadNewestPage]);

  // Live Replies and root metadata: reconcile matching Replies (including
  // edits and Tombstones) into the panel, apply authoritative root Thread
  // metadata, update the root itself when it is edited or Tombstoned, and
  // resync on a Conversation sequence gap. Events for other Conversations are
  // ignored.
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "message.created") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        const { message, rootThread, rootMessageId: eventRootId, sequence } = event.payload;
        const gap = isNewerSequenceGap(observedSequenceRef.current, sequence);
        observedSequenceRef.current = trackObservedSequence(
          observedSequenceRef.current,
          sequence,
        );
        if (eventRootId === rootMessageId) {
          if (rootThread !== null) {
            applyThreadMetadata(rootThread);
          }
          if (message.rootMessageId !== null) {
            commitEntries(reconcileMessage(entriesRef.current, message, userId));
          }
        }
        if (gap && !loadingRef.current) {
          void loadNewestPage({ resync: true });
        }
        return;
      }
      if (event.type === "message.updated" || event.type === "message.deleted") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        const { message, rootThread, rootMessageId: eventRootId, sequence } = event.payload;
        const previousFrontier = observedSequenceRef.current;
        const gap = isNewerSequenceGap(previousFrontier, sequence);
        observedSequenceRef.current = trackObservedSequence(previousFrontier, sequence);
        if (eventRootId === null) {
          // The panel's root was edited or Tombstoned.
          if (message.id === rootMessageId) {
            applyRootSnapshot(message);
          }
        } else if (eventRootId === rootMessageId) {
          if (rootThread !== null) {
            applyThreadMetadata(rootThread);
          }
          if (message.rootMessageId !== null) {
            const known = entriesRef.current.some(
              (entry) => entry.kind === "sent" && entry.message.id === message.id,
            );
            const unseenNewer = previousFrontier === null || sequence > previousFrontier;
            if (known || unseenNewer) {
              commitEntries(reconcileMessage(entriesRef.current, message, userId));
            }
          }
        }
        if (gap && !loadingRef.current) {
          void loadNewestPage({ resync: true });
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
        const { message, rootMessageId: eventRootId, sequence } = event.payload;
        const previousFrontier = observedSequenceRef.current;
        const gap = isNewerSequenceGap(previousFrontier, sequence);
        observedSequenceRef.current = trackObservedSequence(previousFrontier, sequence);
        if (eventRootId === null) {
          if (message.id === rootMessageId) {
            applyRootSnapshot(message);
          }
        } else if (eventRootId === rootMessageId) {
          const known = entriesRef.current.some(
            (entry) => entry.kind === "sent" && entry.message.id === message.id,
          );
          const unseenNewer = previousFrontier === null || sequence > previousFrontier;
          if (known || unseenNewer) {
            commitEntries(reconcileMessage(entriesRef.current, message, userId));
          }
        }
        if (gap && !loadingRef.current) {
          void loadNewestPage({ resync: true });
        }
        return;
      }
      if (event.type === "read-state.updated") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        const state = event.payload.threadReadState;
        if (state !== null && state.rootMessageId === rootMessageId) {
          applyThreadState(state);
        }
      }
    });
  }, [
    conversationId,
    rootMessageId,
    subscribe,
    userId,
    applyRootSnapshot,
    applyThreadMetadata,
    applyThreadState,
    commitEntries,
    loadNewestPage,
    onAccessLost,
  ]);

  // After a reconnect, re-fetch the newest Thread page so Replies missed while
  // offline are recovered without duplicating loaded or optimistic entries.
  useEffect(() => {
    if (reconnectCount === seenReconnectCount.current) {
      return;
    }
    seenReconnectCount.current = reconnectCount;
    if (loadingRef.current) {
      return;
    }
    void loadNewestPage({ surfaceError: rootRef.current === null });
  }, [reconnectCount, loadNewestPage]);

  const deliver = useCallback(
    async (entry: LocalEntry): Promise<void> => {
      setSending(true);
      try {
        const result = await sendReply(conversationId, rootMessageId, {
          body: entry.body,
          clientMessageId: entry.clientMessageId,
          attachmentIds: entry.attachments.map((attachment) => attachment.id),
        });
        observedSequenceRef.current = trackObservedSequence(
          observedSequenceRef.current,
          result.message.sequence,
        );
        commitEntries(reconcileMessage(entriesRef.current, result.message, userId));
        applyThreadMetadata(result.thread);
        setBodyError(null);
      } catch (error) {
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          commitEntries(
            patchLocal(entriesRef.current, entry.clientMessageId, {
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
          patchLocal(entriesRef.current, entry.clientMessageId, {
            state: "failed",
            error: "Could not send the reply. Please try again.",
          }),
        );
      } finally {
        setSending(false);
      }
    },
    [
      conversationId,
      rootMessageId,
      userId,
      applyThreadMetadata,
      commitEntries,
      onAccessLost,
      onSignedOut,
    ],
  );

  const composerDisabled = sending || loading || root === null || rootTombstoned;
  const sendDisabled = composerDisabled || attachmentDrafts.uploading || attachmentDrafts.hasFailed;

  async function handleSend(): Promise<void> {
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
  }

  async function handleRetry(entry: LocalEntry): Promise<void> {
    if (sending || composerDisabled) {
      return;
    }
    commitEntries(
      patchLocal(entriesRef.current, entry.clientMessageId, {
        state: "pending",
        error: null,
      }),
    );
    await deliver({ ...entry, state: "pending", error: null });
  }

  async function handleLoadOlder(): Promise<void> {
    if (loadingOlder || nextCursor === null) {
      return;
    }
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const result = await fetchThread(conversationId, rootMessageId, { before: nextCursor });
      // The older page's root carries current Thread metadata; merge by version.
      applyRootSnapshot(result.root);
      applyThreadState(result.threadState);
      let nextEntries = entriesRef.current;
      for (const reply of result.replies) {
        nextEntries = reconcileMessage(nextEntries, reply, userId);
      }
      commitEntries(nextEntries);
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
      setOlderError("Could not load older replies. Please try again.");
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

  // While the Thread panel is open and the page is visible, advance the
  // participant's Thread read position to the newest loaded Reply (or root).
  // Opening a Thread thus clears its unread Replies and root indicator; new
  // Replies while visible are marked read as they arrive. Non-participants'
  // requests are server-side no-ops.
  const newestLoadedThreadSequence =
    root === null ? null : Math.max(root.sequence, newestSentSequence(entries) ?? 0);
  const advanceThreadRead = useCallback(
    async (sequence: number): Promise<number | null> => {
      try {
        const result = await markThreadReadRequest(conversationId, rootMessageId, { sequence });
        applyThreadState(result.threadState);
        return result.threadState.participant
          ? (result.threadState.readSequence ?? sequence)
          : sequence;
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
    [conversationId, rootMessageId, applyThreadState],
  );
  const handleThreadReadAdvanced = useCallback((sequence: number): void => {
    setKnownReadSequence((previous) => Math.max(previous ?? 0, sequence));
  }, []);
  useReadMarker({
    enabled: root !== null,
    newestSequence: newestLoadedThreadSequence,
    knownReadSequence,
    advance: advanceThreadRead,
    onAdvanced: handleThreadReadAdvanced,
  });

  const replyCount = root?.thread?.replyCount ?? 0;

  return (
    <aside className="thread-panel" data-testid="thread-panel" role="region" aria-label="Thread">
      <header className="thread-panel-head">
        <div className="thread-panel-title">
          <h3>Thread</h3>
          {root !== null ? (
            <span className="thread-panel-count" data-testid="thread-reply-count">
              {formatThreadReplyCount(replyCount)}
            </span>
          ) : null}
        </div>
        <button className="button button--ghost thread-close" type="button" onClick={onClose}>
          Close thread
        </button>
      </header>

      {loadError !== null && root === null ? (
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
      ) : loading ? (
        <p className="muted" role="status">
          Loading thread…
        </p>
      ) : root === null ? (
        <div className="channel-list-state">
          <div className="alert alert--error" role="alert">
            This Thread is unavailable.
          </div>
          <button
            className="button button--ghost"
            type="button"
            onClick={() => setLoadAttempt((attempt) => attempt + 1)}
          >
            Try again
          </button>
        </div>
      ) : (
        <>
          <ol className="message-list thread-root-list" aria-label="Thread root">
            <MessageItem
              entry={sentEntry(root)}
              currentUserId={userId}
              canModeratePublicChannel={canModeratePublicChannel}
              onEditMessage={handleEditMessage}
              onDeleteMessage={handleDeleteMessage}
              onAddReaction={handleAddReaction}
              onRemoveReaction={handleRemoveReaction}
            />
          </ol>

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
                    {loadingOlder ? "Loading older replies…" : "Try again"}
                  </button>
                </>
              ) : loadingOlder ? (
                <p className="muted" role="status">
                  Loading older replies…
                </p>
              ) : (
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => {
                    void handleLoadOlder();
                  }}
                >
                  Load older replies
                </button>
              )}
            </div>
          ) : null}

          {entries.length === 0 ? (
            <div className="conversation-empty thread-empty">
              <p className="empty-title">{rootTombstoned ? "No replies" : "No replies yet"}</p>
              <p className="muted">
                {rootTombstoned
                  ? "This message was deleted. No new replies can be added."
                  : "Start the conversation with a Reply."}
              </p>
            </div>
          ) : (
            <ol className="message-list thread-reply-list" aria-label="Replies">
              {entries.map((entry) => (
                <MessageItem
                  key={entry.kind === "sent" ? entry.message.id : `local:${entry.clientMessageId}`}
                  entry={entry}
                  currentUserId={userId}
                  canModeratePublicChannel={canModeratePublicChannel}
                  onRetry={(failed) => {
                    void handleRetry(failed);
                  }}
                  retryDisabled={sending}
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

      {rootTombstoned ? (
        <p
          className="thread-tombstone-note muted"
          data-testid="thread-tombstone-note"
          role="note"
        >
          This message was deleted. Existing replies remain readable, and no new replies can be
          added.
        </p>
      ) : (
        <form
          className="message-composer thread-composer"
          noValidate
          aria-busy={sending || attachmentDrafts.uploading}
          onSubmit={(event) => {
            event.preventDefault();
            void handleSend();
          }}
        >
          {bodyError !== null ? (
            <p className="field-error" id="thread-reply-error" role="alert">
              {bodyError}
            </p>
          ) : null}
          <AttachmentComposer
            controller={attachmentDrafts}
            inputId="thread-reply-attachments"
            disabled={composerDisabled}
          />
          <div className="message-composer-row">
            <textarea
              ref={textareaRef}
              id="thread-reply-input"
              name="body"
              aria-label="Reply text"
              placeholder={
                root !== null ? `Reply to ${root.author.displayName}` : "Reply in thread"
              }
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
                bodyError !== null ? "thread-reply-error thread-reply-hint" : "thread-reply-hint"
              }
            />
            <button className="button button--primary" type="submit" disabled={sendDisabled}>
              {sending ? "Sending…" : attachmentDrafts.uploading ? "Uploading…" : "Send reply"}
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
          <p className="field-hint" id="thread-reply-hint">
            Markdown and @mentions supported. Up to 10,000 characters. Attach up to 10 files
            (25 MB each). Enter sends; Shift+Enter adds a new line.
          </p>
        </form>
      )}
    </aside>
  );
}
