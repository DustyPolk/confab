/** Where a Message in a list from many Conversations (Search, Later, Threads) leads, and what that is called. */
import type { ChannelSummary, SearchResultItem } from "../shared/api";
import { directMessageName, directMessagePeople } from "../shared/dm";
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
    channel !== null ? `#${channel.slug}` : `DM with ${dmName}`;
  const contextLabel = conversationLabel;

  if (item.thread !== null) {
    return {
      conversationHref,
      openHref: buildConversationMessagePath(conversationHref, {
        sequence: item.thread.rootSequence,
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

export function threadSummary(
  item: ListedMessage,
  identity: UserIdentityProjection,
  joinedChannels: readonly ChannelSummary[],
): { href: string; label: string } | null {
  if (item.thread === null) {
    return null;
  }
  const destination = messageDestination(item, identity, joinedChannels);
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
    label: `Replying in Thread · ${identity.resolveDisplayName(item.thread.rootAuthor)}${excerpt}`,
  };
}
