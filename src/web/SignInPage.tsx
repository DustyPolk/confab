import { useEffect, useRef, useState } from "react";

import {
  validateSignInInput,
  type SignInFieldErrors,
  type SignInFormValues,
} from "../shared/validation";
import { ApiRequestError, signIn } from "./api";
import { FORGOT_PASSWORD_PATH, handleSpaLinkClick } from "./router";
import { withSignOutOnHold } from "./sign-out";

interface SignInPageProps {
  onAuthenticated: () => void;
  /** Whether this deployment can email a reset link. Decides which password help the page shows. */
  emailEnabled: boolean;
  onNavigate: (path: string) => void;
  /** Optional one-time status message, such as after completing a password reset. */
  notice?: string | null;
}

const EMPTY_VALUES: SignInFormValues = { email: "", password: "" };

type FieldName = keyof SignInFieldErrors;

function fieldInputId(name: FieldName): string {
  return `signin-${name}`;
}

function fieldErrorId(name: FieldName): string {
  return `signin-${name}-error`;
}

/**
 * Sign-in screen for a configured deployment: email and password with inline
 * validation, loading and error states, and redirect to the application shell
 * on success. When the server then asks for the second step, the same page asks for
 * a code and sends it with the email and password, which stay in memory only. Unconfigured deployments are routed to setup by the App boot
 * flow, and already-authenticated visitors are routed to the shell.
 */
