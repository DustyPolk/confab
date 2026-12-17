import { useMemo } from "react";

import type {
  AuthSessionResponse,
  MemberDirectoryEntry,
  Message,
  ThreadReadState,
  ThreadSummary,
} from "../shared/api";
import { formatThreadReplyCount } from "../shared/threads";
import { CloseIcon } from "./Icons";
import { groupTimelineEntries } from "./message-grouping";
import { MessageItem } from "./MessageItem";
import {
  MessageStreamComposer,
  MessageStreamOlderPagination,
  useMessageStream,
} from "./MessageStream";
import { useUserIdentity } from "./user-identity";

export interface ThreadPanelProps {
  conversationId: string;
  rootMessageId: string;
  session: AuthSessionResponse;
  canModeratePublicChannel?: boolean;
  onClose: () => void;
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
  onRootUpdated: (rootMessageId: string, summary: ThreadSummary) => void;
  onRootMessageChanged: (message: Message) => void;
  mentionCandidates: readonly MemberDirectoryEntry[];
  onThreadReadState?: (state: ThreadReadState) => void;
}

/**
 * Slack-style docked right-hand Thread pane for one root Message, backed by the
 * shared `MessageStream` controller and composer.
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
  const { resolveUser } = useUserIdentity();
  const stream = useMessageStream({
    scope: {
      kind: "thread",
      conversationId,
      rootMessageId,
      onRootUpdated,
      onRootMessageChanged,
      onThreadReadState,
    },
    session,
    mentionCandidates,
    mentionListboxId: "thread-mention-listbox",
    onSignedOut,
    onAccessLost,
  });

  const { root, rootEntry, rootTombstoned } = stream;
  const replyCount = root?.thread?.replyCount ?? 0;
  const groupedReplies = useMemo(() => groupTimelineEntries(stream.entries), [stream.entries]);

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
        <button
          className="button--icon thread-close"
          type="button"
          aria-label="Close thread"
          title="Close thread"
          onClick={onClose}
        >
          <CloseIcon size={17} />
        </button>
      </header>

      <div className="thread-panel-scroll">
        {stream.loadError !== null && root === null ? (
          <div className="channel-list-state">
            <div className="alert alert--error" role="alert">
              {stream.loadError}
            </div>
            <button className="button button--ghost" type="button" onClick={stream.retryLoad}>
              Try again
            </button>
          </div>
        ) : stream.loading ? (
          <p className="muted timeline-loading" role="status">
            Loading thread…
          </p>
        ) : root === null || rootEntry === null ? (
          <div className="channel-list-state">
            <div className="alert alert--error" role="alert">
              This Thread is unavailable.
            </div>
            <button className="button button--ghost" type="button" onClick={stream.retryLoad}>
              Try again
            </button>
          </div>
        ) : (
          <>
            <ol className="message-list thread-root-list" aria-label="Thread root">
              <MessageItem
                entry={rootEntry}
                currentUserId={userId}
                canModeratePublicChannel={canModeratePublicChannel}
                onEditMessage={stream.editMessage}
                onDeleteMessage={stream.deleteMessage}
                onAddReaction={stream.addReaction}
                onRemoveReaction={stream.removeReaction}
              />
            </ol>

            {replyCount > 0 ? (
              <div className="thread-replies-divider" aria-hidden="true">
                {formatThreadReplyCount(replyCount)}
              </div>
            ) : null}

            <MessageStreamOlderPagination older={stream.older} noun="replies" />

            {groupedReplies.length === 0 ? (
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
                {groupedReplies.map(({ entry, compact }) => (
                  <MessageItem
                    key={
                      entry.kind === "sent" ? entry.message.id : `local:${entry.clientMessageId}`
                    }
                    entry={entry}
                    currentUserId={userId}
                    compact={compact}
                    canModeratePublicChannel={canModeratePublicChannel}
                    onRetry={stream.retry}
                    retryDisabled={stream.sending}
                    onEditMessage={stream.editMessage}
                    onDeleteMessage={stream.deleteMessage}
                    onAddReaction={stream.addReaction}
                    onRemoveReaction={stream.removeReaction}
                  />
                ))}
              </ol>
            )}
          </>
        )}
      </div>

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
        <MessageStreamComposer
          controller={stream.composer}
          className="message-composer thread-composer"
          inputId="thread-reply-input"
          attachmentsInputId="thread-reply-attachments"
          errorId="thread-reply-error"
          hintId="thread-reply-hint"
          ariaLabel="Reply text"
          placeholder={
            root !== null ? `Reply to ${resolveUser(root.author).displayName}` : "Reply in thread"
          }
          submitLabel="Send reply"
        />
      )}
    </aside>
  );
}
