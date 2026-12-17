import { useEffect, useRef, useState } from "react";

import { parseResetTokenFromFragment } from "../shared/reset-link";
import { validatePasswordResetAcceptInput } from "../shared/validation";
import { acceptPasswordReset, ApiRequestError, inspectPasswordReset } from "./api";
import { HOME_PATH, SIGN_IN_PATH } from "./router";

interface ResetPageProps {
  /** True when the visitor arrived with an active session; used only for links. */
  signedIn: boolean;
  /** Called after a successful reset so the app can send the User to sign-in. */
  onResetComplete: () => void;
}

type ResetPhase =
  | { phase: "checking" }
  | { phase: "unavailable" }
  | { phase: "error"; message: string }
  | { phase: "ready"; email: string; workspaceName: string; expiresAt: string };

/** Reads the raw reset token from the URL fragment on first render. */
function readTokenFromLocation(): string | null {
  return parseResetTokenFromFragment(window.location.hash);
}

/**
 * Removes the raw token from the address bar once it has been captured in
 * memory, so it does not linger in history. The token is never placed in a
 * query string or path, and is sent to the API only in POST bodies.
 */
function clearFragmentFromAddress(): void {
  if (window.location.hash !== "") {
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    );
  }
}

/**
 * Public password-reset screen. Reads the raw token from the URL fragment,
 * clears it from the address, inspects the reset link, and collects a new
 * password. Used, revoked, expired, and forged links all show one generic
 * unavailable state. On success the User is sent to sign-in with the new
 * password; all of their existing sessions have been revoked.
 */
