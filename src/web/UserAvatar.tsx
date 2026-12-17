import { useEffect, useState } from "react";

import type { Avatar } from "../shared/api";

export type UserAvatarSize = "xs" | "sm" | "default" | "md" | "large" | "xl";

export interface UserAvatarProps {
  avatar: Avatar;
  size?: UserAvatarSize;
  className?: string;
  testId?: string;
  /** Accessible label when the Avatar stands alone; omitted for decorative Avatars. */
  alt?: string;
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
 */
export function UserAvatar({
  avatar,
  size = "default",
  className,
  testId,
  alt,
}: UserAvatarProps): React.JSX.Element {
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [avatar.imageUrl]);

  const showImage = avatar.imageUrl !== null && !imageFailed;
  const classes = `avatar${sizeClassName(size)}${className ? ` ${className}` : ""}`;

  return (
    <span
      className={classes}
      data-testid={testId}
      data-has-image={showImage ? "true" : "false"}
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
    </span>
  );
}
