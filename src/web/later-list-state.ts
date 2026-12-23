/** Pure state rules of the Later list: folding events in, and merging pages. */
import type { LaterEntry } from "../shared/api";
import { mentionRootExcerpt } from "../shared/mentions";
import type { RealtimeEvent } from "../shared/realtime";

export function withId(ids: ReadonlySet<string>, id: string, present: boolean): ReadonlySet<string> {
  if (ids.has(id) === present) {
    return ids;
  }
  const next = new Set(ids);
  if (present) {
    next.add(id);
  } else {
    next.delete(id);
  }
  return next;
}

/** The IDs of the saved Messages after an event. */
export function applyEventToLaterIds(
  ids: ReadonlySet<string>,
  event: RealtimeEvent,
): ReadonlySet<string> {
  switch (event.type) {
    case "later.updated":
      return withId(ids, event.payload.messageId, event.payload.saved);
    case "message.deleted":
      return withId(ids, event.payload.message.id, false);
    default:
      return ids;
  }
}

export interface LaterPage {
  readonly entries: readonly LaterEntry[];
  readonly nextCursor: string | null;
}

/** Newest first, as the server sorts them. */
function newestFirst(left: LaterEntry, right: LaterEntry): number {
  if (left.savedAt !== right.savedAt) {
    return left.savedAt < right.savedAt ? 1 : -1;
  }
  return left.message.id < right.message.id ? 1 : left.message.id > right.message.id ? -1 : 0;
}

/** Both lists in order. Where both hold a Message, the entry in `entries` counts. */
export function mergeEntries(
  entries: readonly LaterEntry[],
  others: readonly LaterEntry[],
): LaterEntry[] {
  const ids = new Set(entries.map((entry) => entry.message.id));
  return [...entries, ...others.filter((entry) => !ids.has(entry.message.id))].sort(newestFirst);
}

function keepEntries(page: LaterPage, keep: (entry: LaterEntry) => boolean): LaterPage {
  return page.entries.every(keep) ? page : { ...page, entries: page.entries.filter(keep) };
}

export function withoutEntry(page: LaterPage, messageId: string): LaterPage {
  return keepEntries(page, (entry) => entry.message.id !== messageId);
}

/** Whether an event announces an entry that it does not carry. */
export const announcesEntry = (event: RealtimeEvent): boolean =>
  event.type === "later.updated" && event.payload.saved;

/** What is loaded of the list after an event. */
export function applyEventToLaterPage(page: LaterPage, event: RealtimeEvent): LaterPage {
  switch (event.type) {
    case "later.updated":
      return event.payload.saved ? page : withoutEntry(page, event.payload.messageId);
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
