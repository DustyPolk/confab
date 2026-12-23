import type { MemberDirectoryEntry } from "../shared/api";
import { usePresence } from "./presence";
import { UserAvatar } from "./UserAvatar";

export interface DirectMessageAvatarProps {
  /** Everyone else in the DM. */
  people: readonly MemberDirectoryEntry[];
  size: "xs" | "sm";
  /** Shows whether the other person is online. A group shows nobody's Presence. */
  showPresence?: boolean;
  testId?: string;
}

/** The picture of a DM: the other person, or in a group the first two people, overlapping. */
export function DirectMessageAvatar({
  people,
  size,
  showPresence = false,
  testId,
}: DirectMessageAvatarProps): React.JSX.Element | null {
  const presence = usePresence();
  const [first, second] = people;
  if (first === undefined) {
    return null;
  }
  if (second === undefined) {
    return (
      <UserAvatar
        avatar={first.avatar}
        size={size}
        testId={testId}
        presence={showPresence ? presence.statusOf(first.id) : null}
      />
    );
  }
  return (
    <span className={`group-avatar group-avatar--${size}`} data-testid={testId} aria-hidden="true">
      <UserAvatar avatar={first.avatar} />
      <UserAvatar avatar={second.avatar} />
    </span>
  );
}
