import type { NotificationPreferenceLevel } from "../../../shared/api";
import { action, composeItems, SEPARATOR } from "../items";
import type { ContextMenuItem } from "../types";
import { notificationPreferenceSubmenu } from "./notification-preference";

export interface ChannelMenuContext {
  /** The viewer belongs to the Channel; non-members are never offered leave. */
  isMember: boolean;
  isGeneral: boolean;
  isArchived: boolean;
  hasUnread: boolean;
  notificationPreference: NotificationPreferenceLevel;
  actions: {
    open: () => void;
    markRead: () => void;
    setNotificationPreference: (level: NotificationPreferenceLevel) => void;
    copyLink: () => void;
    rename: () => void;
    archive: () => void;
    restore: () => void;
    leave: () => void;
  };
}

/** What any member may do to a Channel itself, shared by its menus. */
export function channelSettingsItems({
  isArchived,
  actions,
}: {
  isArchived: boolean;
  actions: Pick<ChannelMenuContext["actions"], "rename" | "archive" | "restore">;
}): ContextMenuItem[] {
  return isArchived
    ? [action("restore", "Restore channel", actions.restore, { icon: "archive" })]
    : [
        action("rename", "Rename channel", actions.rename, { icon: "pencil" }),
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
    notificationPreferenceSubmenu(context.notificationPreference, actions.setNotificationPreference),
    action("copy-link", "Copy link", actions.copyLink, { icon: "link" }),
    context.isMember && !context.isGeneral && SEPARATOR,
    ...(context.isMember && !context.isGeneral ? channelSettingsItems(context) : []),
    context.isMember &&
      !context.isGeneral &&
      action("leave", "Leave channel", actions.leave, { icon: "log-out", danger: true }),
  ]);
}
