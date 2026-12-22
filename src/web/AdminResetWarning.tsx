import { useCallback, useEffect, useState } from "react";

import type { AdminResetNotice, AdminResetNoticeResponse } from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";
import { ApiRequestError, cancelAdminReset, fetchAdminResetNotice } from "./api";
import { useLiveResource } from "./use-live-resource";
import { useUserIdentity } from "./user-identity";

const applyEvent = (
  value: AdminResetNoticeResponse,
  event: RealtimeEvent,
): AdminResetNoticeResponse => (event.type === "admin-reset.updated" ? event.payload : value);

const onAccessLost = async (): Promise<void> => {};

/**
 * Warns the Member, on every screen, that an Admin made a password reset link
 * for them, until it is used, cancelled, or expired. It cannot be dismissed:
 * whoever holds the link can take over the account.
 */
export function AdminResetWarning({
  emailEnabled,
  onSignedOut,
}: {
  emailEnabled: boolean;
  onSignedOut: () => void;
}): React.JSX.Element | null {
  const { value, change } = useLiveResource(
    fetchAdminResetNotice,
    applyEvent,
    { onSignedOut, onAccessLost },
    { keepContent: true },
  );
  const reset = value?.reset ?? null;
  const clear = useCallback(
    (resetId: string): void =>
      change((current) => (current.reset?.id === resetId ? { reset: null } : current)),
    [change],
  );
  return reset === null ? null : (
    <PendingReset
      key={reset.id}
      reset={reset}
      emailEnabled={emailEnabled}
      onEnded={clear}
      onSignedOut={onSignedOut}
    />
  );
}

function PendingReset({
  reset,
  emailEnabled,
  onEnded,
  onSignedOut,
}: {
  reset: AdminResetNotice;
  emailEnabled: boolean;
  onEnded: (resetId: string) => void;
  onSignedOut: () => void;
}): React.JSX.Element {
  const { resolveDisplayName } = useUserIdentity();
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(
      () => onEnded(reset.id),
      Math.max(0, Date.parse(reset.expiresAt) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [reset, onEnded]);

  async function handleCancel(): Promise<void> {
    setCancelling(true);
    setError(null);
    try {
      await cancelAdminReset(reset.id);
      onEnded(reset.id);
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
      } else if (caught instanceof ApiRequestError && caught.status === 404) {
        onEnded(reset.id);
      } else {
        setError(
          caught instanceof ApiRequestError
            ? caught.message
            : "Could not cancel the link. Please try again.",
        );
        setCancelling(false);
      }
    }
  }

  const madeAt = new Date(reset.createdAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return (
    <div
      className="shell-alert shell-warning alert alert--warning"
      role="alert"
      data-testid="admin-reset-warning"
    >
      <p>
        {resolveDisplayName(reset.createdBy)} (@{reset.createdBy.handle}) made a password reset link
        for your account on {madeAt}.{" "}
        {emailEnabled
          ? "New links are sent only to your email address, but an older one may have been shown to an Admin. Whoever opens it can choose a new password for you."
          : "Whoever has it can sign in as you."}{" "}
        If you didn’t ask for it, cancel it.
        {error !== null ? <strong> {error}</strong> : null}
      </p>
      <button
        className="button button--ghost"
        type="button"
        disabled={cancelling}
        onClick={() => void handleCancel()}
      >
        {cancelling ? "Cancelling…" : "Cancel link"}
      </button>
    </div>
  );
}
