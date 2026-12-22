import { useCallback, useEffect, useState } from "react";

import type { AdminResetNotice, AdminResetNoticeResponse, AuthSessionResponse } from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";
import { ApiRequestError, cancelAdminReset, fetchAdminResetNotice } from "./api";
import { useLiveResource } from "./use-live-resource";
import { useUserIdentity } from "./user-identity";

const applyEvent = (
  value: AdminResetNoticeResponse,
  event: RealtimeEvent,
): AdminResetNoticeResponse => (event.type === "admin-reset.updated" ? event.payload : value);

/** Sessions whose own notice was shown already. It is old when the screen opens on one again. */
const shownFrom = new WeakSet<AuthSessionResponse>();

const onAccessLost = async (): Promise<void> => {};

/**
 * Warns the Member, on every screen, that an Admin made a password reset link
 * for them, until it is used, cancelled, or expired. It cannot be dismissed:
 * whoever holds the link can take over the account.
 */
export function AdminResetWarning({
  session,
  onSignedOut,
}: {
  session: AuthSessionResponse;
  onSignedOut: () => void;
}): React.JSX.Element | null {
  // The session that opened Confab brought the notice along. Later loads request it.
  const [load] = useState(() => async (signal: AbortSignal): Promise<AdminResetNoticeResponse> => {
    if (session.adminReset === undefined || shownFrom.has(session)) {
      return fetchAdminResetNotice(signal);
    }
    shownFrom.add(session);
    return { reset: session.adminReset };
  });
  const { value, change } = useLiveResource(
    load,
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
    <PendingReset key={reset.id} reset={reset} onEnded={clear} onSignedOut={onSignedOut} />
  );
}

function PendingReset({
  reset,
  onEnded,
  onSignedOut,
}: {
  reset: AdminResetNotice;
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
      className="shell-alert admin-reset-warning alert alert--warning"
      role="alert"
      data-testid="admin-reset-warning"
    >
      <p>
        {resolveDisplayName(reset.createdBy)} (@{reset.createdBy.handle}) made a password reset link
        for your account on {madeAt}. Whoever has it can sign in as you. If you didn’t ask for it,
        cancel it.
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
