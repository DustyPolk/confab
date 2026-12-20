import { useEffect, useRef, useState } from "react";

import { validateEmail } from "../shared/validation";
import { ApiRequestError, requestPasswordReset } from "./api";
import { SIGN_IN_PATH, handleSpaLinkClick } from "./router";

interface ForgotPasswordPageProps {
  onNavigate: (path: string) => void;
}

/**
 * "Forgot your password?" for a deployment with email on. The page learns
 * nothing about the address: every accepted request ends in the same
 * confirmation, whether or not the address belongs to a Member and whether or
 * not a mail could be sent. The only other outcomes are about the visitor
 * themself (too many requests from this connection, or no connection).
 */
export function ForgotPasswordPage({ onNavigate }: ForgotPasswordPageProps): React.JSX.Element {
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmationRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    document.title = "Forgot password · Confab";
  }, []);

  useEffect(() => {
    if (sent) {
      confirmationRef.current?.focus();
    }
  }, [sent]);

  // A failed request leaves the visitor where they typed, with the error read out.
  useEffect(() => {
    if (formError !== null) {
      inputRef.current?.focus();
    }
  }, [formError]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const validation = validateEmail(email);
    if (!validation.ok) {
      setEmailError(validation.message);
      setFormError(null);
      inputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setEmailError(null);
    setFormError(null);
    try {
      await requestPasswordReset(validation.value);
      setSent(true);
    } catch (error) {
      setFormError(
        error instanceof ApiRequestError
          ? error.message
          : "Could not send the request. Please try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const signInLink = (className: string, label: string): React.JSX.Element => (
    <a
      className={className}
      href={SIGN_IN_PATH}
      onClick={(event) => {
        handleSpaLinkClick(event, SIGN_IN_PATH, onNavigate);
      }}
    >
      {label}
    </a>
  );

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
        <span className="brand-name">Confab</span>
      </div>

      <main className="auth-card auth-card--narrow">
        {sent ? (
          <>
            <header className="auth-card-header">
              <p className="eyebrow">Password reset</p>
              <h1 ref={confirmationRef} tabIndex={-1}>
                Check your email
              </h1>
              <p className="auth-intro" role="status">
                If that address belongs to a Member of this Workspace, we have sent a link to
                choose a new password. The link works once and expires in 1 hour.
              </p>
              <p className="auth-note">
                Nothing yet? Look in your spam folder, then try again in a few minutes. Confab
                never says whether an address has an account.
              </p>
            </header>
            <div className="form-actions">
              {signInLink("button button--primary", "Back to sign in")}
              <button
                className="button button--ghost"
                type="button"
                onClick={() => {
                  setSent(false);
                  setEmail("");
                  window.setTimeout(() => inputRef.current?.focus(), 0);
                }}
              >
                Use a different address
              </button>
            </div>
          </>
        ) : (
          <>
            <header className="auth-card-header">
              <p className="eyebrow">Password reset</p>
              <h1>Forgot your password?</h1>
              <p className="auth-intro">
                Enter the email address you use for Confab. If it belongs to a Member, we will
                email you a link to choose a new password.
              </p>
            </header>

            <form
              className="setup-form"
              noValidate
              aria-busy={submitting}
              onSubmit={(event) => {
                void handleSubmit(event);
              }}
            >
              {/* The live region stays in the page so screen readers announce each new error. */}
              <div role="alert">
                {formError !== null ? (
                  <div className="alert alert--error" id="forgot-form-error">
                    {formError}
                  </div>
                ) : null}
              </div>

              <div className="field">
                <label htmlFor="forgot-email">Email</label>
                <input
                  ref={inputRef}
                  id="forgot-email"
                  name="email"
                  type="email"
                  value={email}
                  onChange={(event) => {
                    setEmail(event.target.value);
                    setEmailError(null);
                    setFormError(null);
                  }}
                  autoComplete="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  readOnly={submitting}
                  aria-invalid={emailError !== null ? true : undefined}
                  aria-describedby={
                    emailError !== null
                      ? "forgot-email-error"
                      : formError !== null
                        ? "forgot-form-error"
                        : undefined
                  }
                  autoFocus
                />
                {emailError !== null ? (
                  <p className="field-error" id="forgot-email-error">
                    {emailError}
                  </p>
                ) : null}
              </div>

              <button
                className="button button--primary button--block"
                type="submit"
                disabled={submitting}
              >
                {submitting ? "Sending…" : "Send reset link"}
              </button>
            </form>
            <p className="auth-note">{signInLink("auth-link", "Back to sign in")}</p>
          </>
        )}
      </main>

      <p className="auth-footer">Confab</p>
    </div>
  );
}
