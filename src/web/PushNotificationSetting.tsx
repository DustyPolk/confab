import { useEffect, useSyncExternalStore } from "react";

import type { PushStatus, PushStore } from "./push-store";

/** Why the toggle cannot be used, or null when it can. */
function unavailableReason(status: PushStatus): string | null {
  switch (status) {
    case "server_off":
      return "Push notifications are not turned on for this server. An administrator can turn them on in its configuration.";
    case "needs_install":
      return "On iPhone and iPad, add Confab to your Home Screen first: tap Share, then Add to Home Screen. Open Confab from there, sign in, and turn this on.";
    case "insecure":
      return "Push notifications need Confab to be served over HTTPS.";
    case "unsupported":
      return "This browser does not support push notifications.";
    case "blocked":
      return "Notifications are blocked for Confab. Allow them in your browser or device settings, then reload.";
    case "loading":
    case "off":
    case "on":
      return null;
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

/** The "Push notifications" row of the profile dialog's Notifications tab. */
export function PushNotificationSetting({ store }: { store: PushStore }): React.JSX.Element {
  const { status, busy, notice } = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );

  useEffect(() => {
    void store.sync();
  }, [store]);

  const reason = unavailableReason(status);
  return (
    <div className="profile-notification-card" data-testid="push-setting" data-push-status={status}>
      <div className="profile-notification-row">
        <label className="profile-notification-toggle" htmlFor="notifications-push-enabled">
          <input
            id="notifications-push-enabled"
            type="checkbox"
            data-testid="push-notifications-toggle"
            checked={status === "on"}
            disabled={busy || (status !== "on" && status !== "off")}
            onChange={(event) => {
              void (event.target.checked ? store.enable() : store.disable());
            }}
          />
          <span className="profile-notification-copy">
            <span className="profile-notification-title">Push notifications</span>
            <span className="profile-notification-desc">
              Get notified on this phone or computer, even when Confab is closed.
            </span>
          </span>
        </label>
        {status === "on" ? (
          <button
            type="button"
            className="button button--ghost"
            data-testid="test-push-notification"
            disabled={busy}
            onClick={() => {
              void store.sendTest();
            }}
          >
            Send test
          </button>
        ) : null}
      </div>
      {reason !== null ? <p className="field-hint">{reason}</p> : null}
      {notice !== null ? (
        <p
          className={notice.kind === "error" ? "field-error" : "field-hint"}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          {notice.text}
        </p>
      ) : null}
    </div>
  );
}
