import { useEffect, useRef, useState } from "react";

import type { AuthSessionResponse } from "../shared/api";
import { parseInviteTokenFromFragment } from "../shared/invite-link";
import {
  validateInviteAcceptInput,
  type InviteAcceptFieldErrors,
} from "../shared/validation";
import { acceptInvite, ApiRequestError, inspectInvite } from "./api";
import { SIGN_IN_PATH } from "./router";

interface InvitePageProps {
  onAuthenticated: (session: AuthSessionResponse) => void;
}

type FormField = "handle" | "displayName" | "password";
type FormValues = Record<FormField, string>;
type FormFieldErrors = Partial<Record<FormField, string>>;

type InvitePhase =
  | { phase: "checking" }
  | { phase: "unavailable" }
  | { phase: "error"; message: string }
  | { phase: "ready"; email: string; workspaceName: string; expiresAt: string };

const EMPTY_VALUES: FormValues = { handle: "", displayName: "", password: "" };

interface FieldConfig {
  name: FormField;
  label: string;
  type?: "text" | "password";
  hint: string;
  autoComplete: string;
  placeholder?: string;
}

const FIELDS: readonly FieldConfig[] = [
  {
    name: "handle",
    label: "Handle",
    hint: "2–32 lowercase letters, digits, underscores, or hyphens. Used for @mentions and cannot be changed later.",
    autoComplete: "username",
    placeholder: "e.g. ada-lovelace",
  },
  {
    name: "displayName",
    label: "Display name",
    hint: "1–80 characters. Shown on your messages; can be changed later.",
    autoComplete: "name",
  },
  {
    name: "password",
    label: "Password",
    type: "password",
    hint: "At least 12 characters.",
    autoComplete: "new-password",
  },
];

function fieldInputId(name: FormField): string {
  return `invite-${name}`;
}

function fieldHintId(name: FormField): string {
  return `invite-${name}-hint`;
}

function fieldErrorId(name: FormField): string {
  return `invite-${name}-error`;
}

/** Reads the raw invite token from the URL fragment on first render. */
function readTokenFromLocation(): string | null {
  return parseInviteTokenFromFragment(window.location.hash);
}

/**
 * Removes the raw token from the address bar once it has been captured in
 * memory, so it does not linger in history or get copied by accident. The
 * token is never placed in a query string or path, and is sent to the API only
 * in POST bodies.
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
 * Public invite-acceptance screen. Reads the raw token from the URL fragment,
 * clears it from the address, inspects the invite, and shows the bound email
 * and Workspace name before collecting the invitee's Handle, display name,
 * and password. On success the new Member lands in the authenticated shell.
 */
