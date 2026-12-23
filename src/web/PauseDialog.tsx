import { useEffect, useId, useRef, useState } from "react";

import { PAUSE_MAX_AHEAD_MS } from "../shared/quiet-hours";
import type { AlertSettingsControl } from "./alert-settings-control";
import { ApiRequestError } from "./api";
import { Dialog } from "./ChannelSettingsDialogs";
import { pauseChoices } from "./pause-times";
import { readLocalInput, toLocalInput } from "./reminder-times";

/** Turns the Member's alerts off for a while. */
export function PauseDialog({
  control,
  onClose,
  onSignedOut,
}: {
  control: AlertSettingsControl;
  onClose: () => void;
  onSignedOut: () => void;
}): React.JSX.Element {
  const id = useId();
  const [value, setValue] = useState(() => toLocalInput(pauseChoices(new Date()).at(-1)!.until));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ about: "time" | "form"; text: string } | null>(null);
  const firstChoice = useRef<HTMLButtonElement>(null);
  useEffect(() => firstChoice.current?.focus(), []);

  async function pause(until: Date): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await control.pause(until);
      onClose();
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      setBusy(false);
      const wrongTime = caught instanceof ApiRequestError ? caught.fields?.until : undefined;
      setError(
        wrongTime !== undefined
          ? { about: "time", text: wrongTime }
          : {
              about: "form",
              text:
                caught instanceof ApiRequestError
                  ? caught.message
                  : "Could not pause notifications. Please try again.",
            },
      );
    }
  }

  function submit(): void {
    const read = readLocalInput(value, new Date(), {
      ms: PAUSE_MAX_AHEAD_MS,
      text: "Choose a time within the next 31 days.",
    });
    if (read.ok) {
      void pause(read.at);
    } else {
      setError({ about: "time", text: read.error });
    }
  }

  const timeError = error?.about === "time" ? error.text : null;
  return (
    <Dialog title="Pause notifications" testId="pause-dialog" busy={busy} onClose={onClose}>
      <form
        className="channel-topic-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="field-hint">
          On all your devices. Messages wait as unread, and other people don’t see it. Reminders
          still arrive.
        </p>
        <div className="pause-choices" role="group" aria-label="How long">
          {pauseChoices(new Date()).map(({ label }, index) => (
            <button
              key={label}
              ref={index === 0 ? firstChoice : undefined}
              type="button"
              className="custom-status-ready-btn"
              disabled={busy}
              // Counted from the click, not from when the dialog opened.
              onClick={() => void pause(pauseChoices(new Date())[index]!.until)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="field">
          <label htmlFor={id}>Or until</label>
          <input
            id={id}
            type="datetime-local"
            value={value}
            disabled={busy}
            aria-invalid={timeError !== null}
            aria-describedby={timeError === null ? undefined : `${id}-error`}
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
            }}
          />
          {timeError !== null ? (
            <p className="field-error" id={`${id}-error`} role="alert">
              {timeError}
            </p>
          ) : null}
        </div>
        {error?.about === "form" ? (
          <p className="field-error" role="alert">
            {error.text}
          </p>
        ) : null}
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button className="button button--ghost" type="button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button className="button button--primary" type="submit" disabled={busy}>
              {busy ? "Pausing…" : "Pause until then"}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