export function ResetPage({ signedIn, onResetComplete }: ResetPageProps): React.JSX.Element {
  const [token, setToken] = useState<string | null>(() => readTokenFromLocation());
  const [phase, setPhase] = useState<ResetPhase>(() =>
    token === null ? { phase: "unavailable" } : { phase: "checking" },
  );
  const [inspectAttempt, setInspectAttempt] = useState(0);
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  // A fragment-only navigation (for example pasting a second reset link while
  // already on /reset) does not remount the page. Capture the new token from
  // the hashchange, clear it from the address, and re-inspect.
  useEffect(() => {
    const onHashChange = (): void => {
      const nextToken = readTokenFromLocation();
      clearFragmentFromAddress();
      if (nextToken !== null) {
        setPhase({ phase: "checking" });
      }
      setToken(nextToken);
      setInspectAttempt((attempt) => attempt + 1);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
    };
  }, []);

  useEffect(() => {
    clearFragmentFromAddress();
    if (token === null) {
      setPhase({ phase: "unavailable" });
      return;
    }
    const controller = new AbortController();
    setPhase({ phase: "checking" });

    async function inspect(): Promise<void> {
      try {
        const result = await inspectPasswordReset(token ?? "", controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setPhase({
          phase: "ready",
          email: result.email,
          workspaceName: result.workspaceName,
          expiresAt: result.expiresAt,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (
          error instanceof ApiRequestError &&
          (error.code === "password_reset_unavailable" || error.status === 404)
        ) {
          setPhase({ phase: "unavailable" });
          return;
        }
        setPhase({
          phase: "error",
          message:
            error instanceof Error
              ? error.message
              : "Could not check this reset link. Please try again.",
        });
      }
    }

    void inspect();
    return () => {
      controller.abort();
    };
  }, [token, inspectAttempt]);

  useEffect(() => {
    if (phase.phase === "ready") {
      document.title = `Reset password · ${phase.workspaceName} · Team Chat`;
    } else if (phase.phase === "unavailable") {
      document.title = "Reset link unavailable · Team Chat";
    } else {
      document.title = "Reset password · Team Chat";
    }
  }, [phase]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting || token === null || phase.phase !== "ready") {
      return;
    }
    const validation = validatePasswordResetAcceptInput({ token, password });
    if (!validation.ok) {
      setPasswordError(validation.fields.password ?? null);
      setFormError(
        validation.fields.email ??
          validation.fields.handle ??
          validation.fields.displayName ??
          validation.fields.token ??
          null,
      );
      if (validation.fields.password !== undefined) {
        passwordRef.current?.focus();
      }
      return;
    }

    setSubmitting(true);
    setPasswordError(null);
    setFormError(null);
    try {
      await acceptPasswordReset(validation.values);
      onResetComplete();
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.code === "password_reset_unavailable" || error.status === 404) {
          setPhase({ phase: "unavailable" });
          return;
        }
        if (error.fields?.password !== undefined) {
          setPasswordError(error.fields.password);
          passwordRef.current?.focus();
          return;
        }
        setFormError(error.message);
      } else {
        setFormError("Could not reset your password. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  const fallbackHref = signedIn ? HOME_PATH : SIGN_IN_PATH;
  const fallbackLabel = signedIn ? "Back to Team Chat" : "Go to sign in";

  return (
    <div className="auth-layout">
      <div className="auth-brand" aria-hidden="true">
        <span className="brand-mark">
          <svg viewBox="0 0 32 32" role="presentation" focusable="false">
            <path
              d="M6 8.5A3.5 3.5 0 0 1 9.5 5h13A3.5 3.5 0 0 1 26 8.5v9a3.5 3.5 0 0 1-3.5 3.5H15l-6.2 4.7a.75.75 0 0 1-1.2-.6V21.2A3.5 3.5 0 0 1 6 17.5v-9Z"
              fill="currentColor"
            />
          </svg>
        </span>
        <span className="brand-name">Team Chat</span>
      </div>

      <main className="auth-card">
        {phase.phase === "checking" ? (
          <header className="auth-card-header">
            <p className="eyebrow">Password reset</p>
            <h1>Checking reset link…</h1>
            <p className="auth-intro" role="status">
              Confirming your reset link and Workspace.
            </p>
          </header>
        ) : null}

        {phase.phase === "unavailable" ? (
          <>
            <header className="auth-card-header">
              <p className="eyebrow">Password reset</p>
              <h1>Reset link unavailable</h1>
              <p className="auth-intro">
                This password reset link is invalid, has already been used, was revoked, or has
                expired. Ask an Admin for a new reset link.
              </p>
              <p className="auth-note">
                Reset links are single-use and expire after 7 days. Resetting a password also signs
                out all of your sessions.
              </p>
            </header>
            <div className="form-actions">
              <a className="button button--ghost" href={fallbackHref}>
                {fallbackLabel}
              </a>
            </div>
          </>
        ) : null}

        {phase.phase === "error" ? (
          <>
            <header className="auth-card-header">
              <p className="eyebrow">Password reset</p>
              <h1>Could not check reset link</h1>
              <p className="auth-intro">
                We could not confirm this reset link right now. Check your connection and try
                again.
              </p>
            </header>
            <div className="alert alert--error" role="alert">
              {phase.message}
            </div>
            <div className="form-actions">
              <button
                className="button button--primary"
                type="button"
                onClick={() => setInspectAttempt((attempt) => attempt + 1)}
              >
                Try again
              </button>
              <a className="button button--ghost" href={fallbackHref}>
                {fallbackLabel}
              </a>
            </div>
          </>
        ) : null}

        {phase.phase === "ready" ? (
          <>
            <header className="auth-card-header">
              <p className="eyebrow">Password reset</p>
              <h1>Reset your password</h1>
              <p className="auth-intro">
                Choose a new password for {phase.email} in {phase.workspaceName}. All of your current
                sessions will be signed out.
              </p>
            </header>

            <dl className="invite-facts">
              <div>
                <dt>Workspace</dt>
                <dd>{phase.workspaceName}</dd>
              </div>
              <div>
                <dt>Email</dt>
                <dd data-testid="reset-bound-email">{phase.email}</dd>
              </div>
            </dl>
            <p className="auth-note">
              Your email and Handle stay the same. After resetting, sign in again with your new
              password.
            </p>

            <form
              className="setup-form"
              noValidate
              aria-busy={submitting}
              onSubmit={(event) => {
                void handleSubmit(event);
              }}
            >
              {formError !== null ? (
                <div className="alert alert--error" role="alert">
                  {formError}
                </div>
              ) : null}

              <div className="field">
                <label htmlFor="reset-password">New password</label>
                <input
                  ref={passwordRef}
                  id="reset-password"
                  name="password"
                  type="password"
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    setPasswordError(null);
                    setFormError(null);
                  }}
                  autoComplete="new-password"
                  disabled={submitting}
                  aria-invalid={passwordError !== null ? true : undefined}
                  aria-describedby={
                    passwordError !== null ? "reset-password-error" : "reset-password-hint"
                  }
                  autoFocus
                />
                <p className="field-hint" id="reset-password-hint">
                  At least 12 characters.
                </p>
                {passwordError !== null ? (
                  <p className="field-error" id="reset-password-error">
                    {passwordError}
                  </p>
                ) : null}
              </div>

              <button
                className="button button--primary button--block"
                type="submit"
                disabled={submitting}
              >
                {submitting ? "Updating password…" : "Set new password"}
              </button>
            </form>
          </>
        ) : null}
      </main>

      <p className="auth-footer">Team Chat · Self-hosted on workerd</p>
    </div>
  );
}
