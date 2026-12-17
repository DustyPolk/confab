import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type {
  AuthSessionResponse,
  ConversationReadState,
  ConversationSummary,
  MemberDirectoryEntry,
  Message,
} from "../shared/api";
import { useMentionCandidates } from "./MentionAutocomplete";
import { groupTimelineEntries } from "./message-grouping";
import { MessageItem } from "./MessageItem";
import {
  MessageStreamComposer,
  MessageStreamOlderPagination,
  useMessageStream,
  type MessageStreamScope,
} from "./MessageStream";
import { ThreadPanel } from "./ThreadPanel";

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
  canModeratePublicChannel?: boolean;
  regionLabel: string;
  placeholder: string;
  emptyDescription: string;
  emptyTitle?: string;
  onSignedOut: () => void;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  onAccessLost: () => Promise<void>;
  mentionScope?: ConversationMentionScope;
  onConversationReadState?: (state: ConversationReadState) => void;
  initialThreadRootId?: string | null;
  onThreadRouteChange?: (rootMessageId: string | null) => void;
  onDirectMessageSent?: (
    conversation: ConversationSummary,
    message: Message,
  ) => void | Promise<void>;
  /** Optional mutually-exclusive right pane (e.g. Channel Members) shown when no Thread is open. */
  rightPane?: ReactNode;
}

/**
 * Shared Slack-style Message timeline and docked composer for Channels and DMs,
 * plus the docked right-hand Thread pane (or fallback right pane such as
 * Channel Members). Renders centered date dividers and 5-minute same-author
 * compact message groups inside an independently scrolling feed.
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
  rightPane = null,
}: ConversationTimelineProps): React.JSX.Element {
  const conversationId = target.kind === "conversation" ? target.conversationId : null;
  const userId = session.user.id;
  const [selectedRootId, setSelectedRootId] = useState<string | null>(
    initialThreadRootId ?? null,
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const prevConversationIdRef = useRef<string | null>(null);
  const prevLastKeyRef = useRef<string | null>(null);

  const mentionCandidates = useMentionCandidates({
    kind:
      target.kind === "new_dm"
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

  const streamScope: MessageStreamScope =
    target.kind === "conversation"
      ? {
          kind: "conversation",
          conversationId: target.conversationId,
          onRefreshConversations,
          onConversationReadState,
        }
      : {
          kind: "new_dm",
          recipient: target.recipient,
          onRefreshConversations,
          onDirectMessageSent,
        };

  const stream = useMessageStream({
    scope: streamScope,
    session,
    mentionCandidates,
    mentionListboxId: "message-mention-listbox",
    onSignedOut,
    onAccessLost,
  });

  useEffect(() => {
    setSelectedRootId(initialThreadRootId ?? null);
  }, [conversationId, initialThreadRootId]);

  const groupedEntries = useMemo(() => groupTimelineEntries(stream.entries), [stream.entries]);

  const lastEntryKey = useMemo(() => {
    const last = stream.entries[stream.entries.length - 1];
    if (last === undefined) {
      return null;
    }
    return last.kind === "sent" ? last.message.id : `local:${last.clientMessageId}`;
  }, [stream.entries]);

  // Auto-scroll to bottom on initial load of a Conversation and when new
  // messages arrive while near the bottom; never yank scroll when reading history.
  useEffect(() => {
    const container = scrollRef.current;
    if (container === null || stream.loading) {
      return;
    }
    const conversationChanged = prevConversationIdRef.current !== conversationId;
    const newestChanged = prevLastKeyRef.current !== lastEntryKey;
    prevConversationIdRef.current = conversationId;
    prevLastKeyRef.current = lastEntryKey;

    if (conversationChanged || (newestChanged && pinnedToBottomRef.current)) {
      container.scrollTop = container.scrollHeight;
      pinnedToBottomRef.current = true;
    }
  }, [conversationId, lastEntryKey, stream.loading]);

  const handleScroll = useCallback((): void => {
    const container = scrollRef.current;
    if (container === null) {
      return;
    }
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    pinnedToBottomRef.current = distanceFromBottom < 80;
  }, []);

  const handleOpenThread = useCallback(
    (rootMessageId: string): void => {
      setSelectedRootId(rootMessageId);
      onThreadRouteChange?.(rootMessageId);
    },
    [onThreadRouteChange],
  );

  const handleCloseThread = useCallback((): void => {
    setSelectedRootId(null);
    onThreadRouteChange?.(null);
  }, [onThreadRouteChange]);

  const threadOpen = conversationId !== null && selectedRootId !== null;
  const hasRightPane = threadOpen || rightPane !== null;

  return (
    <div
      className={`conversation-workspace${hasRightPane ? " conversation-workspace--thread-open" : ""}`}
    >
      <section className="channel-timeline" aria-label={regionLabel}>
        <div className="timeline-scroll" ref={scrollRef} onScroll={handleScroll}>
          {stream.loadError !== null ? (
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
              Loading messages…
            </p>
          ) : (
            <>
              <MessageStreamOlderPagination older={stream.older} noun="messages" />

              {groupedEntries.length === 0 ? (
                <div className="conversation-empty">
                  <p className="empty-title">{emptyTitle}</p>
                  <p className="muted">{emptyDescription}</p>
                </div>
              ) : (
                <ol className="message-list" aria-label="Messages">
                  {groupedEntries.map(({ entry, showDateDivider, dateLabel, compact }) => {
                    const key =
                      entry.kind === "sent" ? entry.message.id : `local:${entry.clientMessageId}`;
                    return (
                      <Fragment key={key}>
                        {showDateDivider ? (
                          <li
                            className="date-divider"
                            role="separator"
                            aria-label={dateLabel}
                            data-testid="date-divider"
                          >
                            <span className="date-divider-pill">{dateLabel}</span>
                          </li>
                        ) : null}
                        <MessageItem
                          entry={entry}
                          currentUserId={userId}
                          currentUser={session.user}
                          compact={compact}
                          canModeratePublicChannel={canModeratePublicChannel}
                          onOpenThread={conversationId !== null ? handleOpenThread : undefined}
                          onRetry={stream.retry}
                          retryDisabled={stream.sending}
                          viewerThreadState={
                            entry.kind === "sent"
                              ? stream.viewerThreadStateFor(entry.message)
                              : null
                          }
                          onEditMessage={stream.editMessage}
                          onDeleteMessage={stream.deleteMessage}
                          onAddReaction={stream.addReaction}
                          onRemoveReaction={stream.removeReaction}
                        />
                      </Fragment>
                    );
                  })}
                </ol>
              )}
            </>
          )}
        </div>

        <MessageStreamComposer
          controller={stream.composer}
          className="message-composer"
          inputId="message-composer-input"
          attachmentsInputId="message-composer-attachments"
          errorId="message-body-error"
          hintId="message-composer-hint"
          ariaLabel="Message text"
          placeholder={placeholder}
          submitLabel="Send"
        />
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
          onRootUpdated={stream.handleRootUpdated}
          onRootMessageChanged={stream.handleRootMessageChanged}
          mentionCandidates={mentionCandidates}
          onThreadReadState={stream.handleThreadReadState}
        />
      ) : rightPane !== null ? (
        rightPane
      ) : null}
    </div>
  );
}
