/** Where a Message in a list from many Conversations (Search, Later, Threads) leads, and what that is called. */
import type { ChannelSummary, SearchResultItem } from "../shared/api";
import { directMessageName, directMessagePeople } from "../shared/dm";
import { isImportedMessage } from "../shared/slack-import";
import {
  HOME_PATH,
  buildConversationMessagePath,
  channelPath,
  dmConversationPath,
} from "./router";
import type { UserIdentityProjection } from "./user-identity-store";

export type ListedMessage = Pick<SearchResultItem, "conversation" | "thread" | "message">;

export interface MessageDestination {
  conversationHref: string;
  openHref: string;
  conversationLabel: string;
  openLabel: string;
}

/** The part of a listed Message that says where it is. */
export interface MessagePlace {
  conversation: ListedMessage["conversation"];
  thread: Pick<NonNullable<ListedMessage["thread"]>, "rootMessageId" | "rootSequence"> | null;
  message: Pick<ListedMessage["message"], "id" | "sequence">;
}

export function messageDestination(
  item: MessagePlace,
  identity: UserIdentityProjection,
  joinedChannels: readonly ChannelSummary[],
): MessageDestination {
  const { href: conversationHref, label: conversationLabel } = conversationPlace(
    item.conversation,
    identity,
    joinedChannels,
  );
  if (item.thread !== null) {
    return {
      conversationHref,
      openHref: buildConversationMessagePath(conversationHref, {
        sequence: item.thread.rootSequence,
        threadRootId: item.thread.rootMessageId,
        replyId: item.message.id,
      }),
      conversationLabel,
      openLabel: `Open thread in ${conversationLabel}`,
    };
  }
  return {
    conversationHref,
    openHref: buildConversationMessagePath(conversationHref, {
      sequence: item.message.sequence,
    }),
    conversationLabel,
    openLabel: `Open in ${conversationLabel}`,
  };
}

/** Where a Conversation is, and what it is called. */
export function conversationPlace(
  conversation: ListedMessage["conversation"],
  identity: UserIdentityProjection,
  joinedChannels: readonly ChannelSummary[],
): { href: string; label: string } {
  // The Channel may have been renamed since this list was loaded.
  const channel =
    joinedChannels.find(({ id }) => id === conversation.channel?.id) ?? conversation.channel;
  const href =
    channel === null
      ? dmConversationPath(conversation.id)
      : channel.isGeneral
        ? HOME_PATH
        : channelPath(channel.slug);
  const dmName =
    conversation.dm !== null
      ? directMessageName(directMessagePeople(conversation.dm).map(identity.resolveUser))
      : "Unknown";
  return { href, label: channel !== null ? `#${channel.slug}` : `DM with ${dmName}` };
}

type ThreadContext = NonNullable<ListedMessage["thread"]>;

/** "From Slack" beside the name, as `AuthorBadge` has it: the quoted words are no more certain than the Message. */
export const rootAuthorLabel = (
  { rootAuthor, rootMessageId }: Pick<ThreadContext, "rootAuthor" | "rootMessageId">,
  identity: UserIdentityProjection,
): string =>
  `${identity.resolveDisplayName(rootAuthor)}${isImportedMessage(rootMessageId) ? " (From Slack)" : ""}`;

function threadLabel(thread: ThreadContext, identity: UserIdentityProjection): string {
  if (thread.rootDeleted) {
    return "Replying in Thread · root message deleted";
  }
  const excerpt = thread.rootExcerpt.length > 0 ? `: ${thread.rootExcerpt}` : "";
  return `Replying in Thread · ${rootAuthorLabel(thread, identity)}${excerpt}`;
}

/** The Thread of a Reply that isn't sent yet. */
export function threadPlace(
  { href }: { href: string },
  thread: ThreadContext,
  identity: UserIdentityProjection,
): { href: string; label: string } {
  return {
    href: buildConversationMessagePath(href, {
      sequence: thread.rootSequence,
      threadRootId: thread.rootMessageId,
    }),
    label: threadLabel(thread, identity),
  };
}

export function threadSummary(
  item: ListedMessage,
  identity: UserIdentityProjection,
  joinedChannels: readonly ChannelSummary[],
): { href: string; label: string } | null {
  if (item.thread === null) {
    return null;
  }
  return {
    href: messageDestination(item, identity, joinedChannels).openHref,
    label: threadLabel(item.thread, identity),
  };
}
