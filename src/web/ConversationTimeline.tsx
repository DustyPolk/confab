import { useCallback, useEffect, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ConversationSummary,
  MemberDirectoryEntry,
  Message,
} from "../shared/api";
import { createClientMessageId } from "../shared/messages";
import { validateMessageBody } from "../shared/validation";
import { ApiRequestError, fetchMessages, sendDirectMessage, sendMessage } from "./api";
import { useRealtime } from "./realtime";
import {
  isNewerSequenceGap,
  mergeFetchedNewestPage,
  normalizeEntries,
  patchLocal,
  reconcileMessage,
  type LocalEntry,
  type TimelineEntry,
} from "./timeline-state";

/**
 * What this timeline is attached to. An existing Conversation (Channel or DM)
 * loads history and sends through the Conversation Messages API; a new-DM
 * target has no Conversation yet, shows an empty composer, and creates the DM
 * only when its first Message is sent through `POST /api/dm/:recipient/messages`.
 */
export type ConversationTimelineTarget =
  | { kind: "conversation"; conversationId: string }
  | { kind: "new_dm"; recipient: MemberDirectoryEntry };

export interface ConversationTimelineProps {
  target: ConversationTimelineTarget;
  session: AuthSessionResponse;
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
   * Called after a new-DM first Message created or resolved its Conversation,
   * once the sidebar refresh has run. The parent navigates to the DM view.
   */
  onDirectMessageSent?: (
    conversation: ConversationSummary,
    message: Message,
  ) => void | Promise<void>;
}

function formatMessageTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function stateLabel(state: "sent" | "pending" | "failed"): string {
  switch (state) {
    case "sent":
      return "Sent";
    case "pending":
      return "Sending…";
    case "failed":
      return "Failed to send";
  }
}

/**
 * Shared Message timeline and composer for Channels and DMs.
 *
 * History loads oldest-first for display from newest-first API pages; older
 * Messages page in by sequence cursor. Sends are optimistic: a pending Message
 * with a client-generated idempotency key is appended immediately, reconciled
 * to the canonical server Message on success (HTTP response or matching
 * `message.created` event), or marked failed with a Retry that reuses the same
 * key. A new-DM target starts with an empty composer and creates nothing until
 * the first send succeeds.
 *
 * Live updates: a matching `message.created` event reconciles/appends the
 * canonical Message without duplicating optimistic or fetched Messages. A
 * detected sequence gap or a reconnect re-fetches the newest page and merges it
 * without dropping optimistic/pending entries or resetting pagination. A
 * `conversation.updated` removal for this Conversation reports access loss to
 * the parent, which moves the view to its access-lost/denied state. Replies
 * (later tickets) have a non-null `rootMessageId` and are ignored here.
 */
