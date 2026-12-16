import { useEffect, useState } from "react";

import { fetchHealth, type HealthChecks, type HealthResponse } from "./health";

type LoadState =
  | { phase: "loading" }
  | { phase: "ready"; health: HealthResponse }
  | { phase: "error"; message: string };

const CHECK_LABELS: ReadonlyArray<{ key: keyof HealthChecks; label: string }> = [
  { key: "worker", label: "Worker" },
  { key: "workspace", label: "Workspace" },
  { key: "storage", label: "Storage" },
];

function ServiceStatus(): React.JSX.Element {
  const [state, setState] = useState<LoadState>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ phase: "loading" });

    fetchHealth(controller.signal)
      .then((health) => {
        if (!controller.signal.aborted) {
          setState({ phase: "ready", health });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setState({
          phase: "error",
          message: error instanceof Error ? error.message : "The health check failed.",
        });
      });

    return () => {
      controller.abort();
    };
  }, [attempt]);

  const statusText =
    state.phase === "loading"
      ? "Checking service status…"
      : state.phase === "ready"
        ? "All systems operational"
        : "Service unavailable";

  return (
    <section className="card status-card" aria-labelledby="status-heading">
      <div className="card-heading">
        <h2 id="status-heading">Service status</h2>
        <span className={`status-pill status-pill--${state.phase}`}>
          <span className="status-dot" aria-hidden="true" />
          {state.phase === "loading" ? "Checking" : state.phase === "ready" ? "Online" : "Offline"}
        </span>
      </div>

      <p className="status-text" role="status" aria-live="polite" data-testid="health-status">
        {statusText}
      </p>

      {state.phase === "ready" ? (
        <ul className="checks" aria-label="Service checks" data-testid="health-checks">
          {CHECK_LABELS.map(({ key, label }) => {
            const status = state.health.checks[key];
            return (
              <li className="check" key={key}>
                <span className="check-label">{label}</span>
                <span className={`check-value check-value--${status}`}>
                  {status === "ok" ? "Operational" : "Unavailable"}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}

      {state.phase === "error" ? (
        <div className="status-error">
          <p className="error-detail">{state.message}</p>
          <button className="button" type="button" onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </button>
        </div>
      ) : null}
    </section>
  );
}

export function App(): React.JSX.Element {
  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" role="presentation" focusable="false">
              <path
                d="M6 8.5A3.5 3.5 0 0 1 9.5 5h13A3.5 3.5 0 0 1 26 8.5v9a3.5 3.5 0 0 1-3.5 3.5H15l-6.2 4.7a.75.75 0 0 1-1.2-.6V21.2A3.5 3.5 0 0 1 6 17.5v-9Z"
                fill="currentColor"
              />
            </svg>
          </span>
          <div className="brand-copy">
            <h1>Team Chat</h1>
            <p className="tagline">Self-hosted team chat for your team.</p>
          </div>
        </div>
      </header>

      <main className="app-main">
        <ServiceStatus />

        <section className="card about-card" aria-labelledby="about-heading">
          <h2 id="about-heading">Walkthrough</h2>
          <p>
            This deployment is running its walking skeleton: workerd serves this single-page app and the
            API, and the Workspace Durable Object owns workspace state in SQLite.
          </p>
          <p className="muted">
            First-run setup, sign-in, Channels, and Messages arrive in the next milestones.
          </p>
        </section>
      </main>

      <footer className="app-footer">
        <p>Team Chat · Self-hosted on workerd</p>
      </footer>
    </div>
  );
}
