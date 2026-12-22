import type { AuthSessionResponse, ChannelSummary } from "../shared/api";

/**
 * Whether to offer deleting a whole Project, Whiteboard, or Note: to its creator, to an
 * Admin in a public Channel, or to any Channel member once the creator has left. The
 * server decides; this only avoids offering what it refuses.
 */
export function canDeleteContent(
  createdBy: { id: string },
  viewer: {
    session: Pick<AuthSessionResponse, "user" | "membership">;
    channel: Pick<ChannelSummary, "visibility">;
    /** The Channel's members, or null while they are not known. */
    members: readonly { id: string }[] | null;
  },
): boolean {
  const { session, channel, members } = viewer;
  return (
    createdBy.id === session.user.id ||
    (channel.visibility === "public" && session.membership.role === "admin") ||
    (members !== null && !members.some((member) => member.id === createdBy.id))
  );
}
