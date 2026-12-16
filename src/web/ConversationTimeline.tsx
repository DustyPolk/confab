import { useCallback, useEffect, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ConversationSummary,
  MemberDirectoryEntry,
  Message,
  MessageAuthor,
} from "../shared/api";
import { createClientMessageId } from "../shared/messages";
import { validateMessageBody } from "../shared/validation";
import { ApiRequestError, fetchMessages, sendDirectMessage, sendMessage } from "./api";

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

type SentEntry = { kind: "sent"; message: Message };

type LocalEntry = {
  kind: "local";
  clientMessageId: string;
  body: string;
  author: MessageAuthor;
  createdAt: string;
  state: "pending" | "failed";
  error: string | null;
};

type TimelineEntry = SentEntry | LocalEntry;

function sentEntry(message: Message): SentEntry {
  return { kind: "sent", message };
}

/**
 * Orders sent Messages by their stable Conversation sequence and keeps local
 * (pending or failed) optimistic Messages after them in creation order. Server
 * Messages are deduplicated by Message ID so a replay or retry never duplicates
 * an item; local entries are deduplicated by client idempotency key.
 */
function normalizeEntries(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const sentById = new Map<string, SentEntry>();
  for (const entry of entries) {
    if (entry.kind === "sent") {
      sentById.set(entry.message.id, entry);
    }
  }
  const orderedSent = [...sentById.values()].sort(
    (left, right) => left.message.sequence - right.message.sequence,
  );
  const localByKey = new Map<string, LocalEntry>();
  for (const entry of entries) {
    if (entry.kind === "local") {
      localByKey.set(entry.clientMessageId, entry);
    }
  }
  return [...orderedSent, ...localByKey.values()];
}

function patchLocal(
  entries: readonly TimelineEntry[],
  clientMessageId: string,
  patch: Partial<Pick<LocalEntry, "state" | "error">>,
): TimelineEntry[] {
  return normalizeEntries(
    entries.map((entry) =>
      entry.kind === "local" && entry.clientMessageId === clientMessageId
        ? { ...entry, ...patch }
        : entry,
    ),
  );
}

/**
 * Replaces the optimistic entry for a successful send with the canonical
 * server Message. A response that is already present (for example an
 * idempotent replay after a lost response) updates in place instead of
 * appending a duplicate.
 */
function reconcileSent(entries: readonly TimelineEntry[], message: Message): TimelineEntry[] {
  const withoutLocal = entries.filter(
    (entry) => !(entry.kind === "local" && entry.clientMessageId === message.clientMessageId),
  );
  const alreadySent = withoutLocal.some(
    (entry) => entry.kind === "sent" && entry.message.id === message.id,
  );
  if (alreadySent) {
    return normalizeEntries(
      withoutLocal.map((entry) =>
        entry.kind === "sent" && entry.message.id === message.id
          ? { kind: "sent", message }
          : entry,
      ),
    );
  }
  return normalizeEntries([...withoutLocal, sentEntry(message)]);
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
 * to the canonical server Message on success, or marked failed with a Retry
 * that reuses the same key. A new-DM target starts with an empty composer and
 * creates nothing until the first send succeeds. Conversation summaries are
 * refreshed after a successful send so sidebar last-activity metadata updates.
 * No live WebSocket updates arrive until ticket 10.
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

  const [entries, setEntries] = useState<TimelineEntry[] | null>(() =>
    conversationId === null ? [] : null,
  );
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setEntries(conversationId === null ? [] : null);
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
        setEntries((current) =>
          normalizeEntries([
            ...result.messages.map(sentEntry),
            ...(current ?? []).filter((entry): entry is LocalEntry => entry.kind === "local"),
          ]),
        );
        setNextCursor(result.nextCursor);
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
  }, [conversationId, recipientId, loadAttempt, onAccessLost, onSignedOut]);

  const deliver = useCallback(
    async (entry: LocalEntry): Promise<void> => {
      setSending(true);
      try {
        if (targetKind === "conversation" && conversationId !== null) {
          const result = await sendMessage(conversationId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
          });
          setEntries((current) => reconcileSent(current ?? [], result.message));
          setBodyError(null);
          await onRefreshConversations();
        } else if (targetKind === "new_dm" && recipientId !== null) {
          const result = await sendDirectMessage(recipientId, {
            body: entry.body,
            clientMessageId: entry.clientMessageId,
          });
          setEntries((current) => reconcileSent(current ?? [], result.message));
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
          setEntries((current) =>
            patchLocal(current ?? [], entry.clientMessageId, {
              state: "failed",
              error: error.message,
            }),
          );
          if (error.status === 403 || error.status === 404) {
            await onAccessLost();
          }
          return;
        }
        setEntries((current) =>
          patchLocal(current ?? [], entry.clientMessageId, {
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
      onAccessLost,
      onDirectMessageSent,
      onRefreshConversations,
      onSignedOut,
    ],
  );

  async function handleSend(): Promise<void> {
    if (sending || entries === null) {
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
    setEntries((current) => normalizeEntries([...(current ?? []), optimistic]));
    await deliver(optimistic);
  }

  async function handleRetry(entry: LocalEntry): Promise<void> {
    if (sending) {
      return;
    }
    setEntries((current) =>
      patchLocal(current ?? [], entry.clientMessageId, { state: "pending", error: null }),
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
      setEntries((current) =>
        normalizeEntries([...(current ?? []), ...result.messages.map(sentEntry)]),
      );
      setNextCursor(result.nextCursor);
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
