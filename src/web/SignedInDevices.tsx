import { useCallback, useEffect, useRef, useState } from "react";

import type { SignedInDevice } from "../shared/api";
import { ApiRequestError, endSession, fetchSignedInDevices } from "./api";
import { signOutOfDevice } from "./sign-out";

function deviceName({ browser, system }: SignedInDevice): string {
  if (browser !== null && system !== null) {
    return `${browser} on ${system}`;
  }
  return browser ?? system ?? "Unknown device";
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** "Where you're signed in": the profile dialog's Devices tab. */
export function SignedInDevices({ onSignedOut }: { onSignedOut: () => void }): React.JSX.Element {
  const [devices, setDevices] = useState<readonly SignedInDevice[] | null>(null);
  const [endingId, setEndingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const reportError = useCallback(
    (cause: unknown, fallback: string): void => {
      if (cause instanceof ApiRequestError && cause.status === 401) {
        onSignedOut();
        return;
      }
      setError(cause instanceof ApiRequestError ? cause.message : fallback);
    },
    [onSignedOut],
  );

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setError(null);
      try {
        const loaded = await fetchSignedInDevices(signal);
        if (signal?.aborted !== true) {
          setDevices(loaded.sessions);
        }
      } catch (cause) {
        if (signal?.aborted !== true) {
          reportError(cause, "Could not load your devices. Please try again.");
        }
      }
    },
    [reportError],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function handleSignOut(device: SignedInDevice): Promise<void> {
    if (endingId !== null) {
      return;
    }
    setEndingId(device.id);
    setError(null);
    setNotice(null);
    try {
      if (device.current) {
        await signOutOfDevice();
        onSignedOut();
        return;
      }
      try {
        await endSession(device.id);
      } catch (cause) {
        // It ended by itself meanwhile, which is what was asked for.
        if (!(cause instanceof ApiRequestError && cause.status === 404)) {
          throw cause;
        }
      }
      setDevices((current) => current?.filter(({ id }) => id !== device.id) ?? null);
      setNotice(`Signed out ${deviceName(device)}.`);
      // The button that had the focus is gone.
      headingRef.current?.focus();
    } catch (cause) {
      reportError(cause, "Could not sign out that device. Please try again.");
    } finally {
      setEndingId(null);
    }
  }

  return (
    <>
      <h3 ref={headingRef} tabIndex={-1} className="signed-in-devices-heading">
        Where you&apos;re signed in
      </h3>
      <p className="field-hint">
        If you don&apos;t recognize a device, sign it out and change your password. Each sign-in ends
        after 30 days without use, and after 90 days at most.
      </p>
      {error !== null ? (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      ) : null}
      {notice !== null ? (
        <p className="alert alert--success" role="status">
          {notice}
        </p>
      ) : null}
      {devices === null ? (
        error === null ? (
          <p className="field-hint" role="status">
            Loading…
          </p>
        ) : (
          <button className="button button--ghost" type="button" onClick={() => void load()}>
            Try again
          </button>
        )
      ) : (
        <ul className="signed-in-devices" aria-label="Signed-in devices">
          {devices.map((device) => (
            <li key={device.id} className="signed-in-device">
              <div className="signed-in-device-copy">
                <span className="signed-in-device-name">
                  {deviceName(device)}
                  {device.current ? <span className="role-badge">This device</span> : null}
                </span>
                <span className="signed-in-device-time">
                  Signed in <time dateTime={device.createdAt}>{formatTime(device.createdAt)}</time>
                </span>
                <span className="signed-in-device-time">
                  Last used{" "}
                  <time dateTime={device.lastUsedAt}>{formatTime(device.lastUsedAt)}</time>
                </span>
              </div>
              <button
                className="button button--ghost"
                type="button"
                aria-label={`Sign out ${device.current ? "this device" : deviceName(device)}`}
                disabled={endingId !== null}
                onClick={() => {
                  void handleSignOut(device);
                }}
              >
                {endingId === device.id ? "Signing out…" : "Sign out"}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="field-hint">Last used can be up to an hour behind.</p>
    </>
  );
}
