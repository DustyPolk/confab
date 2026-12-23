/** Finding a Channel by a name in a link, which may be one that it had before. */
import type { ChannelSummary } from "./api";

type NamedChannel = Pick<ChannelSummary, "slug" | "previousSlugs">;

/**
 * The Channel that `slug` leads to: the one with that name now, or else the last one that
 * had it. `channels` are those the Member may open, so a name leads nobody else anywhere.
 */
export function findChannelBySlug<Channel extends NamedChannel>(
  channels: readonly Channel[],
  slug: string,
): Channel | null {
  let last: { channel: Channel; until: string } | null = null;
  for (const channel of channels) {
    if (channel.slug === slug) {
      return channel;
    }
    const until = channel.previousSlugs.find((previous) => previous.slug === slug)?.until;
    if (until !== undefined && (last === null || until > last.until)) {
      last = { channel, until };
    }
  }
  return last?.channel ?? null;
}
