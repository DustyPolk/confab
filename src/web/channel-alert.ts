import type { ChannelMention } from "../shared/api";

/** From this many members on, Confab asks before one Message alerts them all. */
const ASK_FROM_MEMBERS = 6;

/** The other members of the open Channel, or null while they are not known. */
export interface ChannelAudience {
  readonly otherMemberIds: readonly string[] | null;
}

/** Whether to ask before a Channel-wide Mention is sent. Asks when the size is not known. */
export function asksBeforeAlerting({ otherMemberIds }: ChannelAudience): boolean {
  return otherMemberIds === null || otherMemberIds.length + 1 >= ASK_FROM_MEMBERS;
}

/** What a Channel-wide Mention is about to do, as one sentence. */
export function channelAlertSentence(
  mention: ChannelMention,
  { otherMemberIds }: ChannelAudience,
  isOnline: (userId: string) => boolean,
): string {
  if (otherMemberIds === null) {
    return mention === "here"
      ? "This alerts everyone in the channel who is online."
      : "This alerts everyone in the channel.";
  }
  const count =
    mention === "here" ? otherMemberIds.filter(isOnline).length : otherMemberIds.length;
  if (count === 0) {
    return "Nobody else is online, so this alerts nobody.";
  }
  return `This alerts ${count} ${count === 1 ? "person" : "people"}.`;
}
