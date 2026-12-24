/**
 * How many Scheduled messages the Member has, for the sidebar, and the button
 * in the composer that makes one. The list itself is `ScheduledMessagesPage.tsx`.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";

import type { ScheduledMessageCounts } from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";
import { formatUnreadBadgeCount } from "../shared/read-state";
import { fetchScheduledMessageCounts } from "./api";
import { useContextMenuController } from "./context-menu/ContextMenuProvider";
import { action } from "./context-menu/items";
import { ClockIcon } from "./Icons";
import { reminderChoices } from "./reminder-times";
import { useLiveResourceStore } from "./use-live-resource";

const NONE: ScheduledMessageCounts = { waiting: 0, failed: 0 };

const applyEventToCounts = (
  counts: ScheduledMessageCounts,
  event: RealtimeEvent,
): ScheduledMessageCounts =>
  event.type === "scheduled-messages.updated" ? event.payload : counts;

/**
 * The counts come with the answer that opens Confab, so `opened` says when they
 * are there. `onFailed` hears of each one that could not be sent since then.
 */
export function useScheduledMessageCounts(
  opened: boolean,
  onSignedOut: () => void,
  onFailed: () => void,
): ScheduledMessageCounts {
  const store = useLiveResourceStore(
    opened ? fetchScheduledMessageCounts : null,
    applyEventToCounts,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true },
  );
  const counts = useSyncExternalStore(store.subscribe, () => store.getSnapshot().value);

  const failed = counts?.failed ?? null;
  const known = useRef<number | null>(null);
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;
  useEffect(() => {
    if (failed !== null && known.current !== null && failed > known.current) {
      onFailedRef.current();
    }
    known.current = failed;
  }, [failed]);
  return counts ?? NONE;
}

/** How many could not be sent, beside "Scheduled" in the sidebar. */
export function ScheduledFailedBadge({ failed }: { failed: number }): React.JSX.Element | null {
  if (failed === 0) {
    return null;
  }
  const label =
    failed === 1
      ? "1 scheduled message could not be sent"
      : `${failed} scheduled messages could not be sent`;
  return (
    <span
      className="mention-badge"
      data-testid="scheduled-failed-badge"
      aria-label={label}
      title={label}
    >
      {formatUnreadBadgeCount(failed)}
    </span>
  );
}

/** Asks when the text in the composer has to be sent. */
export function ScheduleButton({
  disabled,
  title,
  onSchedule,
  onPickTime,
}: {
  disabled: boolean;
  title: string;
  onSchedule: (at: Date) => void;
  /** Asks for another time. The dialog must not be inside the composer's form, which its submit would reach. */
  onPickTime: () => void;
}): React.JSX.Element {
  const contextMenu = useContextMenuController();

  function openMenu(event: React.MouseEvent<HTMLButtonElement>): void {
    const button = event.currentTarget;
    const box = button.getBoundingClientRect();
    contextMenu.open({
      x: box.left,
      y: box.top,
      items: [
        ...reminderChoices(new Date()).map(({ id, label, at }) =>
          action(id.replace("remind", "schedule"), label, () => onSchedule(at)),
        ),
        action("schedule-custom", "Choose a date and time…", onPickTime),
      ],
      // A click without a pointer comes from the keyboard.
      origin: event.detail === 0 ? "keyboard" : "pointer",
      restoreFocusTo: button,
    });
  }

  return (
    <button
      type="button"
      className="composer-tool-btn composer-schedule-btn"
      aria-label="Schedule message"
      aria-haspopup="menu"
      title={title}
      disabled={disabled}
      onClick={openMenu}
    >
      <ClockIcon size={16} />
    </button>
  );
}
