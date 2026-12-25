import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { AuthSessionResponse, MemberDirectoryEntry, Message } from "../shared/api";
import { formatThreadReplyCount } from "../shared/threads";
import { useIsArchived } from "./archived";
import { LoadingNote, useConnection } from "./connection";
import { useAppMenuActions } from "./context-menu/app-actions";
import { findSentMessage, resolveMessageRegionMenu } from "./context-menu/message-region";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { useLaterList } from "./later-list";
import type { ConversationSyncEngine, ThreadSyncSnapshot } from "./conversation-sync";
import { CloseIcon } from "./Icons";
import { groupTimelineEntries } from "./message-grouping";
import { messageJumpPath } from "./message-links";
import { firstNewEntry, markUnread, NewMessagesLine } from "./mark-unread";
import { MessageItem } from "./MessageItem";
import {
  HIGHLIGHT_DURATION_MS,
  MessageStreamComposer,
  MessageStreamOlderPagination,
  useMessageComposer,
} from "./MessageStream";
import { mayMarkRead } from "./reading";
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
  /** Optional Reply ID from `?reply=` to scroll into view and briefly highlight. */
  targetReplyMessageId?: string | null;
  /** Set of currently pinned Message IDs in this Conversation. */
  pinnedMessageIds?: ReadonlySet<string>;
  /** Pins a live Message in this Conversation. */
  onPinMessage?: (messageId: string) => Promise<void>;
  /** Unpins a live Message in this Conversation. */
  onUnpinMessage?: (messageId: string) => Promise<void>;
  /** Makes a Task from a Message. Only a Channel has Projects. */
  onCreateTask?: (message: Message) => void;
  /** SPA path of this Conversation; enables "Copy link to message". */
  conversationPath?: string;
}

