import { useCallback, useMemo } from "react";

import type { AuthSessionResponse, MemberDirectoryEntry } from "../shared/api";
import { formatThreadReplyCount } from "../shared/threads";
import type { ConversationSyncEngine, ThreadSyncSnapshot } from "./conversation-sync";
import { CloseIcon } from "./Icons";
import { groupTimelineEntries } from "./message-grouping";
import { MessageItem } from "./MessageItem";
import {
  MessageStreamComposer,
  MessageStreamOlderPagination,
  useMessageComposer,
} from "./MessageStream";
import type { LocalEntry } from "./timeline-state";
import { useReadMarker } from "./use-read-marker";
import { useUserIdentity } from "./user-identity";

export interface ThreadPanelProps {
  conversationId: string;
  engine: ConversationSyncEngine;
  thread: ThreadSyncSnapshot;
  session: AuthSessionResponse;
  canModeratePublicChannel?: boolean;
  onClose: () => void;
  onSignedOut: () => void;
  mentionCandidates: readonly MemberDirectoryEntry[];
}

/**
 * Slack-style docked right-hand Thread pane for one root Message, reading
 * directly from the shared `ConversationSyncEngine` without drilling root
 * synchronization callbacks through parent views.
 */
export function ThreadPanel({
  conversationId,
  engine,
  thread,
  session,
  canModeratePublicChannel = false,
  onClose,
  onSignedOut,
  mentionCandidates,
}: ThreadPanelProps): React.JSX.Element {
  const userId = session.user.id;
  const { resolveUser } = useUserIdentity();
  const resetKey = `thread:${conversationId}:${thread.rootMessageId}`;

  useReadMarker({
    resetKey,
    enabled: thread.root !== null,
    newestSequence: thread.newestReadableSequence,
    knownReadSequence: thread.knownReadSequence,
    advance: engine.markThreadRead,
    onAdvanced: engine.recordThreadReadSequence,
  });

  const composer = useMessageComposer({
    resetKey,
    sending: thread.sending,
    disabled: !thread.loaded || thread.root === null || thread.rootTombstoned,
    mentionCandidates,
    mentionListboxId: "thread-mention-listbox",
    onUnauthorized: onSignedOut,
    onSend: engine.sendReply,
  });

  const handleLoadOlder = useCallback((): void => {
    void engine.loadOlderReplies();
  }, [engine]);

  const handleRetryReply = useCallback(
    (entry: LocalEntry): void => {
      void engine.retryReply(entry);
    },
    [engine],
  );

  const { root, rootEntry, rootTombstoned } = thread;
  const replyCount = root?.thread?.replyCount ?? 0;
  const groupedReplies = useMemo(() => groupTimelineEntries(thread.entries), [thread.entries]);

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
        {thread.loadError !== null && root === null ? (
          <div className="channel-list-state">
            <div className="alert alert--error" role="alert">
              {thread.loadError}
            </div>
            <button
              className="button button--ghost"
              type="button"
              onClick={engine.retryThreadLoad}
            >
              Try again
            </button>
          </div>
        ) : thread.loading ? (
          <p className="muted timeline-loading" role="status">
            Loading thread…
          </p>
        ) : root === null || rootEntry === null ? (
          <div className="channel-list-state">
            <div className="alert alert--error" role="alert">
              This Thread is unavailable.
            </div>
            <button
              className="button button--ghost"
              type="button"
              onClick={engine.retryThreadLoad}
            >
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
                onEditMessage={engine.editMessage}
                onDeleteMessage={engine.deleteMessage}
                onAddReaction={engine.addReaction}
                onRemoveReaction={engine.removeReaction}
              />
            </ol>

            {replyCount > 0 ? (
              <div className="thread-replies-divider" aria-hidden="true">
                {formatThreadReplyCount(replyCount)}
              </div>
            ) : null}

            <MessageStreamOlderPagination
              older={thread.older}
              onLoad={handleLoadOlder}
              noun="replies"
            />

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
                    onRetry={handleRetryReply}
                    retryDisabled={thread.sending}
                    onEditMessage={engine.editMessage}
                    onDeleteMessage={engine.deleteMessage}
                    onAddReaction={engine.addReaction}
                    onRemoveReaction={engine.removeReaction}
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
          controller={composer}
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
