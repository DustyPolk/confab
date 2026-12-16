import type { LocalEntry, TimelineEntry } from "./timeline-state";
import { formatThreadReplyCount } from "../shared/threads";

/** Formats a Message timestamp for compact display (local time zone). */
export function formatMessageTimestamp(iso: string): string {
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

export interface MessageItemProps {
  entry: TimelineEntry;
  /**
   * Root Messages in a main timeline show a Reply affordance plus reply count
   * and last-reply metadata. Replies and Thread-panel roots do not pass this.
   */
  onOpenThread?: (rootMessageId: string) => void;
  /** Retry handler for a failed optimistic entry. */
  onRetry?: (entry: LocalEntry) => void;
  retryDisabled?: boolean;
}

/**
 * One rendered Message (root or Reply), shared by the main timeline and the
 * Thread panel. Shows author Avatar, display name, Handle, timestamp, body,
 * send state, and failed-send Retry. Only root Messages in the main timeline
 * receive `onOpenThread` and therefore show Reply controls; Replies never do.
 */
export function MessageItem({
  entry,
  onOpenThread,
  onRetry,
  retryDisabled = false,
}: MessageItemProps): React.JSX.Element {
  const view =
    entry.kind === "sent"
      ? {
          key: entry.message.id,
          messageId: entry.message.id,
          author: entry.message.author,
          body: entry.message.body,
          createdAt: entry.message.createdAt,
          state: "sent" as const,
        }
      : {
          key: `local:${entry.clientMessageId}`,
          messageId: null,
          author: entry.author,
          body: entry.body,
          createdAt: entry.createdAt,
          state: entry.state,
        };

  const rootThread =
    entry.kind === "sent" &&
    entry.message.rootMessageId === null &&
    onOpenThread !== undefined
      ? entry.message.thread
      : null;
  const canReply =
    entry.kind === "sent" &&
    entry.message.rootMessageId === null &&
    onOpenThread !== undefined;
  const replyCount = rootThread?.replyCount ?? 0;
  const lastReplyAuthor = rootThread?.lastReplyAuthor ?? null;
  const lastReplyAt = rootThread?.lastReplyAt ?? null;

  return (
    <li
      className={`message-item message-item--${view.state}`}
      data-message-state={view.state}
      data-message-id={view.messageId ?? undefined}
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
              disabled={retryDisabled || onRetry === undefined}
              onClick={() => {
                onRetry?.(entry);
              }}
            >
              Retry
            </button>
          </div>
        ) : null}
        {canReply ? (
          <div className="message-thread-meta">
            <button
              className="thread-action"
              type="button"
              data-testid="thread-reply-button"
              title="Reply in thread"
              onClick={() => {
                if (entry.kind === "sent") {
                  onOpenThread?.(entry.message.id);
                }
              }}
            >
              Reply
            </button>
            {replyCount > 0 ? (
              <>
                <button
                  className="thread-count"
                  type="button"
                  data-testid="thread-reply-count"
                  title="Open thread"
                  onClick={() => {
                    if (entry.kind === "sent") {
                      onOpenThread?.(entry.message.id);
                    }
                  }}
                >
                  {formatThreadReplyCount(replyCount)}
                </button>
                {lastReplyAuthor !== null && lastReplyAt !== null ? (
                  <span className="thread-last-reply" data-testid="thread-last-reply">
                    Last reply by{" "}
                    <span className="thread-last-author">{lastReplyAuthor.displayName}</span> (
                    @{lastReplyAuthor.handle}){" "}
                    <time className="thread-last-time" dateTime={lastReplyAt}>
                      {formatMessageTimestamp(lastReplyAt)}
                    </time>
                  </span>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}
