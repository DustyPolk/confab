import { useEffect, useState } from "react";

import type { Avatar } from "../shared/api";
import type { PresenceStatus } from "../shared/realtime";
import { useConnection } from "./connection";

export type UserAvatarSize = "xs" | "sm" | "default" | "md" | "large" | "xl";

export interface UserAvatarProps {
  avatar: Avatar;
  size?: UserAvatarSize;
  className?: string;
  testId?: string;
  /** Accessible label when the Avatar stands alone; omitted for decorative Avatars. */
  alt?: string;
  /** Opt-in live Presence indicator (`online` renders a crisp green dot; omitted/null hides Presence). */
  presence?: PresenceStatus | null;
}

function sizeClassName(size: UserAvatarSize): string {
  switch (size) {
    case "xs":
      return " avatar--xs";
    case "sm":
      return " avatar--sm";
    case "default":
      return "";
    case "md":
      return " avatar--md";
    case "large":
      return " avatar--large";
    case "xl":
      return " avatar--xl";
  }
}

/**
 * Shared rounded-square User Avatar used across every Workspace surface.
 * Renders the User's uploaded image when available and falls back seamlessly
 * to the deterministic colored initials tile if no image is set or loading fails.
 * The initials also show until the server says who is signed in: only then may an
 * image be requested.
 */
export function UserAvatar({
  avatar,
  size = "default",
  className,
  testId,
  alt,
  presence,
}: UserAvatarProps): React.JSX.Element {
  const { opened } = useConnection();
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [avatar.imageUrl]);

  const showImage = opened && avatar.imageUrl !== null && !imageFailed;
  const classes = `avatar${sizeClassName(size)}${className ? ` ${className}` : ""}`;

  return (
    <span
      className={classes}
      data-testid={testId}
      data-has-image={showImage ? "true" : "false"}
      data-presence={presence ?? undefined}
      style={{ backgroundColor: avatar.color }}
      aria-hidden={alt === undefined ? "true" : undefined}
    >
      {showImage ? (
        <img
          className="avatar-image"
          src={avatar.imageUrl ?? undefined}
          alt={alt ?? ""}
          decoding="async"
          onError={() => setImageFailed(true)}
        />
      ) : (
        avatar.initials
      )}
      {presence === "online" ? (
        <span className="avatar-presence-dot" data-testid="presence-dot" aria-hidden="true" />
      ) : null}
    </span>
  );
}