const MAX_AUTO_REPLY_PAGE_LOADS = 10;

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
  targetReplyMessageId = null,
  pinnedMessageIds,
  onPinMessage,
  onUnpinMessage,
  onCreateTask,
  conversationPath,
}: ThreadPanelProps): React.JSX.Element {
  const { serverReached } = useConnection();
  const userId = session.user.id;
  const { resolveUser } = useUserIdentity();
  const resetKey = `thread:${conversationId}:${thread.rootMessageId}`;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [highlightedReplyId, setHighlightedReplyId] = useState<string | null>(null);
  const scrolledReplyKeyRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoLoadCountRef = useRef(0);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    autoLoadCountRef.current = 0;
  }, [thread.rootMessageId, targetReplyMessageId]);

  useEffect(() => {
    if (
      targetReplyMessageId === null ||
      !thread.loaded ||
      thread.loading
    ) {
      return;
    }
    const jumpKey = `${thread.rootMessageId}:${targetReplyMessageId}`;
    if (scrolledReplyKeyRef.current === jumpKey) {
      return;
    }
    const hasReply = thread.entries.some(
      (entry) => entry.kind === "sent" && entry.message.id === targetReplyMessageId,
    );
    if (!hasReply) {
      if (
        thread.older.hasMore &&
        !thread.older.loading &&
        thread.older.error === null &&
        autoLoadCountRef.current < MAX_AUTO_REPLY_PAGE_LOADS
      ) {
        autoLoadCountRef.current += 1;
        void engine.loadOlderReplies();
      }
      return;
    }
    scrolledReplyKeyRef.current = jumpKey;
    setHighlightedReplyId(targetReplyMessageId);
    const container = scrollRef.current;
    if (container !== null) {
      const targetEl = container.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(targetReplyMessageId)}"]`,
      );
      if (targetEl !== null) {
        targetEl.scrollIntoView({ block: "center" });
      }
    }
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedReplyId((current) => (current === targetReplyMessageId ? null : current));
    }, HIGHLIGHT_DURATION_MS);
  }, [
    engine,
    targetReplyMessageId,
    thread.entries,
    thread.loaded,
    thread.loading,
    thread.older.error,
    thread.older.hasMore,
    thread.older.loading,
    thread.rootMessageId,
  ]);

  useReadMarker({
    resetKey: `${resetKey}:${thread.reading.visit}`,
    enabled: thread.root !== null && mayMarkRead(thread.reading),
    newestSequence: thread.newestReadableSequence,
    knownReadSequence: thread.reading.readSequence,
    advance: engine.markThreadRead,
  });

  const composer = useMessageComposer({
    resetKey,
    draftPlace: { conversationId, threadRootId: thread.rootMessageId },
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

  const appActions = useAppMenuActions();
  const later = useLaterList();
  const archived = useIsArchived();
  const messageMenuTargets = useContextMenuTargets((target) =>
    !serverReached ? null : resolveMessageRegionMenu(target, {
      viewerId: userId,
      canModeratePublicChannel,
      wired: {
        openThread: false,
        edit: !archived,
        delete: true,
        react: !archived,
        pin: !archived && onPinMessage !== undefined && onUnpinMessage !== undefined,
        createTask: !archived && onCreateTask !== undefined,
        markUnread: true,
      },
      findMessage: (messageId) =>
        (rootEntry !== null ? findSentMessage([rootEntry], messageId) : null) ??
        findSentMessage(thread.entries, messageId),
      isPinned: (messageId) => pinnedMessageIds?.has(messageId) ?? false,
      linkPath: (message) =>
        conversationPath === undefined
          ? null
          : messageJumpPath(conversationPath, { ...message, rootSequence: root?.sequence ?? null }),
      openDirectMessage: appActions?.openDirectMessage,
      later,
      createTask: onCreateTask,
      markUnread: (message) => markUnread(engine, message, later),
      takesPartInThread: thread.takesPart,
    }),
  );

  const firstNew = firstNewEntry(thread.entries, thread.reading.newAfter, thread.older.hasMore);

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

      <div className="thread-panel-scroll" ref={scrollRef} {...messageMenuTargets}>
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
          <LoadingNote className="timeline-loading">Loading thread…</LoadingNote>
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
                onVoteInPoll={engine.voteInPoll}
                onClosePoll={engine.closePoll}
                isPinned={
                  rootEntry.kind === "sent" &&
                  pinnedMessageIds !== undefined &&
                  pinnedMessageIds.has(rootEntry.message.id)
                }
                onPinMessage={onPinMessage}
                onUnpinMessage={onUnpinMessage}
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
                    : archived
                      ? "This Channel is archived. No new replies can be added."
                      : "Start the conversation with a Reply."}
                </p>
              </div>
            ) : (
              <ol className="message-list thread-reply-list" aria-label="Replies">
                {groupedReplies.map(({ entry, compact }) => (
                  <Fragment
                    key={
                      entry.kind === "sent" ? entry.message.id : `local:${entry.clientMessageId}`
                    }
                  >
                    {entry === firstNew ? <NewMessagesLine label="New replies" /> : null}
                    <MessageItem
                      entry={entry}
                      currentUserId={userId}
                      compact={compact && entry !== firstNew}
                      highlighted={
                        entry.kind === "sent" &&
                        highlightedReplyId !== null &&
                        entry.message.id === highlightedReplyId
                      }
                      canModeratePublicChannel={canModeratePublicChannel}
                      onRetry={handleRetryReply}
                      retryDisabled={thread.sending}
                      onEditMessage={engine.editMessage}
                      onDeleteMessage={engine.deleteMessage}
                      onAddReaction={engine.addReaction}
                      onRemoveReaction={engine.removeReaction}
                      isPinned={
                        entry.kind === "sent" &&
                        pinnedMessageIds !== undefined &&
                        pinnedMessageIds.has(entry.message.id)
                      }
                      onPinMessage={onPinMessage}
                      onUnpinMessage={onUnpinMessage}
                    />
                  </Fragment>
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
      ) : archived ? (
        <p className="thread-tombstone-note muted" data-testid="thread-archived-note" role="note">
          This Channel is archived. No new replies can be added.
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
