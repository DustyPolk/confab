import { useCallback, useEffect, useRef, useState } from "react";

import type { AuthSessionResponse, Message, ThreadSummary } from "../shared/api";
import { createClientMessageId } from "../shared/messages";
import { formatThreadReplyCount, mergeThreadSummaries } from "../shared/threads";
import { validateMessageBody } from "../shared/validation";
import { ApiRequestError, fetchThread, sendReply } from "./api";
import { MessageItem } from "./MessageItem";
import { useRealtime } from "./realtime";
import {
  isNewerSequenceGap,
  mergeFetchedNewestPage,
  normalizeEntries,
  patchLocal,
  reconcileMessage,
  sentEntry,
  trackObservedSequence,
  type LocalEntry,
  type TimelineEntry,
} from "./timeline-state";

export interface ThreadPanelProps {
  conversationId: string;
  rootMessageId: string;
  session: AuthSessionResponse;
  onClose: () => void;
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
  /**
   * Reports authoritative Thread metadata for the root so the main timeline's
   * root entry stays consistent with the open Thread panel.
   */
  onRootUpdated: (rootMessageId: string, summary: ThreadSummary) => void;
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
 * Replies consume the Conversation's shared sequence, so Thread pages never
 * assume contiguous reply sequences: gap detection uses the Conversation
 * sequence frontier (`latestSequence` plus observed events, roots and Replies
 * alike) and reconnect re-fetches the newest Thread page. Reply-to-Reply is
 * never offered because only the root is rendered with Thread context; the
 * server also rejects a Reply ID as a root. Closing the panel returns to the
 * Conversation.
 */
export function ThreadPanel({
  conversationId,
  rootMessageId,
  session,
  onClose,
  onSignedOut,
  onAccessLost,
  onRootUpdated,
}: ThreadPanelProps): React.JSX.Element {
  const userId = session.user.id;
  const { subscribe, reconnectCount } = useRealtime();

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

  const commitEntries = useCallback((next: TimelineEntry[]): void => {
    entriesRef.current = next;
    setEntries(next);
  }, []);

  const commitNextCursor = useCallback((next: string | null): void => {
    nextCursorRef.current = next;
    setNextCursor(next);
  }, []);

  /**
   * Applies authoritative Thread metadata to the panel's root and reports it
   * to the main timeline. Merging is monotonic, so responses, live events, and
   * fetches can arrive in any order without regressing the reply count.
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

  const applyFetchedRoot = useCallback(
    (fetchedRoot: Message): void => {
      const merged = mergeThreadSummaries(rootThreadRef.current, fetchedRoot.thread);
      const thread = merged ?? fetchedRoot.thread;
      const nextRoot = thread === fetchedRoot.thread ? fetchedRoot : { ...fetchedRoot, thread };
      rootThreadRef.current = thread;
      rootRef.current = nextRoot;
      setRoot(nextRoot);
      if (thread !== null) {
        onRootUpdated(rootMessageId, thread);
      }
    },
    [onRootUpdated, rootMessageId],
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
        applyFetchedRoot(result.root);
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
      applyFetchedRoot,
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

  // Live Replies and root metadata: reconcile matching Replies into the panel,
  // apply authoritative root Thread metadata, and resync on a Conversation
  // sequence gap. Events for other Conversations are ignored.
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
      if (event.type === "conversation.updated") {
        if (event.payload.conversationId === conversationId && event.payload.removed) {
          void onAccessLost();
        }
      }
    });
  }, [
    conversationId,
    rootMessageId,
    subscribe,
    userId,
    applyThreadMetadata,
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

  const composerDisabled = sending || loading || root === null;

  async function handleSend(): Promise<void> {
    if (composerDisabled) {
      return;
    }
    const validation = validateMessageBody(draft);
    if (!validation.ok) {
      setBodyError(validation.message);
      textareaRef.current?.focus();
      return;
    }
    const optimistic: LocalEntry = {
      kind: "local",
      clientMessageId: createClientMessageId(),
      body: validation.value,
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
      // The older page's root carries current Thread metadata; merge it monotonically.
      applyFetchedRoot(result.root);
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
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    void handleSend();
  }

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
            <MessageItem entry={sentEntry(root)} />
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
              <p className="empty-title">No replies yet</p>
              <p className="muted">Start the conversation with a Reply.</p>
            </div>
          ) : (
            <ol className="message-list thread-reply-list" aria-label="Replies">
              {entries.map((entry) => (
                <MessageItem
                  key={entry.kind === "sent" ? entry.message.id : `local:${entry.clientMessageId}`}
                  entry={entry}
                  onRetry={(failed) => {
                    void handleRetry(failed);
                  }}
                  retryDisabled={sending}
                />
              ))}
            </ol>
          )}
        </>
      )}

      <form
        className="message-composer thread-composer"
        noValidate
        aria-busy={sending}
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
            onChange={(event) => {
              setDraft(event.target.value);
              if (bodyError !== null) {
                setBodyError(null);
              }
            }}
            onKeyDown={handleKeyDown}
            disabled={composerDisabled}
            aria-invalid={bodyError !== null ? true : undefined}
            aria-describedby={
              bodyError !== null ? "thread-reply-error thread-reply-hint" : "thread-reply-hint"
            }
          />
          <button className="button button--primary" type="submit" disabled={composerDisabled}>
            {sending ? "Sending…" : "Send reply"}
          </button>
        </div>
        <p className="field-hint" id="thread-reply-hint">
          Plain text up to 10,000 characters. Enter sends; Shift+Enter adds a new line.
        </p>
      </form>
    </aside>
  );
}