export function ConversationTimeline({
  target,
  session,
  regionLabel,
  placeholder,
  emptyDescription,
  emptyTitle = "No messages yet",
  onSignedOut,
  onRefreshConversations,
  onAccessLost,
  onDirectMessageSent,
}: ConversationTimelineProps): React.JSX.Element {
  const targetKind = target.kind;
  const conversationId = target.kind === "conversation" ? target.conversationId : null;
  const recipientId = target.kind === "new_dm" ? target.recipient.id : null;
  const userId = session.user.id;
  const { subscribe, reconnectCount } = useRealtime();

  const [entries, setEntries] = useState<TimelineEntry[] | null>(() =>
    conversationId === null ? [] : null,
  );
  const entriesRef = useRef<TimelineEntry[] | null>(conversationId === null ? [] : null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const newestReloadSeq = useRef(0);
  const seenReconnectCount = useRef(reconnectCount);

  const commitEntries = useCallback((next: TimelineEntry[] | null): void => {
    entriesRef.current = next;
    setEntries(next);
  }, []);

  const commitNextCursor = useCallback((next: string | null): void => {
    nextCursorRef.current = next;
    setNextCursor(next);
  }, []);

  /**
   * Re-fetches the newest page and reconciles it into the current timeline.
   * Used after a reconnect and when a root `message.created` sequence gap is
   * detected; failures leave the current entries intact and are retried on the
   * next event or reconnect.
   */
  const reloadNewest = useCallback(async (): Promise<void> => {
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
      const merged = mergeFetchedNewestPage(
        entriesRef.current ?? [],
        nextCursorRef.current,
        result,
        userId,
      );
      commitEntries(merged.entries);
      commitNextCursor(merged.nextCursor);
      setLoadError(null);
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
  }, [conversationId, userId, commitEntries, commitNextCursor, onAccessLost, onSignedOut]);

  useEffect(() => {
    const controller = new AbortController();
    // Invalidate any background newest-page reload started for a previous target.
    newestReloadSeq.current += 1;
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
        const merged = mergeFetchedNewestPage(
          entriesRef.current ?? [],
          nextCursorRef.current,
          result,
          userId,
        );
        commitEntries(merged.entries);
        commitNextCursor(merged.nextCursor);
        setLoadError(null);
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
    commitEntries,
    commitNextCursor,
  ]);

  // Live server-push updates for the active Conversation. The subscription only
  // handles the currently displayed Conversation; the sidebar/shell handles the
  // rest. Events for unknown Conversations and duplicates are ignored.
  useEffect(() => {
    if (conversationId === null) {
      return;
    }
    return subscribe((event) => {
      if (event.type === "message.created") {
        if (event.payload.conversationId !== conversationId) {
          return;
        }
        const message = event.payload.message;
        if (message.rootMessageId !== null) {
          // Replies are delivered to Thread panels (ticket 11), not the main timeline.
          return;
        }
        const current = entriesRef.current;
        const gap = isNewerSequenceGap(current ?? [], message.sequence);
        commitEntries(reconcileMessage(current ?? [], message, userId));
        if (gap) {
          void reloadNewest();
        }
        return;
      }
      if (event.type === "conversation.updated") {
        if (event.payload.conversationId === conversationId && event.payload.removed) {
          void onAccessLost();
        }
      }
    });
  }, [conversationId, subscribe, userId, commitEntries, reloadNewest, onAccessLost]);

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
    void reloadNewest();
  }, [conversationId, reconnectCount, reloadNewest]);

  const deliver = useCallback(
    async (entry: LocalEntry): Promise<void> => {
      setSending(true);
      try {
        if (targetKind === "conversation" && conversationId !== null) {
          const result = await sendMessage(conversationId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
          });
          commitEntries(reconcileMessage(entriesRef.current ?? [], result.message, userId));
          setBodyError(null);
          await onRefreshConversations();
        } else if (targetKind === "new_dm" && recipientId !== null) {
          const result = await sendDirectMessage(recipientId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
          });
          commitEntries(reconcileMessage(entriesRef.current ?? [], result.message, userId));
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
      commitEntries,
      onAccessLost,
      onDirectMessageSent,
      onRefreshConversations,
      onSignedOut,
    ],
  );

  async function handleSend(): Promise<void> {
    if (sending || entriesRef.current === null) {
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
      setOlderError("Could not load older messages. Please try again.");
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

  const composerDisabled = sending || entries === null;

  return (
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
              {entries.map((entry) => {
                const view =
                  entry.kind === "sent"
                    ? {
                        key: entry.message.id,
                        author: entry.message.author,
                        body: entry.message.body,
                        createdAt: entry.message.createdAt,
                        state: "sent" as const,
                      }
                    : {
                        key: `local:${entry.clientMessageId}`,
                        author: entry.author,
                        body: entry.body,
                        createdAt: entry.createdAt,
                        state: entry.state,
                      };
                return (
                  <li
                    key={view.key}
                    className={`message-item message-item--${view.state}`}
                    data-message-state={view.state}
                  >
                    <span
                      className="avatar message-avatar"
                      data-testid="message-author-avatar"
                      style={{ backgroundColor: view.author.avatar.color }}
                      aria-hidden="true"
                    >
                      {view.author.avatar.initials}
                    </span>
                    <div className="message-main">
                      <div className="message-head">
                        <span className="message-author">{view.author.displayName}</span>
                        <span className="message-handle">@{view.author.handle}</span>
                        <time className="message-time" dateTime={view.createdAt}>
                          {formatMessageTimestamp(view.createdAt)}
                        </time>
                        <span className={`message-state message-state--${view.state}`}>
                          {stateLabel(view.state)}
                        </span>
                      </div>
                      <p className="message-body">{view.body}</p>
                      {entry.kind === "local" && entry.state === "failed" ? (
                        <div className="message-failure">
                          <p className="message-error" role="alert">
                            {entry.error ?? "Could not send the message. Please try again."}
                          </p>
                          <button
                            className="button button--ghost"
                            type="button"
                            disabled={sending}
                            onClick={() => {
                              void handleRetry(entry);
                            }}
                          >
                            Retry
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </>
      )}

      <form
        className="message-composer"
        noValidate
        aria-busy={sending}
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
        <div className="message-composer-row">
          <textarea
            ref={textareaRef}
            id="message-composer-input"
            name="body"
            aria-label="Message text"
            placeholder={placeholder}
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
              bodyError !== null
                ? "message-body-error message-composer-hint"
                : "message-composer-hint"
            }
          />
          <button className="button button--primary" type="submit" disabled={composerDisabled}>
            {sending ? "Sending…" : "Send"}
          </button>
        </div>
        <p className="field-hint" id="message-composer-hint">
          Plain text up to 10,000 characters. Enter sends; Shift+Enter adds a new line.
        </p>
      </form>
    </section>
  );
}