export function SignInPage({
  onAuthenticated,
  emailEnabled,
  onNavigate,
  notice = null,
}: SignInPageProps): React.JSX.Element {
  const [values, setValues] = useState<SignInFormValues>(EMPTY_VALUES);
  const [fieldErrors, setFieldErrors] = useState<SignInFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [keepsNothing, setKeepsNothing] = useState(false);
  /** Which code the page asks for, once the password was right. */
  const [secondStep, setSecondStep] = useState<"app" | "recovery" | null>(null);
  const [code, setCode] = useState("");
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    document.title = "Sign in · Confab";
  }, []);

  function focusField(name: FieldName): void {
    formRef.current?.querySelector<HTMLInputElement>(`#${fieldInputId(name)}`)?.focus();
  }

  function askFor(next: typeof secondStep): void {
    setSecondStep(next);
    setCode("");
    setFieldErrors({});
    setFormError(null);
  }

  function handleChange(field: keyof SignInFormValues) {
    return (event: React.ChangeEvent<HTMLInputElement>): void => {
      const value = event.target.value;
      setValues((current) => ({ ...current, [field]: value }));
      setFieldErrors((current) => {
        if (current[field] === undefined) {
          return current;
        }
        const next = { ...current };
        delete next[field];
        return next;
      });
      setFormError(null);
    };
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const validation = validateSignInInput(secondStep === null ? values : { ...values, code });
    if (!validation.ok) {
      setFieldErrors(validation.fields);
      setFormError(null);
      const firstInvalid = (Object.keys(validation.fields) as FieldName[])[0];
      if (firstInvalid !== undefined) {
        focusField(firstInvalid);
      }
      return;
    }

    setSubmitting(true);
    setFieldErrors({});
    setFormError(null);
    try {
      await withSignOutOnHold(() =>
        signIn(validation.values, { keepsDeviceCopy: !keepsNothing }),
      );
      onAuthenticated();
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.code === "two_factor_required") {
          askFor("app");
          return;
        }
        if (error.code === "two_factor_wrong_code") {
          setCode("");
        }
        if (error.fields !== undefined && Object.keys(error.fields).length > 0) {
          setFieldErrors(error.fields as SignInFieldErrors);
          setFormError(null);
          const firstInvalid = (Object.keys(error.fields) as FieldName[])[0];
          if (firstInvalid !== undefined) {
            focusField(firstInvalid);
          }
          return;
        }
        if (error.code === "invalid_credentials") {
          // The password may have changed since the first step.
          askFor(null);
        }
        setFormError(error.message);
        if (error.code === "invalid_credentials") {
          focusField("password");
        }
      } else {
        setFormError("Could not sign in. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  }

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
        <header className="auth-card-header">
          <h1>{secondStep === null ? "Sign in" : "Two-factor sign-in"}</h1>
          <p className="auth-intro">
            {secondStep === null
              ? "Sign in with the email and password for your Confab account."
              : secondStep === "app"
                ? "Enter the 6-digit code from your authenticator app."
                : "Enter one of the recovery codes you saved. Each works once."}
          </p>
        </header>

        {notice !== null && secondStep === null ? (
          <p className="alert alert--success" role="status">
            {notice}
          </p>
        ) : null}

        <form
          className="setup-form"
          ref={formRef}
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

          {secondStep !== null ? (
            <div className="field" key={secondStep}>
              <label htmlFor={fieldInputId("code")}>
                {secondStep === "app" ? "Code" : "Recovery code"}
              </label>
              <input
                id={fieldInputId("code")}
                name="code"
                type="text"
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  setFieldErrors({});
                  setFormError(null);
                }}
                autoComplete={secondStep === "app" ? "one-time-code" : "off"}
                inputMode={secondStep === "app" ? "numeric" : undefined}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                readOnly={submitting}
                aria-invalid={fieldErrors.code !== undefined ? true : undefined}
                aria-describedby={fieldErrors.code !== undefined ? fieldErrorId("code") : undefined}
                autoFocus
              />
              {fieldErrors.code !== undefined ? (
                <p className="field-error" id={fieldErrorId("code")} role="alert">
                  {fieldErrors.code}
                </p>
              ) : null}
            </div>
          ) : (
            <>
              <div className="field">
                <label htmlFor={fieldInputId("email")}>Email</label>
                <input
                  id={fieldInputId("email")}
                  name="email"
                  type="email"
                  value={values.email}
                  onChange={handleChange("email")}
                  autoComplete="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={submitting}
                  aria-invalid={fieldErrors.email !== undefined ? true : undefined}
                  aria-describedby={fieldErrors.email !== undefined ? fieldErrorId("email") : undefined}
                  autoFocus
                />
                {fieldErrors.email !== undefined ? (
                  <p className="field-error" id={fieldErrorId("email")}>
                    {fieldErrors.email}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label htmlFor={fieldInputId("password")}>Password</label>
                <input
                  id={fieldInputId("password")}
                  name="password"
                  type="password"
                  value={values.password}
                  onChange={handleChange("password")}
                  autoComplete="current-password"
                  disabled={submitting}
                  aria-invalid={fieldErrors.password !== undefined ? true : undefined}
                  aria-describedby={
                    fieldErrors.password !== undefined ? fieldErrorId("password") : undefined
                  }
                />
                {fieldErrors.password !== undefined ? (
                  <p className="field-error" id={fieldErrorId("password")}>
                    {fieldErrors.password}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    name="keepsNothing"
                    checked={keepsNothing}
                    onChange={(event) => setKeepsNothing(event.target.checked)}
                    disabled={submitting}
                    aria-describedby="signin-keeps-nothing-hint"
                  />
                  <span>Don&apos;t keep Messages on this device</span>
                </label>
                <p className="field-hint" id="signin-keeps-nothing-hint">
                  Choose this on a shared computer. Confab then opens more slowly.
                </p>
              </div>
            </>
          )}

          <button className="button button--primary button--block" type="submit" disabled={submitting}>
            {submitting ? "Signing in…" : "Sign in"}
          </button>
          {secondStep !== null ? (
            <>
              <button
                className="button button--ghost button--block"
                type="button"
                disabled={submitting}
                onClick={() => askFor(secondStep === "app" ? "recovery" : "app")}
              >
                {secondStep === "app"
                  ? "Use a recovery code instead"
                  : "Use the authenticator app instead"}
              </button>
              <button
                className="button button--ghost button--block"
                type="button"
                disabled={submitting}
                onClick={() => askFor(null)}
              >
                Back
              </button>
            </>
          ) : null}
        </form>

        <p className="auth-note" data-testid="password-help">
          {secondStep !== null ? (
            "Lost both the app and your recovery codes? Only whoever runs this server can help."
          ) : emailEnabled ? (
            <a
              className="auth-link"
              href={FORGOT_PASSWORD_PATH}
              onClick={(event) => {
                handleSpaLinkClick(event, FORGOT_PASSWORD_PATH, onNavigate);
              }}
            >
              Forgot password?
            </a>
          ) : (
            "Forgot your password? Ask an Admin for a reset link."
          )}
        </p>
      </main>
    </div>
  );
}
