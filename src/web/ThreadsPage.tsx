import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  ConversationSummary,
  Message,
  ThreadListItem,
} from "../shared/api";
import { formatUnreadReplyCount } from "../shared/read-state";
import { ApiRequestError, fetchThreadsPage } from "./api";
import { hasProfile } from "./author-profile";
import { AuthorBadge } from "./AuthorBadge";
import { useAppMenuActions } from "./context-menu/app-actions";
import { resolveMessageRegionMenu } from "./context-menu/message-region";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { PaperclipIcon } from "./Icons";
import { useConversationGained, useLaterList } from "./later-list";
import { MarkdownBody } from "./MarkdownBody";
import { messageDestination, type MessageDestination } from "./message-destination";
import { formatMessageTimestamp } from "./MessageItem";
import { handleSpaLinkClick } from "./router";
import { mergeThreads, threadListRules, type ThreadPage } from "./thread-list-state";
import { useLiveResource } from "./use-live-resource";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";

export interface ThreadsPageProps {
  session: AuthSessionResponse;
  conversations: readonly ConversationSummary[] | null;
  joinedChannels: readonly ChannelSummary[];
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

/**
 * The Threads view: the Threads that the Member takes part in, the one with the
 * newest Reply first, or only the ones with unread Replies.
 */
export function ThreadsPage(props: ThreadsPageProps): React.JSX.Element {
  const [unreadOnly, setUnreadOnly] = useState(false);
  return (
    <div className="mentions-view" data-testid="threads-view">
      <header className="conversation-header conversation-header--stacked mentions-header">
        <h2>Threads</h2>
        <p className="conversation-subtitle">
          Threads you started, replied in, or were mentioned in.
        </p>
        <div className="thread-filter" role="group" aria-label="Show">
          {[false, true].map((unread) => (
            <button
              key={String(unread)}
              className="thread-filter-option"
              type="button"
              aria-pressed={unreadOnly === unread}
              onClick={() => setUnreadOnly(unread)}
            >
              {unread ? "Unread" : "All"}
            </button>
          ))}
        </div>
      </header>
      <ThreadList key={String(unreadOnly)} unreadOnly={unreadOnly} {...props} />
    </div>
  );
}

function ThreadList({
  session,
  conversations,
  joinedChannels,
  onNavigate,
  onSignedOut,
  unreadOnly,
}: ThreadsPageProps & { unreadOnly: boolean }): React.JSX.Element {
  const viewerId = session.user.id;
  const identity = useUserIdentity();
  const appActions = useAppMenuActions();
  const later = useLaterList();

  // Loading again brings back as much as was on screen, so the list doesn't jump.
  const shownCount = useRef(0);
  const load = useCallback(
    async (signal: AbortSignal): Promise<ThreadPage> => {
      let page: ThreadPage = { threads: [], nextCursor: null };
      do {
        const next = await fetchThreadsPage({ unreadOnly, before: page.nextCursor }, signal);
        page = {
          threads: mergeThreads(page.threads, next.threads),
          nextCursor: next.nextCursor,
        };
      } while (page.nextCursor !== null && page.threads.length < shownCount.current);
      return page;
    },
    [unreadOnly],
  );
  const rules = useMemo(() => threadListRules(viewerId, unreadOnly), [viewerId, unreadOnly]);
  const { value, error, retry, refresh, change } = useLiveResource(
    load,
    rules.applyEvent,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true, needsRefresh: rules.needsRefresh },
  );
  useConversationGained(conversations, refresh);
  useEffect(() => {
    shownCount.current = value?.threads.length ?? 0;
  }, [value]);

  const [older, setOlder] = useState<"idle" | "loading" | "failed">("idle");
  async function loadOlder(before: string): Promise<void> {
    setOlder("loading");
    try {
      const next = await fetchThreadsPage({ unreadOnly, before });
      // The list may have been loaded again meanwhile, and then it has its own next page.
      change((page) =>
        page.nextCursor === before
          ? { threads: mergeThreads(page.threads, next.threads), nextCursor: next.nextCursor }
          : page,
      );
      setOlder("idle");
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      setOlder("failed");
    }
  }

  /** Where one Message of a Thread is. The root is in the Conversation itself. */
  function placeOf(
    { conversation, root }: ThreadListItem,
    message: Pick<Message, "id" | "sequence">,
  ): MessageDestination {
    return messageDestination(
      {
        conversation,
        thread:
          message.id === root.id
            ? null
            : { rootMessageId: root.id, rootSequence: root.sequence },
        message,
      },
      identity,
      joinedChannels,
    );
  }

  const findItem = (messageId: string): ThreadListItem | undefined =>
    value?.threads.find(
      ({ root, newestReply }) => root.id === messageId || newestReply.id === messageId,
    );
  const messageIn = ({ root, newestReply }: ThreadListItem, messageId: string): Message =>
    root.id === messageId ? root : newestReply;

