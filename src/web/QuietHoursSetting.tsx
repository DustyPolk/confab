import { useId, useState } from "react";

import type { QuietHours } from "../shared/api";
import { validateQuietHoursInput } from "../shared/quiet-hours";
import { alertsOffText, useAlertSettings, useAlertsOffUntil } from "./alert-settings";
import type { AlertSettingsControl } from "./alert-settings-control";
import { ApiRequestError } from "./api";
import { dateText } from "./date-text";
import { BellOffIcon } from "./Icons";

const deviceTimeZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";

/** Browsers know some time zones by an old name too, such as Asia/Calcutta. */
function isSameTimeZone(one: string, other: string): boolean {
  const ownName = (timeZone: string): string => {
    try {
      return new Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions().timeZone;
    } catch {
      return timeZone;
    }
  };
  return one === other || ownName(one) === ownName(other);
}

const defaults = (): QuietHours => ({
  start: "22:00",
  end: "07:00",
  days: [0, 1, 2, 3, 4, 5, 6],
  timeZone: deviceTimeZone(),
});

const shortDay = dateText({ weekday: "short" });
const longDay = dateText({ weekday: "long" });
/** From Monday to Sunday. 2024-01-01 was a Monday. */
const DAYS = [1, 2, 3, 4, 5, 6, 0].map((day, index) => ({ day, date: new Date(2024, 0, index + 1) }));

const isSame = (one: QuietHours, other: QuietHours): boolean =>
  one.start === other.start &&
  one.end === other.end &&
  one.timeZone === other.timeZone &&
  one.days.join() === other.days.join();

/** The "Quiet hours" part of the Notifications tab, and a line that says when alerts are off. */
export function QuietHoursSetting({
  control,
  onSignedOut,
}: {
  control: AlertSettingsControl;
  onSignedOut: () => void;
}): React.JSX.Element {
  const id = useId();
  const settings = useAlertSettings(control);
  const offUntil = useAlertsOffUntil(control);
  const saved = settings?.quietHours ?? null;
  /** What was changed but not saved yet. It also keeps the hours while they are turned off. */
  const [edited, setEdited] = useState<QuietHours | null>(null);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const shown = edited ?? saved ?? defaults();
  const change = (next: Partial<QuietHours>): void => {
    setEdited({ ...shown, ...next });
    setErrors({});
  };

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setErrors({});
    try {
      await action();
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      const refused = caught instanceof ApiRequestError ? caught : null;
      setErrors(
        refused?.fields ?? {
          form: refused?.message ?? "Could not change your quiet hours. Please try again.",
        },
      );
    } finally {
      setBusy(false);
    }
  }

  function save(quietHours: QuietHours): void {
    const input = validateQuietHoursInput({ ...quietHours });
    // A time zone that only this browser doesn't know is for the server to judge.
    if (!input.ok && Object.keys(input.fields).some((field) => field !== "timeZone")) {
      setErrors(input.fields);
      return;
    }
    void run(async () => {
      await control.setQuietHours(quietHours);
      setEdited(null);
    });
  }

  const describedBy = (field: string): string | undefined =>
    errors[field] === undefined ? undefined : `${id}-${field}`;
  const errorOf = (field: string): React.JSX.Element | null =>
    errors[field] === undefined ? null : (
      <p className="field-error" id={`${id}-${field}`} role="alert">
        {errors[field]}
      </p>
    );
  const timeField = (field: "start" | "end", label: string): React.JSX.Element => (
    <div className="field">
      <label htmlFor={`${id}-${field}-input`}>{label}</label>
      <input
        id={`${id}-${field}-input`}
        type="time"
        value={shown[field]}
        disabled={busy}
        aria-invalid={errors[field] !== undefined}
        aria-describedby={describedBy(field)}
        onChange={(event) => change({ [field]: event.target.value })}
      />
    </div>
  );

  const device = deviceTimeZone();
  const elsewhere = saved !== null && !isSameTimeZone(saved.timeZone, device);
  return (
    <>
      {offUntil !== null ? (
        <div className="profile-notification-card alerts-off-notice" role="status">
          <div className="profile-notification-row">
            <span className="alerts-off-notice-text">
              <BellOffIcon size={16} /> {alertsOffText(offUntil)}.
            </span>
            <button
              type="button"
              className="button button--ghost"
              disabled={busy}
              onClick={() => void run(() => control.turnOn())}
            >
              Turn on
            </button>
          </div>
        </div>
      ) : null}
      <div className="profile-notification-card" data-testid="quiet-hours-setting">
        <div className="profile-notification-row">
          <label className="profile-notification-toggle" htmlFor={`${id}-on`}>
            <input
              id={`${id}-on`}
              type="checkbox"
              data-testid="quiet-hours-toggle"
              aria-describedby={`${id}-about`}
              checked={saved !== null}
              disabled={busy || settings === null}
              onChange={(event) => {
                if (event.target.checked) {
                  save(shown);
                } else {
                  setEdited(shown);
                  void run(() => control.setQuietHours(null));
                }
              }}
            />
            <span className="profile-notification-copy">
              <span className="profile-notification-title">Quiet hours</span>
              <span className="profile-notification-desc" id={`${id}-about`}>
                No notifications or sounds at these times, on all your devices. Messages wait as
                unread. Other people don’t see it.
              </span>
            </span>
          </label>
        </div>
        {saved !== null ? (
          <form
            className="quiet-hours-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              save(shown);
            }}
          >
            <div className="quiet-hours-times">
              {timeField("start", "From")}
              {timeField("end", "To")}
            </div>
            {errorOf("start")}
            {errorOf("end")}
            <fieldset className="quiet-hours-days" disabled={busy} aria-describedby={describedBy("days")}>
              <legend>Starting on</legend>
              {DAYS.map(({ day, date }) => (
                <label key={day}>
                  <input
                    type="checkbox"
                    aria-label={longDay(date)}
                    checked={shown.days.includes(day)}
                    onChange={(event) =>
                      change({
                        days: event.target.checked
                          ? [...shown.days, day].sort((a, b) => a - b)
                          : shown.days.filter((other) => other !== day),
                      })
                    }
                  />
                  <span aria-hidden="true">{shortDay(date)}</span>
                </label>
              ))}
            </fieldset>
            {errorOf("days")}
            <p className="field-hint">
              {shown.end < shown.start ? "They end on the next day. " : ""}
              Times are in the time zone {shown.timeZone.replaceAll("_", " ")}.
            </p>
            {elsewhere ? (
              <div className="profile-notification-permission-bar">
                <span>This device is in {device.replaceAll("_", " ")}.</span>
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={busy}
                  onClick={() => save({ ...shown, timeZone: device })}
                >
                  Use this time zone
                </button>
              </div>
            ) : null}
            {errorOf("timeZone")}
            {edited !== null && !isSame(edited, saved) ? (
              <div className="quiet-hours-actions">
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={busy}
                  onClick={() => {
                    setEdited(null);
                    setErrors({});
                  }}
                >
                  Undo changes
                </button>
                <button type="submit" className="button button--primary" disabled={busy}>
                  {busy ? "Saving…" : "Save quiet hours"}
                </button>
              </div>
            ) : null}
          </form>
        ) : (
          errorOf("timeZone")
        )}
        {errorOf("form")}
      </div>
    </>
  );
}
