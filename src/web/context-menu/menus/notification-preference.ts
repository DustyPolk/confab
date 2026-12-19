import type { NotificationPreferenceLevel } from "../../../shared/api";
import { NOTIFICATION_PREFERENCE_OPTIONS } from "../../notification-preferences";
import { action } from "../items";
import type { ContextMenuSubmenuItem } from "../types";

/** The "Notifications" submenu: one radio choice per Notification preference level. */
export function notificationPreferenceSubmenu(
  current: NotificationPreferenceLevel,
  choose: (level: NotificationPreferenceLevel) => void,
): ContextMenuSubmenuItem {
  return {
    kind: "submenu",
    id: "notifications",
    label: "Notifications",
    icon: current === "muted" ? "bell-off" : "bell",
    items: NOTIFICATION_PREFERENCE_OPTIONS.map((option) =>
      action(`notify-${option.level}`, option.label, () => choose(option.level), {
        checked: option.level === current,
      }),
    ),
  };
}