  const menuTargets = useContextMenuTargets((target) =>
    resolveMessageRegionMenu(target, {
      viewerId,
      canModeratePublicChannel: false,
      wired: {
        openThread: false,
        edit: false,
        delete: false,
        react: false,
        pin: false,
        createTask: false,
        markUnread: false,
      },
      findMessage: (messageId) => {
        const item = findItem(messageId);
        return item === undefined ? null : messageIn(item, messageId);
      },
      isPinned: () => false,
      linkPath: (message) => {
        const item = findItem(message.id);
        return item === undefined ? null : placeOf(item, message).openHref;
      },
      navigate: onNavigate,
      openDirectMessage: appActions?.openDirectMessage,
      later,
    }),
  );

  const follow = (event: React.MouseEvent<HTMLAnchorElement>, path: string): void =>
    handleSpaLinkClick(event, path, onNavigate);

  function renderMessage(message: Message, kind: "root" | "reply"): React.JSX.Element {
    const author = identity.resolveUser(message.author);
    return (
      <div className={`thread-message thread-message--${kind}`} data-message-id={message.id}>
        <div className="mention-head" data-context-user-id={hasProfile(author.id) ? author.id : undefined}>
          <UserAvatar avatar={author.avatar} className="mention-avatar" />
          <div className="mention-head-copy">
            <div className="mention-head-line">
              <span className="mention-author">{author.displayName}</span>
              {hasProfile(author.id) ? (
                <span className="mention-handle">@{author.handle}</span>
              ) : null}
              <AuthorBadge authorId={author.id} messageId={message.id} />
              <time className="mention-time" dateTime={message.createdAt}>
                {formatMessageTimestamp(message.createdAt)}
              </time>
            </div>
          </div>
        </div>
        {message.deletedAt !== null ? (
          <p className="message-body message-body--tombstone mention-body">
            This message was deleted.
          </p>
        ) : message.body.length > 0 ? (
          <div className="message-body message-body--markdown mention-body">
            <MarkdownBody
              body={message.body}
              mentions={message.mentions}
              channelMention={message.channelMention}
              currentUserId={viewerId}
            />
          </div>
        ) : null}
        {message.attachments.length > 0 ? (
          <ul className="search-result-attachments mention-body" aria-label="Attachments">
            {message.attachments.map((attachment) => (
              <li className="search-result-attachment-chip" key={attachment.id}>
                <PaperclipIcon size={13} />
                <span>{attachment.filename}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }

  function renderThread(item: ThreadListItem): React.JSX.Element {
    const { root, newestReply, firstUnreadReplyId } = item;
    const destination = placeOf(item, {
      id: firstUnreadReplyId ?? newestReply.id,
      sequence: newestReply.sequence,
    });
    const replies = root.thread?.replyCount ?? 0;
    return (
      <li
        className="mention-item"
        key={root.id}
        data-testid="thread-list-item"
        data-thread-root-id={root.id}
      >
        <p className="thread-place">
          <a
            className="mention-conversation-link"
            href={destination.conversationHref}
            onClick={(event) => follow(event, destination.conversationHref)}
          >
            {destination.conversationLabel}
          </a>
          <span>{replies === 1 ? "1 reply" : `${replies} replies`}</span>
          {root.unreadReplyCount > 0 ? (
            <span className="thread-unread" data-testid="thread-list-unread">
              {formatUnreadReplyCount(root.unreadReplyCount)}
            </span>
          ) : null}
        </p>
        {renderMessage(root, "root")}
        {renderMessage(newestReply, "reply")}
        <div className="mention-actions">
          <a
            className="button button--ghost"
            data-testid="thread-list-open"
            href={destination.openHref}
            onClick={(event) => follow(event, destination.openHref)}
          >
            {destination.openLabel}
          </a>
        </div>
      </li>
    );
  }

  return (
    <div className="page-scroll">
      <div className="page-scroll-inner">
        {error !== null ? (
          <div className="channel-list-state">
            <div className="alert alert--error" role="alert">
              {error}
            </div>
            <button className="button button--ghost" type="button" onClick={retry}>
              Try again
            </button>
          </div>
        ) : value === null ? (
          <p className="muted" role="status">
            Loading threads…
          </p>
        ) : null}
        {value === null ? null : value.threads.length === 0 && value.nextCursor === null ? (
          <div className="conversation-empty mentions-empty" data-testid="threads-empty">
            <p className="empty-title">{unreadOnly ? "No unread threads" : "No threads yet"}</p>
            <p className="muted">
              {unreadOnly
                ? "Threads with replies you haven’t read show up here."
                : "When someone replies to your Message, or you reply in a Thread or are mentioned in one, it shows up here."}
            </p>
          </div>
        ) : (
          <ol className="mention-list" aria-label="Threads" {...menuTargets}>
            {value.threads.map(renderThread)}
          </ol>
        )}
        {value !== null && value.nextCursor !== null ? (
          <div className="timeline-older mentions-older">
            {older === "failed" ? (
              <div className="alert alert--error" role="alert">
                Could not load older threads.
              </div>
            ) : null}
            <button
              className="button button--ghost"
              type="button"
              disabled={older === "loading"}
              onClick={() => {
                if (value.nextCursor !== null) {
                  void loadOlder(value.nextCursor);
                }
              }}
            >
              {older === "loading" ? "Loading…" : older === "failed" ? "Try again" : "Load older threads"}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
