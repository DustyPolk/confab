import type { NotificationPreferenceLevel } from "../shared/api";

export interface NotificationPreferenceOption {
  readonly level: NotificationPreferenceLevel;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

/** The three Notification preference choices, shared by the header picker and the sidebar menu. */
export const NOTIFICATION_PREFERENCE_OPTIONS: ReadonlyArray<NotificationPreferenceOption> = [
  {
    level: "all",
    label: "All messages",
    shortLabel: "All",
    description: "Alert for every new message and reply",
  },
  {
    level: "mentions",
    label: "Mentions only",
    shortLabel: "Mentions",
    description: "Alert for @mentions and participated threads",
  },
  {
    level: "muted",
    label: "Muted",
    shortLabel: "Muted",
    description: "Dim in sidebar and silence all alerts",
  },
];
