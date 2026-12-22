import { useState } from "react";

import type { TwoFactorNoticeKind } from "../shared/two-factor";
import { ApiRequestError, dismissTwoFactorNotices } from "./api";
import { useTwoFactorState } from "./use-two-factor-state";

const WHAT_HAPPENED: Readonly<Record<TwoFactorNoticeKind, string>> = {
  turned_on: "Two-factor sign-in was turned on for your account",
  turned_off: "Two-factor sign-in was turned off for your account",
  turned_off_by_operator:
    "Whoever runs this server turned off two-factor sign-in for your account",
  recovery_code_used: "Someone signed in to your account with a recovery code",
};

/**
 * Tells the Member, on every screen, what happened to their two-factor sign-in on
 * another device, until they dismiss it on this one.
 */
export function TwoFactorNotices({
  onSignedOut,
}: {
  onSignedOut: () => void;
}): React.JSX.Element | null {
  const { value, change } = useTwoFactorState(onSignedOut);
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newest = value?.notices[0];
  if (value === null || newest === undefined) {
    return null;
  }

  async function handleDismiss(lastSeenId: number): Promise<void> {
    setDismissing(true);
    setError(null);
    try {
      await dismissTwoFactorNotices(lastSeenId);
      change((current) => ({
        ...current,
        notices: current.notices.filter(({ id }) => id > lastSeenId),
      }));
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
      } else {
        setError("Could not dismiss this. Please try again.");
      }
    } finally {
      setDismissing(false);
    }
  }

  return (
    <div
      className="shell-alert shell-warning alert alert--warning"
      role="alert"
      data-testid="two-factor-notices"
    >
      <div>
        {value.notices.map(({ id, kind, at }) => (
          <p key={id}>
            {WHAT_HAPPENED[kind]} on{" "}
            {new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}.
          </p>
        ))}
        <p>
          If this wasn’t you, change your password and check Devices in your profile.
          {error !== null ? <strong> {error}</strong> : null}
        </p>
      </div>
      <button
        className="button button--ghost"
        type="button"
        disabled={dismissing}
        onClick={() => void handleDismiss(newest.id)}
      >
        Got it
      </button>
    </div>
  );
}
