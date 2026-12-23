/**
 * The Member's own Quiet hours and Pause: whether alerts are off now, the mark
 * that says so, and the changes. The rules are in `shared/quiet-hours.ts`.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import type { AlertSettings } from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";
import { createAlertSettingsControl, type AlertSettingsControl } from "./alert-settings-control";
import {
  fetchAlertSettings,
  removeQuietHours,
  setPause,
  setQuietHours,
  turnAlertsOn,
} from "./api";
import { endText } from "./date-text";
import { BellIcon, BellOffIcon } from "./Icons";
import { useLiveResourceStore } from "./use-live-resource";

const MINUTE_MS = 60_000;

const api = { setQuietHours, removeQuietHours, setPause, turnAlertsOn };

const loadSettings = async (signal: AbortSignal): Promise<AlertSettings> =>
  (await fetchAlertSettings(signal)).alertSettings;

const applyEvent = (settings: AlertSettings, event: RealtimeEvent): AlertSettings =>
  event.type === "alert-settings.updated" ? event.payload.alertSettings : settings;

/** The shell's one. The settings come with the answer that opens Confab, once `opened`. */
export function useAlertSettingsControl(
  opened: boolean,
  onSignedOut: () => void,
): AlertSettingsControl {
  const store = useLiveResourceStore(
    opened ? loadSettings : null,
    applyEvent,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true },
  );
  return useMemo(() => createAlertSettingsControl(store, api), [store]);
}

export const useAlertSettings = (control: AlertSettingsControl): AlertSettings | null =>
  useSyncExternalStore(control.subscribe, control.settings);

/**
 * When alerts come back, or null while they are on. Redraws the caller on time:
 * Quiet hours start and end with a minute, and a Pause is waited for. A device
 * that slept may run its timers late, so coming back to the tab asks again.
 */
export function useAlertsOffUntil(control: AlertSettingsControl): number | null {
  const settings = useAlertSettings(control);
  const [, redraw] = useState<number | null>(null);
  const waits =
    settings !== null && (settings.quietHours !== null || settings.pausedUntil !== null);
  useEffect(() => {
    if (!waits) {
      return undefined;
    }
    let timer: number | undefined;
    const look = (): void => {
      window.clearTimeout(timer);
      const now = Date.now();
      const until = control.offUntil();
      redraw(until);
      const nextMinute = MINUTE_MS - (now % MINUTE_MS);
      const wait = until === null ? nextMinute : Math.min(nextMinute, until - now);
      // One more millisecond, because a timer may run a little early.
      timer = window.setTimeout(look, Math.max(wait, 0) + 1);
    };
    look();
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", look);
    };
  }, [control, settings, waits]);
  return control.offUntil();
}

export const alertsOffText = (untilMs: number): string =>
  `Notifications are off until ${endText(new Date(untilMs), new Date())}`;

/** The bell beside the Member's own name, for nobody but them. */
export function AlertsOffMark({
  control,
  id,
}: {
  control: AlertSettingsControl;
  id?: string;
}): React.JSX.Element | null {
  const until = useAlertsOffUntil(control);
  if (until === null) {
    return null;
  }
  const text = alertsOffText(until);
  return (
    <span
      id={id}
      className="alerts-off-mark"
      role="img"
      aria-label={text}
      title={text}
      data-testid="alerts-off-mark"
    >
      <BellOffIcon size={14} />
    </span>
  );
}

/** What the account menu offers for it. */
export function PauseMenuItems({
  control,
  disabled,
  onPause,
  onTurnOn,
}: {
  control: AlertSettingsControl;
  disabled: boolean;
  onPause: () => void;
  onTurnOn: () => void;
}): React.JSX.Element {
  const until = useAlertsOffUntil(control);
  return (
    <>
      {until !== null ? (
        <button
          type="button"
          role="menuitem"
          className="slack-account-menu-btn"
          disabled={disabled}
          onClick={onTurnOn}
        >
          <BellIcon size={15} />
          <span className="alerts-off-item">
            <span>Turn notifications on</span>
            <span className="alerts-off-until">{alertsOffText(until)}</span>
          </span>
        </button>
      ) : null}
      <button
        type="button"
        role="menuitem"
        className="slack-account-menu-btn"
        disabled={disabled}
        onClick={onPause}
      >
        <BellOffIcon size={15} />
        <span>Pause notifications</span>
      </button>
    </>
  );
}
