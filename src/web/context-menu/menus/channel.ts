import type { NotificationPreferenceLevel } from "../../../shared/api";
import { action, composeItems, SEPARATOR } from "../items";
import type { ContextMenuItem } from "../types";
import { notificationPreferenceSubmenu } from "./notification-preference";

export interface ChannelMenuContext {
  /** The viewer belongs to the Channel; non-members are never offered leave. */
  isMember: boolean;
  isGeneral: boolean;
  hasUnread: boolean;
  notificationPreference: NotificationPreferenceLevel;
  actions: {
    open: () => void;
    markRead: () => void;
    setNotificationPreference: (level: NotificationPreferenceLevel) => void;
    copyLink: () => void;
    leave: () => void;
  };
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
    context.isMember &&
      !context.isGeneral &&
      action("leave", "Leave channel", actions.leave, { icon: "log-out", danger: true }),
  ]);
}
