/** The web app's side of a change: its answer and the events may come in any order. */
import { expect, it } from "vitest";

import type { AlertSettings, AlertSettingsResponse } from "../../src/shared/api";
import { NO_ALERT_SETTINGS } from "../../src/shared/quiet-hours";
import { createAlertSettingsControl } from "../../src/web/alert-settings-control";

const until = (hour: number): AlertSettings => ({
  ...NO_ALERT_SETTINGS,
  pausedUntil: `2027-01-01T${hour}:00:00.000Z`,
});

function setup() {
  let value: AlertSettings | null = NO_ALERT_SETTINGS;
  let answer: (settings: AlertSettings) => void = () => undefined;
  const request = (): Promise<AlertSettingsResponse> =>
    new Promise((resolve) => {
      answer = (alertSettings) => resolve({ alertSettings });
    });
  const control = createAlertSettingsControl({
    subscribe: () => () => undefined,
    getSnapshot: () => ({ value, error: null, gone: false }),
    change: (update) => {
      value = value === null ? null : update(value);
    },
  }, { setQuietHours: request, removeQuietHours: request, setPause: request, turnAlertsOn: request });
  return {
    control,
    answer: (settings: AlertSettings) => answer(settings),
    event: (settings: AlertSettings) => {
      value = settings;
    },
  };
}

it("shows a change from its answer when no event came", async () => {
  const { control, answer } = setup();
  const saving = control.pause(new Date("2027-01-01T10:00:00.000Z"));
  answer(until(10));
  await saving;
  expect(control.settings()).toEqual(until(10));
});

it("never lets a late answer undo a newer change from another device", async () => {
  const { control, answer, event } = setup();
  const saving = control.pause(new Date("2027-01-01T10:00:00.000Z"));
  event(until(10));
  event(until(12));
  answer(until(10));
  await saving;
  expect(control.settings()).toEqual(until(12));
});
