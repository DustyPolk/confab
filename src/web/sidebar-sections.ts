import type { ConversationSummary } from "../shared/api";

export interface SidebarSections {
  /** The Member's Favorites, the first that they added on top. */
  favorites: ConversationSummary[];
  /** Channels and DMs that are no Favorite, in the order of the list. */
  channels: ConversationSummary[];
  directMessages: ConversationSummary[];
}

/** Which Conversations each section of the sidebar shows. An archived Channel is in none. */
export function sidebarSections(conversations: readonly ConversationSummary[]): SidebarSections {
  const shown = conversations.filter(({ channel }) => (channel?.archivedAt ?? null) === null);
  const others = shown.filter(({ favoritedAt }) => favoritedAt === null);
  return {
    favorites: shown
      .filter(({ favoritedAt }) => favoritedAt !== null)
      .sort(
        (left, right) =>
          compare(left.favoritedAt!, right.favoritedAt!) || compare(left.id, right.id),
      ),
    channels: others.filter(({ kind }) => kind === "channel"),
    directMessages: others.filter(({ kind }) => kind === "dm"),
  };
}

const compare = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;
