import { useAppMenuActions } from "./context-menu/app-actions";
import { resolveMessageRegionMenu } from "./context-menu/message-region";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { useLaterList } from "./later-list";
import { useCallback, useEffect, useRef, useState } from "react";

import type { AuthSessionResponse, ChannelSummary, MentionItem } from "../shared/api";
import { directMessageName, directMessagePeople } from "../shared/dm";
import { isMentionedIn } from "../shared/mentions";
import { ApiRequestError, fetchMentions } from "./api";
import { MarkdownBody } from "./MarkdownBody";
import { rootAuthorLabel } from "./message-destination";
import { formatMessageTimestamp } from "./MessageItem";
import { UserAvatar } from "./UserAvatar";
import { applyReadStateToMentionItems } from "./mention-list-state";
import { useRealtime } from "./realtime";
import { useUserIdentity } from "./user-identity";
import { AuthorBadge } from "./AuthorBadge";
import type { UserIdentityProjection } from "./user-identity-store";
import {
  HOME_PATH,
  buildConversationMessagePath,
  channelPath,
  dmConversationPath,
  handleSpaLinkClick,
} from "./router";

export interface MentionsPageProps {
  session: AuthSessionResponse;
  joinedChannels: readonly ChannelSummary[];
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

interface MentionDestination {
  /** Link to the Conversation itself. */
  conversationHref: string;
  /** Link that opens the Conversation and, for Reply Mentions, the Thread. */
  openHref: string;
  /** Short Conversation label, for example `#general` or `Direct message with Ada`. */
  conversationLabel: string;
  /** Accessible label for the primary open link. */
  openLabel: string;
}

function destinationFor(
  item: MentionItem,
  identity: UserIdentityProjection,
  joinedChannels: readonly ChannelSummary[],
): MentionDestination {
  const { conversation } = item;
  // The Channel may have been renamed since this list was loaded.
  const channel =
    joinedChannels.find(({ id }) => id === conversation.channel?.id) ?? conversation.channel;
  const conversationHref =
    channel === null
      ? dmConversationPath(conversation.id)
      : channel.isGeneral
        ? HOME_PATH
        : channelPath(channel.slug);
  const dmName =
    conversation.dm !== null
      ? directMessageName(directMessagePeople(conversation.dm).map(identity.resolveUser))
      : "Unknown";
  const conversationLabel =
    channel !== null ? `#${channel.slug}` : `Direct message with ${dmName}`;
  const contextLabel =
    channel !== null
      ? conversationLabel
      : conversationLabel.replace(/^Direct message with /, "direct message with ");
  if (item.thread !== null) {
    return {
      conversationHref,
      openHref: buildConversationMessagePath(conversationHref, {
        threadRootId: item.thread.rootMessageId,
        replyId: item.message.id,
      }),
      conversationLabel,
      openLabel: `Open thread in ${contextLabel}`,
    };
  }
  return {
    conversationHref,
    openHref: buildConversationMessagePath(conversationHref, {
      sequence: item.message.sequence,
    }),
    conversationLabel,
    openLabel: `Open in ${contextLabel}`,
  };
}

function mentionThreadSummary(
  item: MentionItem,
  identity: UserIdentityProjection,
  joinedChannels: readonly ChannelSummary[],
): { href: string; label: string } | null {
  if (item.thread === null) {
    return null;
  }
  const destination = destinationFor(item, identity, joinedChannels);
  if (item.thread.rootDeleted) {
    return {
      href: destination.openHref,
      label: "Replying in Thread · root message deleted",
    };
  }
  const excerpt =
    item.thread.rootExcerpt.length > 0 ? `: ${item.thread.rootExcerpt}` : "";
  return {
    href: destination.openHref,
    label: `Replying in Thread · ${rootAuthorLabel(item.thread, identity)}${excerpt}`,
  };
}

/**
 * Mentions view: the acting Member's direct Mentions newest-first, cursor-paged
 * with Conversation and (for Replies) Thread context, rendered through the same
 * safe Markdown/mention renderer as the timelines.
 *
 * Each item links to its Conversation; Reply Mentions also deep-link to the
 * Thread (`?thread=<rootMessageId>`) so opening them advances both the
 * Conversation and Thread read positions through the normal read markers.
 *
 * Live behavior: new/edited/deleted Messages that add, remove, or change the
 * acting Member's Mentions (or a loaded Reply Mention's root Thread context)
 * trigger a debounced newest-page reload on this tab; `read-state.updated`
 * events (including combined Thread + Conversation updates) flip loaded items
 * from unread to read in place; reconnect and access-loss events re-fetch. The
 * server remains authoritative for ordering, access filtering, and derived
 * read/unread state.
 */
export function MentionsPage({
  session,
  joinedChannels,
  onNavigate,
  onSignedOut,
}: MentionsPageProps): React.JSX.Element {
  const userId = session.user.id;
  const { subscribe, reconnectCount } = useRealtime();
  const userIdentity = useUserIdentity();
  const appActions = useAppMenuActions();
  const later = useLaterList();
  const [items, setItems] = useState<MentionItem[] | null>(null);
  const mentionMenuTargets = useContextMenuTargets((target) =>
    resolveMessageRegionMenu(target, {
      viewerId: userId,
      canModeratePublicChannel: false,
      wired: { openThread: false, edit: false, delete: false, react: false, pin: false, createTask: false, markUnread: false },
      findMessage: (messageId) =>
        items?.find((item) => item.messageId === messageId)?.message ?? null,
      isPinned: () => false,
      linkPath: (message) => {
        const item = items?.find((candidate) => candidate.messageId === message.id);
        return item === undefined
          ? null
          : destinationFor(item, userIdentity, joinedChannels).openHref;
      },
      navigate: onNavigate,
      openDirectMessage: appActions?.openDirectMessage,
      later,
    }),
  );
  const itemsRef = useRef<MentionItem[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const requestSeq = useRef(0);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seenReconnectCount = useRef(reconnectCount);
  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;

  const commitItems = useCallback((next: MentionItem[] | null): void => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const commitNextCursor = useCallback((next: string | null): void => {
    nextCursorRef.current = next;
    setNextCursor(next);
  }, []);

  const loadNewest = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      const seq = ++requestSeq.current;
      try {
        const result = await fetchMentions(signal === undefined ? {} : { signal });
        if (signal?.aborted === true || seq !== requestSeq.current) {
          return;
        }
        commitItems(result.mentions);
        commitNextCursor(result.nextCursor);
        setLoadError(null);
        setOlderError(null);
      } catch (error) {
        if (signal?.aborted === true || seq !== requestSeq.current) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOutRef.current();
            return;
          }
          setLoadError(error.message);
          return;
        }
        setLoadError("Could not load mentions. Please try again.");
      }
    },
    [commitItems, commitNextCursor],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadNewest(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadNewest]);

  useEffect(() => {
    return () => {
      if (reloadTimer.current !== null) {
        clearTimeout(reloadTimer.current);
        reloadTimer.current = null;
      }
    };
  }, []);

  const scheduleReload = useCallback((): void => {
    if (reloadTimer.current !== null) {
      return;
    }
    reloadTimer.current = setTimeout(() => {
      reloadTimer.current = null;
      void loadNewest();
    }, 20);
  }, [loadNewest]);

  // Reconnect re-fetches Mentions; missed live events are recovered from the
  // authoritative first page.
  useEffect(() => {
    if (reconnectCount === seenReconnectCount.current) {
      return;
    }
    seenReconnectCount.current = reconnectCount;
    void loadNewest();
  }, [reconnectCount, loadNewest]);

  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "message.created") {
        if (isMentionedIn(event.payload.message, userId)) {
          scheduleReload();
        }
        return;
      }
      if (event.type === "message.updated" || event.type === "message.deleted") {
        const message = event.payload.message;
        const current = itemsRef.current;
        if (current === null) {
          return;
        }
        const relevant =
          isMentionedIn(message, userId) ||
          current.some(
            (item) =>
              item.messageId === message.id ||
              item.thread?.rootMessageId === message.id,
          );
        if (relevant) {
          scheduleReload();
        }
        return;
      }
      if (event.type === "reaction.updated" || event.type === "link-preview.updated" || event.type === "poll.updated") {
        const current = itemsRef.current;
        if (
          current !== null &&
          current.some((item) => item.messageId === event.payload.messageId)
        ) {
          scheduleReload();
        }
        return;
      }
      if (event.type === "conversation.updated") {
        if (
          event.payload.removed &&
          itemsRef.current?.some(
            (item) => item.conversation.id === event.payload.conversationId,
          ) === true
        ) {
          scheduleReload();
        }
        return;
      }
      if (event.type === "read-state.updated") {
        const current = itemsRef.current;
        if (current === null) {
          return;
        }
        const next = applyReadStateToMentionItems(current, {
          conversationReadState: event.payload.conversationReadState,
          threadReadState: event.payload.threadReadState,
        });
        if (next !== current) {
          commitItems([...next]);
        }
      }
    });
  }, [subscribe, userId, commitItems, scheduleReload]);

  async function handleLoadOlder(): Promise<void> {
    const cursor = nextCursorRef.current;
    if (loadingOlder || cursor === null) {
      return;
    }
    const seq = requestSeq.current;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const result = await fetchMentions({ before: cursor });
      if (seq !== requestSeq.current) {
        return;
      }
      const existing = itemsRef.current ?? [];
      const seenIds = new Set(existing.map((item) => item.messageId));
      const appended = result.mentions.filter((item) => !seenIds.has(item.messageId));
      commitItems([...existing, ...appended]);
      commitNextCursor(result.nextCursor);
    } catch (error) {
      if (seq !== requestSeq.current) {
        return;
      }
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOutRef.current();
          return;
        }
        setOlderError(error.message);
        return;
      }
      setOlderError("Could not load older mentions. Please try again.");
    } finally {
      setLoadingOlder(false);
    }
  }

  function handleLinkClick(event: React.MouseEvent<HTMLAnchorElement>, path: string): void {
    handleSpaLinkClick(event, path, onNavigate);
  }

  return (
    <div className="mentions-view">
      <header className="conversation-header conversation-header--stacked mentions-header">
        <h2>Mentions</h2>
        <p className="conversation-subtitle">
          @mentions across your Channels and direct messages, newest first.
        </p>
      </header>

      <div className="page-scroll">
        <div className="page-scroll-inner">

      {loadError !== null && items === null ? (
        <div className="channel-list-state">
          <div className="alert alert--error" role="alert">
            {loadError}
          </div>
          <button
            className="button button--ghost"
            type="button"
            onClick={() => {
              setLoadError(null);
              void loadNewest();
            }}
          >
            Try again
          </button>
        </div>
      ) : items === null ? (
        <p className="muted" role="status">
          Loading mentions…
        </p>
      ) : (
        <>
          {loadError !== null ? (
            <div className="channel-list-state">
              <div className="alert alert--error" role="alert">
                {loadError}
              </div>
              <button
                className="button button--ghost"
                type="button"
                onClick={() => {
                  setLoadError(null);
                  void loadNewest();
                }}
              >
                Try again
              </button>
            </div>
          ) : null}

          {items.length === 0 ? (
            <div className="conversation-empty mentions-empty">
              <p className="empty-title">No mentions yet</p>
              <p className="muted">
                When someone mentions you with @handle, or a whole Channel with @channel or @here, it
                will appear here.
              </p>
            </div>
          ) : (
            <ol className="mention-list" aria-label="Mentions" {...mentionMenuTargets}>
              {items.map((item) => {
                const author = userIdentity.resolveUser(item.message.author);
                const destination = destinationFor(item, userIdentity, joinedChannels);
                const threadSummary = mentionThreadSummary(item, userIdentity, joinedChannels);
                return (
                  <li
                    className={`mention-item${item.unread ? " mention-item--unread" : ""}`}
                    key={item.messageId}
                    data-testid="mention-item"
                    data-message-id={item.messageId}
                    data-conversation-id={item.conversation.id}
                    data-unread={item.unread ? "true" : "false"}
                  >
                    <div className="mention-head" data-context-user-id={author.id}>
                      <UserAvatar avatar={author.avatar} className="mention-avatar" />
                      <div className="mention-head-copy">
                        <div className="mention-head-line">
                          <span className="mention-author">{author.displayName}</span>
                          <span className="mention-handle">@{author.handle}</span>
                          <AuthorBadge authorId={author.id} messageId={item.messageId} />
                          <span className="mention-in">in</span>
                          <a
                            className="mention-conversation-link"
                            data-testid="mention-conversation-link"
                            href={destination.conversationHref}
                            onClick={(event) =>
                              handleLinkClick(event, destination.conversationHref)
                            }
                          >
                            {destination.conversationLabel}
                          </a>
                          <time className="mention-time" dateTime={item.message.createdAt}>
                            {formatMessageTimestamp(item.message.createdAt)}
                          </time>
                          <span
                            className={`mention-read-state mention-read-state--${
                              item.unread ? "unread" : "read"
                            }`}
                            data-testid="mention-read-state"
                          >
                            {item.unread ? "Unread" : "Read"}
                          </span>
                        </div>
                        {item.mentionedAt !== item.message.createdAt ? (
                          <span className="mention-added" data-testid="mention-added">
                            Mentioned{" "}
                            <time dateTime={item.mentionedAt}>
                              {formatMessageTimestamp(item.mentionedAt)}
                            </time>
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {threadSummary !== null ? (
                      <a
                        className="mention-thread-context"
                        data-testid="mention-thread-context"
                        href={threadSummary.href}
                        onClick={(event) => handleLinkClick(event, threadSummary.href)}
                      >
                        {threadSummary.label}
                      </a>
                    ) : null}

                    <div
                      className="message-body message-body--markdown mention-body"
                      data-testid="mention-body"
                    >
                      <MarkdownBody
                        body={item.message.body}
                        mentions={item.message.mentions}
                        channelMention={item.message.channelMention}
                        currentUserId={userId}
                      />
                    </div>

                    <div className="mention-actions">
                      <a
                        className="button button--ghost mention-open-link"
                        data-testid="mention-open-link"
                        href={destination.openHref}
                        onClick={(event) => handleLinkClick(event, destination.openHref)}
                      >
                        {destination.openLabel}
                      </a>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}

          {nextCursor !== null || loadingOlder || olderError !== null ? (
            <div className="timeline-older mentions-older">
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
                    {loadingOlder ? "Loading older mentions…" : "Try again"}
                  </button>
                </>
              ) : loadingOlder ? (
                <p className="muted" role="status">
                  Loading older mentions…
                </p>
              ) : (
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => {
                    void handleLoadOlder();
                  }}
                >
                  Load older mentions
                </button>
              )}
            </div>
          ) : null}
        </>
      )}
        </div>
      </div>
    </div>
  );
}
