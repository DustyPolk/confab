import type {
  AuthSessionResponse,
  MemberDirectoryEntry,
  Message,
  ThreadReadState,
  ThreadSummary,
} from "../shared/api";
import { formatThreadReplyCount } from "../shared/threads";
import { MessageItem } from "./MessageItem";
import {
  MessageStreamComposer,
  MessageStreamOlderPagination,
  useMessageStream,
} from "./MessageStream";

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

/**
 * Inline Thread panel for one root Message, backed by the shared
 * `MessageStream` controller and composer. Supplies only Thread header chrome,
 * root presentation, and the closed-Replies tombstone note.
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
        <p className="muted" role="status">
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

          <MessageStreamOlderPagination older={stream.older} noun="replies" />

          {stream.entries.length === 0 ? (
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
              {stream.entries.map((entry) => (
                <MessageItem
                  key={entry.kind === "sent" ? entry.message.id : `local:${entry.clientMessageId}`}
                  entry={entry}
                  currentUserId={userId}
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
            root !== null ? `Reply to ${root.author.displayName}` : "Reply in thread"
          }
          submitLabel="Send reply"
        />
      )}
    </aside>
  );
}
