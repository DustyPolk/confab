/** Everyone's bots, on the Admin Members page. Absent while there are none. */
import { useCallback, useEffect, useState } from "react";

import type { Bot } from "../shared/bots";
import { ApiRequestError } from "./api";
import { fetchAdminBots, stopBotAsAdmin } from "./bots-api";
import { useUserIdentity } from "./user-identity";

export function AdminBotsSection({
  deactivatedCount,
  onSignedOut,
}: {
  /** Deactivating a Member stops their bots, so the list is read again when this changes. */
  deactivatedCount: number;
  onSignedOut: () => void;
}): React.JSX.Element | null {
  const { resolveDisplayName } = useUserIdentity();
  const [bots, setBots] = useState<Bot[] | null>(null);
  const [askingId, setAskingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        const loaded = await fetchAdminBots(signal);
        if (signal?.aborted !== true) {
          setBots(loaded.bots);
        }
      } catch (cause) {
        if (signal?.aborted !== true) {
          reportError(cause, "Could not load the bots. Please try again.");
        }
      }
    },
    [reportError],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, deactivatedCount]);

  async function stop(botId: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await stopBotAsAdmin(botId);
      setBots((current) => current?.filter(({ id }) => id !== botId) ?? null);
    } catch (cause) {
      // Its maker stopped it meanwhile, which is what was asked for.
      if (cause instanceof ApiRequestError && cause.status === 404) {
        await load();
      } else {
        reportError(cause, "Could not stop the bot. Please try again.");
      }
    } finally {
      setAskingId(null);
      setBusy(false);
    }
  }

  if (error === null && (bots === null || bots.length === 0)) {
    return null;
  }

  return (
    <section className="admin-section" aria-labelledby="admin-bots-heading">
      <h3 id="admin-bots-heading">Bots</h3>
      <p className="muted">
        Programs that Members made to take part in Channels. Stopping one is final.
      </p>
      {error !== null ? (
        <div className="invite-list-state">
          <div className="alert alert--error" role="alert">
            {error}
          </div>
          <button className="button button--ghost" type="button" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : null}
      <ul className="webhook-list" aria-label="Bots">
        {(bots ?? []).map((bot) => {
          const name = resolveDisplayName(bot);
          return (
            <li key={bot.id} className="webhook-row">
              <div className="webhook-copy">
                <strong>{name}</strong>
                <span className="muted">
                  @{bot.handle} · made by {resolveDisplayName(bot.createdBy)}
                </span>
              </div>
              {askingId === bot.id ? (
                <>
                  <p className="webhook-question">
                    Stop it? This is final. Its handle can&apos;t be used again, and its messages
                    stay.
                  </p>
                  <div className="webhook-actions">
                    <button
                      type="button"
                      className="button button--ghost"
                      autoFocus
                      disabled={busy}
                      onClick={() => setAskingId(null)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="button button--danger"
                      disabled={busy}
                      onClick={() => void stop(bot.id)}
                    >
                      Stop bot
                    </button>
                  </div>
                </>
              ) : (
                <div className="webhook-actions">
                  <button
                    type="button"
                    className="button button--ghost"
                    aria-label={`Stop ${name}`}
                    disabled={busy}
                    onClick={() => setAskingId(bot.id)}
                  >
                    Stop
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