export function InvitePage({ onAuthenticated }: InvitePageProps): React.JSX.Element {
  const [token, setToken] = useState<string | null>(() => readTokenFromLocation());
  const [phase, setPhase] = useState<InvitePhase>(() =>
    token === null ? { phase: "unavailable" } : { phase: "checking" },
  );
  const [inspectAttempt, setInspectAttempt] = useState(0);
  const [values, setValues] = useState<FormValues>(EMPTY_VALUES);
  const [fieldErrors, setFieldErrors] = useState<FormFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  // A fragment-only navigation (for example pasting a second invite link while
  // already on /invite) does not remount the page. Capture the new token from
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
        const result = await inspectInvite(token ?? "", controller.signal);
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
          (error.code === "invite_unavailable" || error.status === 404)
        ) {
          setPhase({ phase: "unavailable" });
          return;
        }
        setPhase({
          phase: "error",
          message:
            error instanceof Error
              ? error.message
              : "Could not check this invite. Please try again.",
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
      document.title = `Join ${phase.workspaceName} · Team Chat`;
    } else if (phase.phase === "unavailable") {
      document.title = "Invite unavailable · Team Chat";
    } else {
      document.title = "Invite · Team Chat";
    }
  }, [phase]);

  function focusField(name: FormField): void {
    formRef.current?.querySelector<HTMLInputElement>(`#${fieldInputId(name)}`)?.focus();
  }

  function handleChange(field: FormField) {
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
    if (submitting || token === null || phase.phase !== "ready") {
      return;
    }

    const validation = validateInviteAcceptInput({ token, ...values });
    if (!validation.ok) {
      const nextFieldErrors: FormFieldErrors = {};
      for (const field of ["handle", "displayName", "password"] as const) {
        const message = validation.fields[field as keyof InviteAcceptFieldErrors];
        if (message !== undefined) {
          nextFieldErrors[field] = message;
        }
      }
      setFieldErrors(nextFieldErrors);
      setFormError(validation.fields.email ?? validation.fields.token ?? null);
      const firstInvalid = (["handle", "displayName", "password"] as const).find(
        (field) => nextFieldErrors[field] !== undefined,
      );
      if (firstInvalid !== undefined) {
        focusField(firstInvalid);
      }
      return;
    }

    setSubmitting(true);
    setFieldErrors({});
    setFormError(null);
    try {
      const session = await acceptInvite(validation.values);
      onAuthenticated(session);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.code === "invite_unavailable" || error.status === 404) {
          setPhase({ phase: "unavailable" });
          return;
        }
        if (error.fields !== undefined && Object.keys(error.fields).length > 0) {
          const nextFieldErrors: FormFieldErrors = {};
          let otherError: string | null = null;
          for (const [key, message] of Object.entries(error.fields)) {
            if (key === "handle" || key === "displayName" || key === "password") {
              nextFieldErrors[key] = message;
            } else if (otherError === null) {
              otherError = message;
            }
          }
          setFieldErrors(nextFieldErrors);
          setFormError(
            otherError ??
              (Object.keys(nextFieldErrors).length === 0 ? error.message : null),
          );
          const firstInvalid = (["handle", "displayName", "password"] as const).find(
            (field) => nextFieldErrors[field] !== undefined,
          );
          if (firstInvalid !== undefined) {
            focusField(firstInvalid);
          }
          return;
        }
        setFormError(error.message);
      } else {
        setFormError("Could not accept this invite. Please try again.");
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
        <span className="brand-name">Team Chat</span>
      </div>

      <main className="auth-card">
        {phase.phase === "checking" ? (
          <header className="auth-card-header">
            <p className="eyebrow">Invitation</p>
            <h1>Checking invite…</h1>
            <p className="auth-intro" role="status">
              Confirming your invitation and Workspace.
            </p>
          </header>
        ) : null}

        {phase.phase === "unavailable" ? (
          <>
            <header className="auth-card-header">
              <p className="eyebrow">Invitation</p>
              <h1>Invite unavailable</h1>
              <p className="auth-intro">
                This invite link is invalid, has already been used, was revoked, or has expired.
                Ask an Admin for a new invite.
              </p>
              <p className="auth-note">
                Invite links are single-use, bound to one email, and expire after 7 days.
              </p>
            </header>
            <div className="form-actions">
              <a className="button button--ghost" href={SIGN_IN_PATH}>
                Go to sign in
              </a>
            </div>
          </>
        ) : null}

        {phase.phase === "error" ? (
          <>
            <header className="auth-card-header">
              <p className="eyebrow">Invitation</p>
              <h1>Could not check invite</h1>
              <p className="auth-intro">
                We could not confirm this invitation right now. Check your connection and try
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
              <a className="button button--ghost" href={SIGN_IN_PATH}>
                Go to sign in
              </a>
            </div>
          </>
        ) : null}

        {phase.phase === "ready" ? (
          <>
            <header className="auth-card-header">
              <p className="eyebrow">Invitation</p>
              <h1>Join {phase.workspaceName}</h1>
              <p className="auth-intro">
                You&apos;ve been invited to join {phase.workspaceName}. Create your account with
                the email address below.
              </p>
            </header>

            <dl className="invite-facts">
              <div>
                <dt>Workspace</dt>
                <dd>{phase.workspaceName}</dd>
              </div>
              <div>
                <dt>Email</dt>
                <dd data-testid="invite-bound-email">{phase.email}</dd>
              </div>
            </dl>
            <p className="auth-note">
              Your email is fixed by the invite. Choose a Handle, display name, and password;
              your Handle cannot be changed later.
            </p>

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

              {FIELDS.map((field) => {
                const error = fieldErrors[field.name];
                const describedBy = [
                  fieldHintId(field.name),
                  error !== undefined ? fieldErrorId(field.name) : null,
                ]
                  .filter((value): value is string => value !== null)
                  .join(" ");
                return (
                  <div className="field" key={field.name}>
                    <label htmlFor={fieldInputId(field.name)}>{field.label}</label>
                    <input
                      id={fieldInputId(field.name)}
                      name={field.name}
                      type={field.type ?? "text"}
                      value={values[field.name]}
                      onChange={handleChange(field.name)}
                      autoComplete={field.autoComplete}
                      autoCapitalize={field.name === "handle" ? "none" : "sentences"}
                      spellCheck={field.name !== "handle"}
                      placeholder={field.placeholder}
                      disabled={submitting}
                      aria-invalid={error !== undefined ? true : undefined}
                      aria-describedby={describedBy}
                      autoFocus={field.name === "handle"}
                    />
                    <p className="field-hint" id={fieldHintId(field.name)}>
                      {field.hint}
                    </p>
                    {error !== undefined ? (
                      <p className="field-error" id={fieldErrorId(field.name)}>
                        {error}
                      </p>
                    ) : null}
                  </div>
                );
              })}

              <button
                className="button button--primary button--block"
                type="submit"
                disabled={submitting}
              >
                {submitting ? "Joining…" : "Accept invite"}
              </button>
            </form>
          </>
        ) : null}
      </main>

      <p className="auth-footer">Team Chat · Self-hosted on workerd</p>
    </div>
  );
}
