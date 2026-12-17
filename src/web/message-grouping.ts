import type { TimelineEntry } from "./timeline-state";

/** Consecutive same-author Messages within this window collapse into compact rows. */
export const MESSAGE_GROUP_WINDOW_MS = 5 * 60 * 1000;

export interface GroupedTimelineEntry {
  entry: TimelineEntry;
  /** True when this entry starts a new local calendar day (or is the first entry). */
  showDateDivider: boolean;
  /** Human-readable calendar day label when `showDateDivider` is true. */
  dateLabel: string;
  /** True when this entry merges visually under the previous same-author Message. */
  compact: boolean;
}

function entryAuthorId(entry: TimelineEntry): string {
  return entry.kind === "sent" ? entry.message.author.id : entry.author.id;
}

function entryCreatedAt(entry: TimelineEntry): string {
  return entry.kind === "sent" ? entry.message.createdAt : entry.createdAt;
}

function isTombstoneEntry(entry: TimelineEntry): boolean {
  return entry.kind === "sent" && entry.message.deletedAt !== null;
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** Formats a local calendar day as "Today", "Yesterday", or a Slack-style date heading. */
export function formatDateDividerLabel(date: Date, now: Date = new Date()): string {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.round(
    (startOfToday.getTime() - startOfTarget.getTime()) / (24 * 60 * 60 * 1000),
  );
  if (diffDays === 0) {
    return "Today";
  }
  if (diffDays === 1) {
    return "Yesterday";
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(
    undefined,
    sameYear
      ? { weekday: "long", month: "long", day: "numeric" }
      : { weekday: "long", month: "long", day: "numeric", year: "numeric" },
  );
}

/**
 * Computes date-divider and 5-minute same-author grouping flags for a timeline
 * or Thread Reply list. Tombstones never merge into or start a compact group.
 */
export function groupTimelineEntries(
  entries: readonly TimelineEntry[],
  now: Date = new Date(),
): GroupedTimelineEntry[] {
  const result: GroupedTimelineEntry[] = [];
  let prevDayKey: string | null = null;
  let prevAuthorId: string | null = null;
  let prevTimestampMs: number | null = null;
  let prevTombstone = false;

  for (const entry of entries) {
    const date = new Date(entryCreatedAt(entry));
    const validDate = !Number.isNaN(date.getTime());
    const dayKey = validDate ? localDayKey(date) : null;
    const timestampMs = validDate ? date.getTime() : null;
    const authorId = entryAuthorId(entry);
    const tombstone = isTombstoneEntry(entry);

    const showDateDivider = dayKey !== null && dayKey !== prevDayKey;
    const dateLabel = showDateDivider && validDate ? formatDateDividerLabel(date, now) : "";

    const withinWindow =
      timestampMs !== null &&
      prevTimestampMs !== null &&
      timestampMs >= prevTimestampMs &&
      timestampMs - prevTimestampMs <= MESSAGE_GROUP_WINDOW_MS;

    const compact =
      !showDateDivider &&
      !tombstone &&
      !prevTombstone &&
      prevAuthorId !== null &&
      prevAuthorId === authorId &&
      withinWindow;

    result.push({ entry, showDateDivider, dateLabel, compact });

    if (dayKey !== null) {
      prevDayKey = dayKey;
    }
    prevAuthorId = authorId;
    prevTimestampMs = timestampMs;
    prevTombstone = tombstone;
  }

  return result;
}
