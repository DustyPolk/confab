import type { NotificationPreferenceLevel } from "../../../shared/api";
import { action, composeItems, SEPARATOR } from "../items";
import type { ContextMenuItem } from "../types";
import { favoriteItem } from "./favorite";
import { notificationPreferenceSubmenu } from "./notification-preference";

export interface ChannelMenuContext {
  /** The viewer belongs to the Channel; non-members are never offered leave. */
  isMember: boolean;
  isGeneral: boolean;
  isArchived: boolean;
  hasUnread: boolean;
  isFavorite: boolean;
  notificationPreference: NotificationPreferenceLevel;
  actions: {
    open: () => void;
    markRead: () => void;
    setNotificationPreference: (level: NotificationPreferenceLevel) => void;
    setFavorite: (favorite: boolean) => void;
    copyLink: () => void;
    rename: () => void;
    webhooks: () => void;
    archive: () => void;
    restore: () => void;
    leave: () => void;
  };
}

/** What any member may do to a Channel itself, shared by its menus. */
export function channelSettingsItems({
  isGeneral,
  isArchived,
  actions,
}: {
  isGeneral: boolean;
  isArchived: boolean;
  actions: Pick<ChannelMenuContext["actions"], "rename" | "webhooks" | "archive" | "restore">;
}): ContextMenuItem[] {
  if (isArchived) {
    return [action("restore", "Restore channel", actions.restore, { icon: "archive" })];
  }
  const webhooks = action("webhooks", "Webhooks", actions.webhooks, { icon: "link" });
  return isGeneral
    ? [webhooks]
    : [
        action("rename", "Rename channel", actions.rename, { icon: "pencil" }),
        webhooks,
        action("archive", "Archive channel", actions.archive, { icon: "archive" }),
      ];
}

/** Context menu for a Channel row in the sidebar. */
export function buildChannelMenu(context: ChannelMenuContext): ContextMenuItem[] {
  const { actions } = context;
  return composeItems([
    action("open", "Open channel", actions.open),
    action("mark-read", "Mark as read", actions.markRead, {
      icon: "check",
      disabled: !context.hasUnread,
    }),
    favoriteItem(context.isFavorite, actions.setFavorite),
    notificationPreferenceSubmenu(context.notificationPreference, actions.setNotificationPreference),
    action("copy-link", "Copy link", actions.copyLink, { icon: "link" }),
    context.isMember && SEPARATOR,
    ...(context.isMember ? channelSettingsItems(context) : []),
    context.isMember &&
      !context.isGeneral &&
      action("leave", "Leave channel", actions.leave, { icon: "log-out", danger: true }),
  ]);
}
