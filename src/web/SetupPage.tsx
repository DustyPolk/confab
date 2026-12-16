import { useEffect, useRef, useState } from "react";

import type { AuthSessionResponse } from "../shared/api";
import {
  validateSetupInput,
  type SetupFieldErrors,
  type SetupFormValues,
} from "../shared/validation";
import { ApiRequestError, submitSetup } from "./api";

interface SetupPageProps {
  onAuthenticated: (session: AuthSessionResponse) => void;
  /** Called when the server reports setup is already closed (for example after a restart or another tab). */
  onSetupClosed: () => void;
}

const EMPTY_VALUES: SetupFormValues = {
  setupToken: "",
  workspaceName: "",
  email: "",
  handle: "",
  displayName: "",
  password: "",
};

type FieldName = keyof SetupFormValues;

interface FieldConfig {
  name: FieldName;
  label: string;
  type?: "text" | "email" | "password";
  hint?: string;
  autoComplete?: string;
  autoCapitalize?: "none" | "off";
  spellCheck?: boolean;
  placeholder?: string;
}

const FIELDS: readonly FieldConfig[] = [
  {
    name: "setupToken",
    label: "Setup token",
    hint: "Paste the one-time token printed in the server startup logs. It looks like setup_…",
    autoComplete: "off",
    autoCapitalize: "none",
    spellCheck: false,
    placeholder: "setup_…",
  },
  {
    name: "workspaceName",
    label: "Workspace name",
    hint: "1-80 characters. Shown across the app for everyone.",
    autoComplete: "organization",
  },
  {
    name: "email",
    label: "Email",
    type: "email",
    hint: "Used to sign in. Only you and Admins can see your email.",
    autoComplete: "email",
    autoCapitalize: "none",
    spellCheck: false,
  },
  {
    name: "handle",
    label: "Handle",
    hint: "2-32 lowercase letters, digits, underscores, or hyphens. Used for @mentions and cannot be changed later.",
    autoComplete: "username",
    autoCapitalize: "none",
    spellCheck: false,
    placeholder: "e.g. ada-lovelace",
  },
  {
    name: "displayName",
    label: "Display name",
    hint: "1-80 characters. Shown on your messages; can be changed later.",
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

function fieldErrorId(name: FieldName): string {
  return `setup-${name}-error`;
}

function fieldHintId(name: FieldName): string {
  return `setup-${name}-hint`;
}

function fieldInputId(name: FieldName): string {
  return `setup-${name}`;
}

export function SetupPage({ onAuthenticated, onSetupClosed }: SetupPageProps): React.JSX.Element {
  const [values, setValues] = useState<SetupFormValues>(EMPTY_VALUES);
  const [fieldErrors, setFieldErrors] = useState<SetupFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    document.title = "Set up your Workspace · Team Chat";
  }, []);

  function focusField(name: FieldName): void {
    formRef.current?.querySelector<HTMLInputElement>(`#${fieldInputId(name)}`)?.focus();
  }

  function handleChange(field: FieldName) {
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

    const validation = validateSetupInput(values);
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
      const session = await submitSetup(validation.values);
      onAuthenticated(session);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.code === "setup_already_completed") {
          onSetupClosed();
          return;
        }
        if (error.fields !== undefined && Object.keys(error.fields).length > 0) {
          setFieldErrors(error.fields as SetupFieldErrors);
          setFormError(null);
          return;
        }
        setFormError(error.message);
        if (error.code === "invalid_setup_token") {
          focusField("setupToken");
        }
      } else {
        setFormError("Could not create the Workspace. Please try again.");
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
        <header className="auth-card-header">
          <p className="eyebrow">First-run setup</p>
          <h1>Set up your Workspace</h1>
          <p className="auth-intro">
            Create the Workspace and its first Admin. Copy the one-time setup token from the
            server's startup logs — it is printed on the <code>first-run setup required</code> log
            line alongside the setup URL.
          </p>
          <p className="auth-note">
            The token rotates on every restart until setup is complete. This page closes permanently
            once the Workspace exists.
          </p>
        </header>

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
              field.hint !== undefined ? fieldHintId(field.name) : null,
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
                  autoComplete={field.autoComplete ?? "off"}
                  autoCapitalize={field.autoCapitalize ?? "sentences"}
                  spellCheck={field.spellCheck ?? true}
                  placeholder={field.placeholder}
                  disabled={submitting}
                  aria-invalid={error !== undefined ? true : undefined}
                  aria-describedby={describedBy.length > 0 ? describedBy : undefined}
                  autoFocus={field.name === "setupToken"}
                />
                {field.hint !== undefined ? (
                  <p className="field-hint" id={fieldHintId(field.name)}>
                    {field.hint}
                  </p>
                ) : null}
                {error !== undefined ? (
                  <p className="field-error" id={fieldErrorId(field.name)}>
                    {error}
                  </p>
                ) : null}
              </div>
            );
          })}

          <button className="button button--primary button--block" type="submit" disabled={submitting}>
            {submitting ? "Creating Workspace…" : "Create Workspace"}
          </button>
        </form>
      </main>

      <p className="auth-footer">Team Chat · Self-hosted on workerd</p>
    </div>
  );
}
