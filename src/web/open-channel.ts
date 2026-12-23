/** Which Channel the address in the browser shows, also while Channels are renamed. */
import type { ChannelSummary } from "../shared/api";
import { findChannelBySlug } from "../shared/channels";

export interface OpenChannel {
  /** The name in the address. */
  readonly slug: string;
  readonly id: string;
  /** Whether the server's list led here, and not only the one saved on the device. */
  readonly confirmed: boolean;
}

/**
 * The Channel to show for the name in the address, or null when the Member is in none.
 * One that is open stays open for as long as the address does, even when it was renamed
 * and another Channel has the name now. `upToDate` says whether `channels` came from the
 * server since Confab opened: a saved list can't tell who has a name today, so what it led
 * to is looked up again, and it is not used for old names at all.
 */
export function nextOpenChannel(
  open: OpenChannel | null,
  slug: string | null,
  channels: readonly ChannelSummary[],
  upToDate: boolean,
): OpenChannel | null {
  if (slug === null) {
    return null;
  }
  if (
    open !== null &&
    open.slug === slug &&
    (open.confirmed || !upToDate) &&
    channels.some(({ id }) => id === open.id)
  ) {
    return open;
  }
  const found = findChannelBySlug(channels, slug);
  return found === null || (found.slug !== slug && !upToDate) ? null : { slug, id: found.id, confirmed: upToDate };
}
