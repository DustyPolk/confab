import {
  Fragment,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type {
  AuthSessionResponse,
  ConversationReadState,
  ConversationSummary,
  MemberDirectoryEntry,
  Message,
} from "../shared/api";
import { ArchivedNotice } from "./ArchivedNotice";
import { useIsArchived } from "./archived";
import { useAppMenuActions } from "./context-menu/app-actions";
import { findSentMessage, resolveMessageRegionMenu } from "./context-menu/message-region";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { useLaterList } from "./later-list";
import { LoadingNote, useConnection } from "./connection";
import type { ConversationSyncTarget, MarkedUnread } from "./conversation-sync";
import { useMentionCandidates } from "./MentionAutocomplete";
import { isBot } from "../shared/bots";
import { groupTimelineEntries } from "./message-grouping";
import { messageJumpPath } from "./message-links";
import { firstNewEntry, markUnread, NewMessagesLine } from "./mark-unread";
import { MessageItem } from "./MessageItem";
import {
  HIGHLIGHT_DURATION_MS,
  MessageStreamComposer,
  MessageStreamNewerPagination,
  MessageStreamOlderPagination,
  useConversationSync,
  useMessageComposer,
} from "./MessageStream";
import { ThreadPanel } from "./ThreadPanel";
import type { ReadingPlace } from "./opened-conversations";
import { mayMarkRead } from "./reading";
import { findPlace, scrollToPlace } from "./reading-place";
import type { LocalEntry } from "./timeline-state";
import { useReadMarker } from "./use-read-marker";

/** Lower than any Message, so that the first frame has enough of them to fill the screen. */
const MIN_ROW_HEIGHT = 24;

/**
 * What this timeline is attached to. An existing Conversation (Channel or DM)
 * loads history and sends through the Conversation Messages API; a new-DM
 * target has no Conversation yet, shows an empty composer, and creates the DM
 * only when its first Message is sent through `POST /api/dm/:recipient/messages`.
 */
export type ConversationTimelineTarget = ConversationSyncTarget;

/**
 * Which active Members are eligible for Handle autocomplete in this
 * Conversation: the Channel's members, or the DM's two participants.
 */
export type ConversationMentionScope =
  | { kind: "channel"; members: readonly MemberDirectoryEntry[] | null }
  | { kind: "dm"; people: readonly MemberDirectoryEntry[] };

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
  onAccessLost: (caught?: unknown) => Promise<void>;
  mentionScope?: ConversationMentionScope;
  onConversationReadState?: (state: ConversationReadState) => void;
  onMarkedUnread?: (marked: MarkedUnread) => () => void;
  initialThreadRootId?: string | null;
  onThreadRouteChange?: (rootMessageId: string | null) => void;
  /** Optional root Message sequence from `?message=` to anchor, scroll to, and highlight. */
  targetMessageSequence?: number | null;
  /** Optional Reply ID from `?reply=` to scroll to and highlight inside the open Thread. */
  targetReplyMessageId?: string | null;
  /** Clears `?message=` from the current URL when jumping back to the live tail. */
  onClearMessageAnchor?: () => void;
  onDirectMessageSent?: (
    conversation: ConversationSummary,
    message: Message,
  ) => void | Promise<void>;
  /** Optional mutually-exclusive right pane (e.g. Channel Members or Pins) shown when no Thread is open. */
  rightPane?: ReactNode;
  /** Set of currently pinned Message IDs in this Conversation. */
  pinnedMessageIds?: ReadonlySet<string>;
  /** Pins a live Message in this Conversation. */
  onPinMessage?: (messageId: string) => Promise<void>;
  /** Unpins a live Message in this Conversation. */
  onUnpinMessage?: (messageId: string) => Promise<void>;
  /** Makes a Task from a Message. Only a Channel has Projects. */
  onCreateTask?: (message: Message) => void;
  /** SPA path of this Conversation (`/`, `/channels/:slug`, `/dm/:id`); enables "Copy link to message". */
  conversationPath?: string;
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
  onMarkedUnread,
  initialThreadRootId = null,
  onThreadRouteChange,
  targetMessageSequence = null,
  targetReplyMessageId = null,
  onClearMessageAnchor,
  onDirectMessageSent,
  mentionScope,
  rightPane = null,
  pinnedMessageIds,
  onPinMessage,
  onUnpinMessage,
  onCreateTask,
  conversationPath,
}: ConversationTimelineProps): React.JSX.Element {
  const conversationId = target.kind === "conversation" ? target.conversationId : null;
  const resetKey =
    target.kind === "conversation"
      ? `conversation:${target.conversationId}`
      : // Choosing other people keeps what is already typed.
        "new_dm";
  const userId = session.user.id;
  const [selectedRootId, setSelectedRootId] = useState<string | null>(
    initialThreadRootId ?? null,
  );
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(targetMessageSequence === null);
  /** How far the Member has scrolled up from the newest Message. */
  const distanceFromBottomRef = useRef(0);
  /** The height of the list when it was last known to be in place. */
  const settledHeightRef = useRef(0);
  const scrollToBottomOnLoadRef = useRef(false);
  const scrolledTargetKeyRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevConversationIdRef = useRef<string | null>(null);
  /** What was on screen just before the Messages changed, when not at the bottom. */
  const placeBeforeUpdateRef = useRef<ReadingPlace | null>(null);
  const prevLastKeyRef = useRef<string | null>(null);
  const prevNewestOnlyRef = useRef(false);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  // Reset while rendering, so that a Conversation never starts with the Thread of the one before.
  const threadRoute = `${conversationId}:${initialThreadRootId}`;
  const [shownThreadRoute, setShownThreadRoute] = useState(threadRoute);
  if (shownThreadRoute !== threadRoute) {
    setShownThreadRoute(threadRoute);
    setSelectedRootId(initialThreadRootId ?? null);
  }

  const mentionCandidates = useMentionCandidates({
    kind:
      target.kind === "new_dm"
        ? "new_dm"
        : mentionScope?.kind === "channel"
          ? "channel"
          : mentionScope?.kind === "dm"
            ? "dm"
            : "none",
    channelMembers: mentionScope?.kind === "channel" ? mentionScope.members : null,
    otherPeople:
      target.kind === "new_dm"
        ? target.recipients
        : mentionScope?.kind === "dm"
          ? mentionScope.people
          : undefined,
    session,
  });

  const syncCallbacks = useMemo(
    () => ({
      onSignedOut,
      onAccessLost,
      onRefreshConversations,
      onConversationReadState,
      onMarkedUnread,
      onDirectMessageSent,
    }),
    [
      onSignedOut,
      onAccessLost,
      onRefreshConversations,
      onConversationReadState,
      onMarkedUnread,
      onDirectMessageSent,
    ],
  );

  const { engine, snapshot, conversation } = useConversationSync({
    target,
    session,
    selectedThreadRootId: conversationId !== null ? selectedRootId : null,
    targetMessageSequence,
    callbacks: syncCallbacks,
  });

  const { timeline, thread } = snapshot;

  useReadMarker({
    resetKey: `${resetKey}:${timeline.reading.visit}`,
    enabled: conversationId !== null && mayMarkRead(timeline.reading),
    newestSequence: timeline.newestReadableSequence,
    knownReadSequence: timeline.reading.readSequence,
    advance: engine.markConversationRead,
  });

  const mentionsChannel = mentionScope?.kind === "channel";
  const channelMembers = mentionScope?.kind === "channel" ? mentionScope.members : null;
  const channelAudience = useMemo(
    () =>
      mentionsChannel
        ? {
            otherMemberIds:
              channelMembers
                ?.map((member) => member.id)
                // `@channel` alerts people, not bots.
                .filter((userId) => userId !== session.user.id && !isBot(userId)) ?? null,
          }
        : null,
    [mentionsChannel, channelMembers, session.user.id],
  );
  const composer = useMessageComposer({
    resetKey,
    draftPlace: conversationId === null ? null : { conversationId, threadRootId: null },
    sending: timeline.sending,
    disabled: !timeline.loaded,
    mentionCandidates,
    mentionListboxId: "message-mention-listbox",
    channelAudience,
    onUnauthorized: onSignedOut,
    onSend: engine.send,
  });

  const handleLoadOlder = useCallback((): void => {
    void engine.loadOlder();
  }, [engine]);

  const handleLoadNewer = useCallback((): void => {
    void engine.loadNewer();
  }, [engine]);

  const handleJumpToLatest = useCallback((): void => {
    scrollToBottomOnLoadRef.current = true;
    scrolledTargetKeyRef.current = null;
    setHighlightedMessageId(null);
    onClearMessageAnchor?.();
    void engine.jumpToLatest();
  }, [engine, onClearMessageAnchor]);

  const handleRetry = useCallback(
    (entry: LocalEntry): void => {
      void engine.retry(entry);
    },
    [engine],
  );

  const groupedEntries = useMemo(
    () => groupTimelineEntries(timeline.entries),
    [timeline.entries],
  );

  // A Conversation opens with only the Messages that fit on screen. The ones above, and
  // the action buttons, follow at once, when that frame no longer waits for them.
  const openKey = timeline.loading ? null : resetKey;
  const newestOnly =
    useDeferredValue(openKey, null) !== openKey &&
    targetMessageSequence === null &&
    !timeline.hasNewer &&
    (conversation?.place ?? null) === null;
  const shownEntries = newestOnly
    ? groupedEntries.slice(-Math.ceil(window.innerHeight / MIN_ROW_HEIGHT))
    : groupedEntries;

  const firstNew = firstNewEntry(timeline.entries, timeline.reading.newAfter, timeline.older.hasMore);

  const lastEntryKey = useMemo(() => {
    const last = timeline.entries[timeline.entries.length - 1];
    if (last === undefined) {
      return null;
    }
    return last.kind === "sent" ? last.message.id : `local:${last.clientMessageId}`;
  }, [timeline.entries]);

  // Scroll to and briefly highlight the targeted root Message when jumping via `?message=<seq>`.
  useEffect(() => {
    if (
      conversationId === null ||
      targetMessageSequence === null ||
      !timeline.loaded ||
      timeline.loading
    ) {
      return;
    }
    const jumpKey = `${conversationId}:${targetMessageSequence}`;
    if (scrolledTargetKeyRef.current === jumpKey) {
      return;
    }
    const match = timeline.entries.find(
      (entry) => entry.kind === "sent" && entry.message.sequence === targetMessageSequence,
    );
    if (match === undefined || match.kind !== "sent") {
      return;
    }
    scrolledTargetKeyRef.current = jumpKey;
    pinnedToBottomRef.current = false;
    const targetId = match.message.id;
    setHighlightedMessageId(targetId);

    const container = scrollRef.current;
    if (container !== null) {
      const targetEl = container.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(targetId)}"]`,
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
      setHighlightedMessageId((current) => (current === targetId ? null : current));
    }, HIGHLIGHT_DURATION_MS);
  }, [conversationId, targetMessageSequence, timeline.entries, timeline.loaded, timeline.loading]);

  // The next visit may ask for the same Message again.
  useEffect(
    () => () => {
      scrolledTargetKeyRef.current = null;
    },
    [conversationId],
  );

  // Measured while the list still shows the Messages from before the update.
  useEffect(
    () =>
      engine.subscribe(() => {
        const container = scrollRef.current;
        placeBeforeUpdateRef.current =
          container === null || pinnedToBottomRef.current ? null : findPlace(container);
      }),
    [engine],
  );

  // Before the first frame: go back to the reading place, or to the bottom on the
  // initial load of a Conversation (when not anchored). Also to the bottom after
  // clicking "Jump to latest", and while near the bottom, when new messages
  // arrive or one of them grows, for example by a Link preview; never yank scroll
  // when viewing history or an anchored window: what the Member reads stays where
  // it is when Messages above it come, go, or change.
  useLayoutEffect(() => {
    const container = scrollRef.current;
    const placeBeforeUpdate = placeBeforeUpdateRef.current;
    placeBeforeUpdateRef.current = null;
    if (container === null || timeline.loading) {
      return;
    }
    const conversationChanged = prevConversationIdRef.current !== conversationId;
    const newestChanged = prevLastKeyRef.current !== lastEntryKey;
    prevConversationIdRef.current = conversationId;
    prevLastKeyRef.current = lastEntryKey;
    const olderFollowed = !conversationChanged && prevNewestOnlyRef.current && !newestOnly;
    prevNewestOnlyRef.current = newestOnly;

    if (scrollToBottomOnLoadRef.current && !timeline.hasNewer) {
      scrollToBottomOnLoadRef.current = false;
      container.scrollTop = container.scrollHeight;
      pinnedToBottomRef.current = true;
      return;
    }

    if (!conversationChanged && placeBeforeUpdate !== null) {
      if (!scrollToPlace(container, placeBeforeUpdate) && !timeline.hasNewer) {
        // Catching up let go of it.
        container.scrollTop = container.scrollHeight;
        pinnedToBottomRef.current = true;
      }
      return;
    }

    if (timeline.hasNewer || targetMessageSequence !== null) {
      return;
    }

    const place = conversation?.place ?? null;
    if (conversationChanged && place !== null) {
      if (scrollToPlace(container, place)) {
        pinnedToBottomRef.current = false;
        return;
      }
      pinnedToBottomRef.current = true;
    }

    if (olderFollowed && !newestChanged) {
      container.scrollTop =
        container.scrollHeight - container.clientHeight - distanceFromBottomRef.current;
      return;
    }

    if (conversationChanged || pinnedToBottomRef.current) {
      container.scrollTop = container.scrollHeight;
      distanceFromBottomRef.current = 0;
      pinnedToBottomRef.current = true;
    }
  }, [
    conversation,
    conversationId,
    lastEntryKey,
    newestOnly,
    targetMessageSequence,
    timeline.entries,
    timeline.hasNewer,
    timeline.loading,
  ]);

  // The line pushes the newest Message down.
  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (container !== null && pinnedToBottomRef.current) {
      container.scrollTop = container.scrollHeight;
    }
  }, [timeline.reading.newAfter]);

  // The timeline gets shorter when a phone's keyboard opens or the composer grows,
  // and changes shape when a foldable phone opens. Stay on the newest Message then.
  useEffect(() => {
    const container = scrollRef.current;
    if (container === null) {
      return;
    }
    const stayAtBottom = (): void => {
      if (pinnedToBottomRef.current) {
        container.scrollTop = container.scrollHeight;
      }
    };
    let observed = false;
    const observer = new ResizeObserver(() => {
      settledHeightRef.current = container.clientHeight;
      if (observed) {
        stayAtBottom();
      }
      observed = true;
    });
    observer.observe(container);
    // An image that finishes loading pushes the newest Message down.
    container.addEventListener("load", stayAtBottom, true);
    return () => {
      observer.disconnect();
      container.removeEventListener("load", stayAtBottom, true);
    };
  }, []);

  const handleScroll = useCallback((): void => {
    const container = scrollRef.current;
    if (container === null) {
      return;
    }
    // A resize reports earlier scrolling first, measured against the new height. An opening keyboard
    // would then look like scrolling away from the newest Message; the observer above handles it.
    if (container.clientHeight !== settledHeightRef.current) {
      return;
    }
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    distanceFromBottomRef.current = distanceFromBottom;
    pinnedToBottomRef.current = distanceFromBottom < 80;
    if (conversation !== null) {
      conversation.place = pinnedToBottomRef.current ? null : findPlace(container);
    }
  }, [conversation]);

  const handleOpenThread = useCallback(
    (rootMessageId: string): void => {
      setSelectedRootId(rootMessageId);
      onThreadRouteChange?.(rootMessageId);
      if (rootMessageId === selectedRootId) {
        // Nothing else changes for the Thread that is open already.
        engine.openThread(rootMessageId);
      }
    },
    [engine, onThreadRouteChange, selectedRootId],
  );

  const handleCloseThread = useCallback((): void => {
    setSelectedRootId(null);
    onThreadRouteChange?.(null);
  }, [onThreadRouteChange]);

  const appActions = useAppMenuActions();
  const later = useLaterList();
  const archived = useIsArchived();
  const { serverReached } = useConnection();
  const messageMenuTargets = useContextMenuTargets((target) =>
    !serverReached ? null : resolveMessageRegionMenu(target, {
      viewerId: userId,
      canModeratePublicChannel,
      wired: {
        openThread: conversationId !== null && !archived,
        edit: !archived,
        delete: true,
        react: !archived,
        pin: !archived && onPinMessage !== undefined && onUnpinMessage !== undefined,
        createTask: !archived && onCreateTask !== undefined,
        markUnread: conversationId !== null,
      },
      findMessage: (messageId) => findSentMessage(timeline.entries, messageId),
      isPinned: (messageId) => pinnedMessageIds?.has(messageId) ?? false,
      linkPath: (message) =>
        conversationPath === undefined ? null : messageJumpPath(conversationPath, message),
      openThread: handleOpenThread,
      openDirectMessage: appActions?.openDirectMessage,
      later,
      createTask: onCreateTask,
      markUnread: (message) => markUnread(engine, message, later),
    }),
  );

  const threadOpen = conversationId !== null && thread !== null;
  const hasRightPane = threadOpen || rightPane !== null;

  return (
    <div
      className={`conversation-workspace${hasRightPane ? " conversation-workspace--thread-open" : ""}`}
    >
      <section className="channel-timeline" aria-label={regionLabel}>
        <div
          className="timeline-scroll"
          ref={scrollRef}
          onScroll={handleScroll}
          {...messageMenuTargets}
        >
          {timeline.loadError !== null ? (
            <div className="channel-list-state">
              <div className="alert alert--error" role="alert">
                {timeline.loadError}
              </div>
              <button className="button button--ghost" type="button" onClick={engine.retryLoad}>
                Try again
              </button>
            </div>
          ) : timeline.loading ? (
            <LoadingNote className="timeline-loading">Loading messages…</LoadingNote>
          ) : (
            <>
              <MessageStreamOlderPagination
                older={timeline.older}
                onLoad={handleLoadOlder}
                noun="messages"
              />

              {groupedEntries.length === 0 ? (
                <div className="conversation-empty">
                  <p className="empty-title">{emptyTitle}</p>
                  <p className="muted">{emptyDescription}</p>
                </div>
              ) : (
                <ol className="message-list" aria-label="Messages">
                  {shownEntries.map(({ entry, showDateDivider, dateLabel, compact }) => {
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
                        {entry === firstNew ? <NewMessagesLine label="New messages" /> : null}
                        <MessageItem
                          entry={entry}
                          currentUserId={userId}
                          compact={compact && entry !== firstNew}
                          highlighted={
                            entry.kind === "sent" &&
                            highlightedMessageId !== null &&
                            entry.message.id === highlightedMessageId
                          }
                          canModeratePublicChannel={canModeratePublicChannel}
                          onOpenThread={conversationId !== null ? handleOpenThread : undefined}
                          actionsFollow={newestOnly}
                          onRetry={handleRetry}
                          retryDisabled={entry.kind === "local" && timeline.sending}
                          onEditMessage={engine.editMessage}
                          onDeleteMessage={engine.deleteMessage}
                          onAddReaction={engine.addReaction}
                          onRemoveReaction={engine.removeReaction}
                          onVoteInPoll={engine.voteInPoll}
                          onClosePoll={engine.closePoll}
                          isPinned={
                            entry.kind === "sent" &&
                            pinnedMessageIds !== undefined &&
                            pinnedMessageIds.has(entry.message.id)
                          }
                          onPinMessage={onPinMessage}
                          onUnpinMessage={onUnpinMessage}
                        />
                      </Fragment>
                    );
                  })}
                </ol>
              )}

              <MessageStreamNewerPagination
                newer={timeline.newer}
                onLoad={handleLoadNewer}
              />
            </>
          )}
        </div>

        {timeline.hasNewer ? (
          <div
            className="jump-to-latest-bar"
            inert={!serverReached}
            data-testid="jump-to-latest-bar"
            role="status"
          >
            <span className="jump-to-latest-copy" data-testid="jump-to-latest-copy">
              {timeline.newMessageCount > 0
                ? `Viewing older messages · ${timeline.newMessageCount} new ${
                    timeline.newMessageCount === 1 ? "message" : "messages"
                  }`
                : "Viewing older messages"}
            </span>
            <button
              type="button"
              className="button button--primary jump-to-latest-btn"
              data-testid="jump-to-latest-button"
              onClick={handleJumpToLatest}
            >
              Jump to latest
            </button>
          </div>
        ) : null}

        {archived ? (
          <div className="composer-dock">
            <ArchivedNotice />
          </div>
        ) : (
          <MessageStreamComposer
            controller={composer}
            className="message-composer"
            inputId="message-composer-input"
            attachmentsInputId="message-composer-attachments"
            errorId="message-body-error"
            hintId="message-composer-hint"
            ariaLabel="Message text"
            placeholder={placeholder}
            submitLabel="Send"
          />
        )}
      </section>

      {threadOpen && conversationId !== null && thread !== null ? (
        <ThreadPanel
          key={`${conversationId}:${thread.rootMessageId}`}
          conversationId={conversationId}
          engine={engine}
          thread={thread}
          session={session}
          canModeratePublicChannel={canModeratePublicChannel}
          onClose={handleCloseThread}
          onSignedOut={onSignedOut}
          mentionCandidates={mentionCandidates}
          targetReplyMessageId={targetReplyMessageId}
          conversationPath={conversationPath}
          pinnedMessageIds={pinnedMessageIds}
          onPinMessage={onPinMessage}
          onUnpinMessage={onUnpinMessage}
          onCreateTask={onCreateTask}
        />
      ) : rightPane !== null ? (
        rightPane
      ) : null}
    </div>
  );
}
