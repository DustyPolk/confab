import { useEffect, useId, useRef, useState } from "react";

import { Dialog } from "./ChannelSettingsDialogs";
import { readLocalInput, reminderChoices, toLocalInput } from "./reminder-times";

/** Asks for a date and time, of a Reminder unless `title` says otherwise. */
export function ReminderDialog({
  current,
  title = "Remind me",
  submitLabel = "Set reminder",
  onChoose,
  onClose,
}: {
  /** The time it has now, or null. */
  current: string | null;
  title?: string;
  submitLabel?: string;
  onChoose: (at: Date) => void;
  onClose: () => void;
}): React.JSX.Element {
  const id = useId();
  const [value, setValue] = useState(() => {
    const now = new Date();
    const set = current === null ? null : new Date(current);
    return toLocalInput(set !== null && set > now ? set : reminderChoices(now)[2]!.at);
  });
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  function submit(): void {
    const read = readLocalInput(value, new Date());
    if (!read.ok) {
      setError(read.error);
      input.current?.focus();
      return;
    }
    onChoose(read.at);
    onClose();
  }

  return (
    <Dialog title={title} testId="reminder-dialog" busy={false} onClose={onClose}>
      <form
        className="channel-topic-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="field">
          <label htmlFor={id}>Date and time</label>
          <input
            ref={input}
            id={id}
            type="datetime-local"
            value={value}
            aria-invalid={error !== null}
            aria-describedby={error === null ? undefined : `${id}-error`}
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
            }}
          />
          {error !== null ? (
            <p className="field-error" id={`${id}-error`} role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button className="button button--ghost" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="button button--primary" type="submit">
              {submitLabel}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
