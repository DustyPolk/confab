/** Pure state rules of the Later list: folding events in, and merging pages. */
import type { LaterEntry, LaterIdsResponse, Reminder } from "../shared/api";
import { mentionRootExcerpt } from "../shared/mentions";
import type { RealtimeEvent } from "../shared/realtime";

/** The saved Messages by their IDs, each with its Reminder. */
export type LaterIds = ReadonlyMap<string, Reminder | null>;

export function toLaterIds({ messageIds, reminders }: LaterIdsResponse): LaterIds {
  const ids = new Map<string, Reminder | null>(messageIds.map((id) => [id, null]));
  for (const { messageId, at, due } of reminders) {
    ids.set(messageId, { at, due });
  }
  return ids;
}

const sameReminder = (left: Reminder | null, right: Reminder | null): boolean =>
  left?.at === right?.at && left?.due === right?.due;

export function withId(ids: LaterIds, id: string, reminder: Reminder | null): LaterIds {
  const current = ids.get(id);
  return current !== undefined && sameReminder(current, reminder)
    ? ids
    : new Map(ids).set(id, reminder);
}

export function withoutId(ids: LaterIds, id: string): LaterIds {
  if (!ids.has(id)) {
    return ids;
  }
  const next = new Map(ids);
  next.delete(id);
  return next;
}

/** The saved Messages after an event. */
export function applyEventToLaterIds(ids: LaterIds, event: RealtimeEvent): LaterIds {
  switch (event.type) {
    case "later.updated": {
      const { messageId, saved, reminder } = event.payload;
      return saved ? withId(ids, messageId, reminder) : withoutId(ids, messageId);
    }
    case "message.deleted":
      return withoutId(ids, event.payload.message.id);
    default:
      return ids;
  }
}

export function countDue(ids: LaterIds): number {
  let count = 0;
  for (const reminder of ids.values()) {
    count += reminder?.due === true ? 1 : 0;
  }
  return count;
}

export interface LaterPage {
  readonly entries: readonly LaterEntry[];
  readonly nextCursor: string | null;
}

const isDue = ({ reminder }: LaterEntry): boolean => reminder?.due === true;
const sortedAt = ({ reminder, savedAt }: LaterEntry): string =>
  reminder?.due === true ? reminder.at : savedAt;

/** The order of the server: see `LaterCursor`. */
function inOrder(left: LaterEntry, right: LaterEntry): number {
  if (isDue(left) !== isDue(right)) {
    return isDue(left) ? -1 : 1;
  }
  if (sortedAt(left) !== sortedAt(right)) {
    return sortedAt(left) < sortedAt(right) ? 1 : -1;
  }
  return left.message.id < right.message.id ? 1 : left.message.id > right.message.id ? -1 : 0;
}

/** Both lists in order. Where both hold a Message, the entry in `entries` counts. */
export function mergeEntries(
  entries: readonly LaterEntry[],
  others: readonly LaterEntry[],
): LaterEntry[] {
  const ids = new Set(entries.map((entry) => entry.message.id));
  return [...entries, ...others.filter((entry) => !ids.has(entry.message.id))].sort(inOrder);
}

function keepEntries(page: LaterPage, keep: (entry: LaterEntry) => boolean): LaterPage {
  return page.entries.every(keep) ? page : { ...page, entries: page.entries.filter(keep) };
}

export function withoutEntry(page: LaterPage, messageId: string): LaterPage {
  return keepEntries(page, (entry) => entry.message.id !== messageId);
}

function withReminder(page: LaterPage, messageId: string, reminder: Reminder | null): LaterPage {
  const entry = page.entries.find(({ message }) => message.id === messageId);
  return entry === undefined || sameReminder(entry.reminder, reminder)
    ? page
    : { ...page, entries: mergeEntries([{ ...entry, reminder }], page.entries) };
}

/** Whether an event may announce an entry that is not loaded. It does not carry the entry. */
export const announcesEntry = (event: RealtimeEvent): boolean =>
  event.type === "later.updated" && event.payload.saved;

/** What is loaded of the list after an event. */
export function applyEventToLaterPage(page: LaterPage, event: RealtimeEvent): LaterPage {
  switch (event.type) {
    case "later.updated":
      return event.payload.saved
        ? withReminder(page, event.payload.messageId, event.payload.reminder)
        : withoutEntry(page, event.payload.messageId);
    case "conversation.updated":
      return event.payload.removed
        ? keepEntries(page, (entry) => entry.conversation.id !== event.payload.conversationId)
        : page;
    case "message.updated":
    case "message.deleted": {
      const { message } = event.payload;
      const rest =
        event.type === "message.deleted" ? withoutEntry(page, message.id) : page;
      if (
        !rest.entries.some(
          (entry) => entry.message.id === message.id || entry.thread?.rootMessageId === message.id,
        )
      ) {
        return rest;
      }
      return {
        ...rest,
        entries: rest.entries.map((entry) => {
          if (entry.message.id === message.id) {
            return { ...entry, message };
          }
          return entry.thread?.rootMessageId === message.id
            ? {
                ...entry,
                thread: {
                  ...entry.thread,
                  rootExcerpt: mentionRootExcerpt(message.body),
                  rootDeleted: message.deletedAt !== null,
                },
              }
            : entry;
        }),
      };
    }
    default:
      return page;
  }
}
