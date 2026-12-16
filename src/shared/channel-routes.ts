/**
 * Channel SPA routes shared by the web router and the Worker tests so paths
 * stay in one place. Channels are addressed by their immutable lowercase slug.
 *
 * `/channels` is the public Channel directory and `/channels/:slug` is one
 * Channel. The fixed `#general` Channel is also served at `/` (the home
 * route); `/channels/general` addresses the same Channel.
 */
import { CHANNEL_SLUG_PATTERN } from "./validation";

/** Public Channel directory SPA route. */
export const CHANNEL_DIRECTORY_PATH = "/channels";

const CHANNEL_PATH_PATTERN = /^\/channels\/([^/]+)$/;

/** Builds the SPA path for one Channel from its immutable slug. */
export function channelPath(slug: string): string {
  return `${CHANNEL_DIRECTORY_PATH}/${encodeURIComponent(slug)}`;
}

/**
 * Parses a one-Channel pathname into its slug. Returns null for the directory
 * path, nested paths (Threads are an inline panel, not an SPA route), and
 * malformed slugs.
 */
export function parseChannelPath(pathname: string): string | null {
  const match = CHANNEL_PATH_PATTERN.exec(pathname);
  if (match === null) {
    return null;
  }
  const raw = match[1];
  if (raw === undefined) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return CHANNEL_SLUG_PATTERN.test(decoded) ? decoded : null;
}
