/** Pure state rules of Custom statuses: folding events in, and what has ended. */
import type { CustomStatus, CustomStatusListResponse } from "../shared/api";
import { customStatusCounts } from "../shared/custom-status";
import type { RealtimeEvent } from "../shared/realtime";
import { dateText } from "./date-text";

/** Everyone's Custom status by User ID. Who has none is not in it. */
export type CustomStatuses = ReadonlyMap<string, CustomStatus>;

export const toCustomStatuses = ({ customStatuses }: CustomStatusListResponse): CustomStatuses =>
  new Map(customStatuses.map(({ userId, customStatus }) => [userId, customStatus]));

export function withStatus(
  statuses: CustomStatuses,
  userId: string,
  customStatus: CustomStatus | null,
): CustomStatuses {
  const current = statuses.get(userId) ?? null;
  if (
    current?.emoji === customStatus?.emoji &&
    current?.text === customStatus?.text &&
    current?.endsAt === customStatus?.endsAt
  ) {
    return statuses;
  }
  const next = new Map(statuses);
  if (customStatus === null) {
    next.delete(userId);
  } else {
    next.set(userId, customStatus);
  }
  return next;
}

/** An event always carries the one that counts now, so none in it means that it was cleared. */
export function applyEventToCustomStatuses(
  statuses: CustomStatuses,
  event: RealtimeEvent,
): CustomStatuses {
  return event.type === "user.updated"
    ? withStatus(statuses, event.payload.user.id, event.payload.user.customStatus ?? null)
    : statuses;
}

/** The ones that count at this moment. */
export function withoutEnded(statuses: CustomStatuses, nowMs: number): CustomStatuses {
  const entries = [...statuses].filter(([, status]) => customStatusCounts(status, nowMs));
  return entries.length === statuses.size ? statuses : new Map(entries);
}

/** When the next one ends; null when none does. */
export function nextEndMs(statuses: CustomStatuses): number | null {
  let next: number | null = null;
  for (const { endsAt } of statuses.values()) {
    if (endsAt !== null) {
      next = Math.min(next ?? Infinity, Date.parse(endsAt));
    }
  }
  return next;
}

/** Stands beside a name when only a text was set. */
const TEXT_ONLY_EMOJI = "💬";

export const statusEmoji = ({ emoji }: CustomStatus): string => emoji ?? TEXT_ONLY_EMOJI;

const timeOfDay = dateText({ hour: "numeric", minute: "2-digit" });
const dayAndTime = dateText({
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** The text, or the emoji without one, and when it ends. */
export function describeStatus({ emoji, text, endsAt }: CustomStatus, now: Date): string {
  const what = text === "" ? (emoji ?? "") : text;
  if (endsAt === null) {
    return what;
  }
  const end = new Date(endsAt);
  const time = end.toDateString() === now.toDateString() ? timeOfDay(end) : dayAndTime(end);
  return `${what} · until ${time}`;
}

export type StatusEnd = "30m" | "1h" | "today" | "week" | "never" | "custom";

/** When a chosen end is, in the time zone of the device. A week ends with its Sunday. */
export function endOf(choice: Exclude<StatusEnd, "custom">, now: Date): Date | null {
  const midnightIn = (days: number): Date =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  switch (choice) {
    case "30m":
      return new Date(now.getTime() + 30 * 60_000);
    case "1h":
      return new Date(now.getTime() + 60 * 60_000);
    case "today":
      return midnightIn(1);
    case "week":
      return midnightIn(((7 - now.getDay()) % 7) + 1);
    case "never":
      return null;
  }
}

export interface ReadyStatus {
  emoji: string;
  text: string;
  end: Exclude<StatusEnd, "custom">;
}

export const READY_STATUSES: readonly ReadyStatus[] = [
  { emoji: "🗓️", text: "In a meeting", end: "1h" },
  { emoji: "🍽️", text: "At lunch", end: "1h" },
  { emoji: "🤒", text: "Out sick", end: "today" },
  { emoji: "🌴", text: "On vacation", end: "week" },
  { emoji: "🎧", text: "Focusing", end: "1h" },
];
