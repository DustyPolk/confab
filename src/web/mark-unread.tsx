/** "Mark unread" in the Message menu, and the line above what is new since then. */
import type { Message } from "../shared/api";
import { ApiRequestError } from "./api";
import type { ConversationSyncEngine } from "./conversation-sync";
import type { LaterList } from "./later-list";
import type { TimelineEntry } from "./timeline-state";

/** The view shows it at once, so the Member is only told when it failed. */
export function markUnread(
  engine: ConversationSyncEngine,
  message: Message,
  notices: Pick<LaterList, "announce"> | null,
): void {
  engine.markUnread(message.id).catch((caught: unknown) => {
    notices?.announce({
      text:
        caught instanceof ApiRequestError
          ? caught.message
          : "Could not mark it as unread. Please try again.",
      failed: true,
    });
  });
}

/** The entry that the line goes above, or null when it isn't known to be the first new one. */
export function firstNewEntry(
  entries: readonly TimelineEntry[],
  newAfter: number | null,
  hasOlder: boolean,
): TimelineEntry | null {
  if (newAfter === null) {
    return null;
  }
  const index = entries.findIndex(
    (entry) => entry.kind === "sent" && entry.message.sequence > newAfter,
  );
  return index === -1 || (index === 0 && hasOlder) ? null : entries[index]!;
}

export function NewMessagesLine({ label }: { label: string }): React.JSX.Element {
  return (
    <li className="new-messages-line" role="separator" aria-label={label} data-testid="new-messages-line">
      <span aria-hidden="true">New</span>
    </li>
  );
}
