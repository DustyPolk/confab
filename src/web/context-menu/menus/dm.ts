import type { NotificationPreferenceLevel } from "../../../shared/api";
import { action, composeItems } from "../items";
import type { ContextMenuItem } from "../types";
import { notificationPreferenceSubmenu } from "./notification-preference";

export interface DirectMessageMenuContext {
  hasUnread: boolean;
  notificationPreference: NotificationPreferenceLevel;
  actions: {
    open: () => void;
    markRead: () => void;
    setNotificationPreference: (level: NotificationPreferenceLevel) => void;
    copyLink: () => void;
  };
}

/** Context menu for a DM row in the sidebar; a DM cannot be left, so nothing destructive is offered. */
export function buildDirectMessageMenu(context: DirectMessageMenuContext): ContextMenuItem[] {
  const { actions } = context;
  return composeItems([
    action("open", "Open conversation", actions.open),
    action("mark-read", "Mark as read", actions.markRead, {
      icon: "check",
      disabled: !context.hasUnread,
    }),
    notificationPreferenceSubmenu(context.notificationPreference, actions.setNotificationPreference),
    action("copy-link", "Copy link", actions.copyLink, { icon: "link" }),
  ]);
}
