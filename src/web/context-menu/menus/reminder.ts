import type { Reminder } from "../../../shared/api";
import type { ReminderChoice } from "../../reminder-times";
import { action, composeItems, SEPARATOR } from "../items";
import type { ContextMenuItem } from "../types";

export interface ReminderMenuContext {
  /** The one that is set now. */
  reminder: Reminder | null;
  choices: readonly ReminderChoice[];
  actions: {
    remind: (at: Date) => void;
    pickTime: () => void;
    removeReminder: () => void;
  };
}

/** What "Remind me" offers. */
export function buildReminderMenu({
  reminder,
  choices,
  actions,
}: ReminderMenuContext): ContextMenuItem[] {
  return composeItems([
    ...choices.map(({ id, label, at }) => action(id, label, () => actions.remind(at))),
    action("remind-custom", "Choose a date and time…", actions.pickTime),
    SEPARATOR,
    reminder !== null && action("remind-never", "Remove reminder", actions.removeReminder),
  ]);
}
