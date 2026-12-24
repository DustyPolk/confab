import { useLayoutEffect, useRef } from "react";

import type { ConversationSummary } from "../shared/api";
import { directMessageName, directMessagePeople } from "../shared/dm";
import {
  formatUnreadBadgeCount,
  formatUnreadMentionCount,
  formatUnreadMessageCount,
} from "../shared/read-state";
import { CustomStatusMark } from "./custom-status";
import { dateText } from "./date-text";
import { DirectMessageAvatar } from "./DirectMessageAvatar";
import { DraftMark } from "./DraftMark";
import { BellOffIcon, HashIcon, LockIcon } from "./Icons";
import { HOME_PATH, channelPath, dmConversationPath } from "./router";
import { useUserIdentity } from "./user-identity";

const fullText = dateText();

function lastActivityTitle(name: string, iso: string | null): string {
  if (iso === null) {
    return name;
  }
  const date = new Date(iso);
  return `${name} · Last activity: ${Number.isNaN(date.getTime()) ? iso : fullText(date)}`;
}

/** The Conversation whose row had the focus when it left its section, until the end of that update. */
let movedWithFocus: string | null = null;

/** Keeps the focus on a row that moves to another section, where it is a new element. */
function useFocusThatMoves(conversationId: string): React.RefObject<HTMLAnchorElement | null> {
  const ref = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    const link = ref.current;
    if (movedWithFocus === conversationId) {
      link?.focus({ preventScroll: true });
    }
    return () => {
      if (link !== null && link === document.activeElement) {
        movedWithFocus = conversationId;
        queueMicrotask(() => {
          movedWithFocus = null;
        });
      }
    };
  }, [conversationId]);
  return ref;
}

/** The row of one Channel or DM in the sidebar. Its menu finds it by `data-conversation-id`. */
export function SidebarConversation({
  conversation,
  current,
  onOpen,
}: {
  conversation: ConversationSummary;
  current: boolean;
  onOpen: (event: React.MouseEvent<HTMLAnchorElement>, path: string, conversationId: string) => void;
}): React.JSX.Element | null {
  const { resolveUser } = useUserIdentity();
  const { id, channel, dm, lastActivityAt, unreadCount, unreadMentionCount } = conversation;
  const linkRef = useFocusThatMoves(id);
  const isMuted = conversation.notificationPreference === "muted";
  const showRegularUnread = !isMuted && unreadCount > 0;

  let kind: string;
  let link: React.JSX.Element;
  const linkProps = (href: string) => ({
    ref: linkRef,
    href,
    "aria-current": current ? ("page" as const) : undefined,
    onClick: (event: React.MouseEvent<HTMLAnchorElement>) => onOpen(event, href, id),
  });
  const mutedMark = isMuted ? (
    <span className="sidebar-muted-icon" aria-label="Muted" title="Muted">
      <BellOffIcon size={12} />
    </span>
  ) : null;
  if (channel !== null) {
    kind = "channel-item";
    link = (
      <a
        className="channel-link"
        title={lastActivityTitle(`#${channel.slug}`, lastActivityAt)}
        aria-label={`#${channel.slug}`}
        {...linkProps(channel.isGeneral ? HOME_PATH : channelPath(channel.slug))}
      >
        <span className="channel-link-icon">
          {channel.visibility === "private" ? <LockIcon size={14} /> : <HashIcon size={15} />}
        </span>
        <span className="channel-link-label">{channel.slug}</span>
        {mutedMark}
      </a>
    );
  } else if (dm !== null) {
    const people = directMessagePeople(dm).map(resolveUser);
    const everyone = people
      .map(({ displayName, handle }) => `${displayName} (@${handle})`)
      .join(", ");
    kind = "dm-item";
    link = (
      <a
        className="channel-link dm-link"
        title={lastActivityTitle(everyone, lastActivityAt)}
        {...linkProps(dmConversationPath(id))}
      >
        <DirectMessageAvatar people={people} size="xs" showPresence />
        <span className="channel-link-label">{directMessageName(people)}</span>
        {people.length === 1 ? <CustomStatusMark userId={people[0]!.id} /> : null}
        {mutedMark}
      </a>
    );
  } else {
    return null;
  }

  return (
    <li
      className={`${kind}${showRegularUnread ? ` ${kind}--unread` : ""}${isMuted ? " is-muted" : ""}${current ? " channel-item--active" : ""}`}
      data-conversation-id={id}
      data-conversation-kind={conversation.kind}
      data-notification-preference={conversation.notificationPreference}
    >
      {link}
      {current ? null : <DraftMark conversationId={id} />}
      {showRegularUnread || unreadMentionCount > 0 ? (
        <span className="sidebar-badges">
          {unreadMentionCount > 0 ? (
            <span
              className={`mention-badge${isMuted ? " mention-badge--muted" : ""}`}
              data-testid="conversation-mention-badge"
              data-unread-mention-count={unreadMentionCount}
              aria-label={formatUnreadMentionCount(unreadMentionCount)}
              title={formatUnreadMentionCount(unreadMentionCount)}
            >
              @ {formatUnreadBadgeCount(unreadMentionCount)}
            </span>
          ) : null}
          {showRegularUnread ? (
            <span
              className="unread-badge"
              data-testid="conversation-unread-badge"
              data-unread-count={unreadCount}
              aria-label={formatUnreadMessageCount(unreadCount)}
            >
              {formatUnreadBadgeCount(unreadCount)}
            </span>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}
