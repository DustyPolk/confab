/** What the app knows of the Member's own Quiet hours and Pause, and how it changes them. */
import type { AlertSettings, AlertSettingsResponse, QuietHours } from "../shared/api";
import { alertsOffUntil } from "../shared/quiet-hours";
import type { LiveResourceStore } from "./live-resource";

/** The requests behind the changes (`api.ts`). */
export interface AlertSettingsApi {
  setQuietHours(quietHours: QuietHours): Promise<AlertSettingsResponse>;
  removeQuietHours(): Promise<AlertSettingsResponse>;
  setPause(until: Date): Promise<AlertSettingsResponse>;
  turnAlertsOn(): Promise<AlertSettingsResponse>;
}

export interface AlertSettingsControl {
  subscribe(listener: () => void): () => void;
  /** Null until they are loaded. */
  settings(): AlertSettings | null;
  /** The moment alerts come back, or null while they are on. */
  offUntil(): number | null;
  /** Null removes them. */
  setQuietHours(quietHours: QuietHours | null): Promise<void>;
  pause(until: Date): Promise<void>;
  /** Ends a Pause. During Quiet hours, alerts stay on until those end. */
  turnOn(): Promise<void>;
}

export function createAlertSettingsControl(
  store: Pick<LiveResourceStore<AlertSettings>, "subscribe" | "getSnapshot" | "change">,
  api: AlertSettingsApi,
): AlertSettingsControl {
  const settings = (): AlertSettings | null => store.getSnapshot().value;
  async function save(request: Promise<AlertSettingsResponse>): Promise<void> {
    const before = settings();
    const { alertSettings } = await request;
    // Otherwise an event came first: the one about this change, or already a newer one
    // from another device, which this answer must not undo.
    if (settings() === before) {
      store.change(() => alertSettings, alertSettings);
    }
  }
  return {
    subscribe: store.subscribe,
    settings,
    offUntil() {
      const value = settings();
      return value === null ? null : alertsOffUntil(value, Date.now());
    },
    setQuietHours: (quietHours) =>
      save(quietHours === null ? api.removeQuietHours() : api.setQuietHours(quietHours)),
    pause: (until) => save(api.setPause(until)),
    turnOn: () => save(api.turnAlertsOn()),
  };
}
