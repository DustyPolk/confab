import { useEffect, useMemo, useRef, useState } from "react";

import type { AuthSessionResponse } from "../shared/api";
import {
  authenticatorLink,
  inGroupsOfFour,
  parseSecondStepCode,
  type TwoFactorState,
} from "../shared/two-factor";
import { ApiRequestError, confirmTwoFactor, startTwoFactor, turnOffTwoFactor } from "./api";
import { copyToClipboard } from "./context-menu/menu-clipboard";
import { qrCode } from "./qr-code";
import { isTouchPrimary } from "./touch";
import { useTwoFactorState } from "./use-two-factor-state";

export interface TwoFactorSettingsProps {
  session: AuthSessionResponse;
  onSignedOut: () => void;
  /** While true, a stray click or Escape must not close the dialog: the codes show only once. */
  onHoldOpen: (hold: boolean) => void;
}

type Step =
  | { kind: "idle" }
  | { kind: "setup"; secret: string }
  | { kind: "codes"; recoveryCodes: readonly string[] };

type FieldErrors = { password?: string; code?: string };

/** Turning two-factor sign-in on and off, in the profile dialog's Password tab. */
export default function TwoFactorSettings({
  session,
  onSignedOut,
  onHoldOpen,
}: TwoFactorSettingsProps): React.JSX.Element {
  const { value: state, error: loadError, retry, refresh } = useTwoFactorState(onSignedOut);
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const showsCodes = step.kind === "codes";
  useEffect(() => {
    onHoldOpen(showsCodes);
    return () => onHoldOpen(false);
  }, [showsCodes, onHoldOpen]);

  const shownStep = useRef(step.kind);
  useEffect(() => {
    if (shownStep.current !== step.kind) {
      shownStep.current = step.kind;
      // The field or button that had the focus is gone, and what is new may be below the fold.
      headingRef.current?.focus({ preventScroll: true });
      headingRef.current?.scrollIntoView({ block: "start" });
    }
  }, [step.kind]);

  function goTo(next: Step): void {
    setStep(next);
    setPassword("");
    setCode("");
    setFieldErrors({});
    setFormError(null);
  }

  async function run(action: () => Promise<void>): Promise<void> {
    if (busy) {
      return;
    }
    setBusy(true);
    setFieldErrors({});
    setFormError(null);
    setNotice(null);
    try {
      await action();
    } catch (caught) {
      if (!(caught instanceof ApiRequestError)) {
        setFormError("Something went wrong. Please try again.");
      } else if (caught.status === 401) {
        onSignedOut();
      } else if (caught.fields !== undefined && Object.keys(caught.fields).length > 0) {
        setFieldErrors(caught.fields as FieldErrors);
      } else {
        // Another device was faster, or the key waited too long.
        if (caught.status === 409) {
          goTo({ kind: "idle" });
          refresh();
        }
        setFormError(caught.message);
      }
    } finally {
      setBusy(false);
    }
  }

  const passwordField = (
    <CodeOrPasswordField
      id="two-factor-password"
      label="Your password"
      type="password"
      autoComplete="current-password"
      value={password}
      error={fieldErrors.password}
      readOnly={busy}
      onChange={(value) => {
        setPassword(value);
        setFieldErrors({});
      }}
    />
  );
  const codeField = (label: string, numeric: boolean): React.JSX.Element => (
    <CodeOrPasswordField
      id="two-factor-code"
      label={label}
      type="text"
      autoComplete="one-time-code"
      inputMode={numeric ? "numeric" : undefined}
      value={code}
      error={fieldErrors.code}
      readOnly={busy}
      onChange={(value) => {
        setCode(value);
        setFieldErrors({});
      }}
    />
  );

  function start(): Promise<void> {
    if (password === "") {
      setFieldErrors({ password: "Password is required." });
      return Promise.resolve();
    }
    return run(async () => {
      const { secret } = await startTwoFactor(password);
      goTo({ kind: "setup", secret });
    });
  }

  function confirm(): Promise<void> {
    if (parseSecondStepCode(code)?.kind !== "app") {
      setFieldErrors({ code: "Enter the 6-digit code from your app." });
      return Promise.resolve();
    }
    return run(async () => {
      const { recoveryCodes } = await confirmTwoFactor(code);
      goTo({ kind: "codes", recoveryCodes });
      refresh();
    });
  }

  function turnOff(): Promise<void> {
    const errors: FieldErrors = {
      ...(password === "" ? { password: "Password is required." } : {}),
      ...(parseSecondStepCode(code) === null
        ? { code: "Enter the 6-digit code from your app, or a recovery code." }
        : {}),
    };
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return Promise.resolve();
    }
    return run(async () => {
      await turnOffTwoFactor(password, code);
      goTo({ kind: "idle" });
      setNotice("Two-factor sign-in is off.");
      refresh();
    });
  }

  const form = (
    onSubmit: () => Promise<void>,
    children: React.ReactNode,
    submit: string,
    onCancel?: () => void,
  ): React.JSX.Element => (
    <form
      className="profile-form profile-password-form"
      noValidate
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit();
      }}
    >
      {children}
      <div className="form-actions">
        <button className="button button--primary" type="submit" disabled={busy}>
          {busy ? "Checking…" : submit}
        </button>
        {onCancel === undefined ? null : (
          <button className="button button--ghost" type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );

  function content(loaded: TwoFactorState): React.JSX.Element {
    if (step.kind === "codes") {
      return (
        <RecoveryCodes codes={step.recoveryCodes} onSaved={() => goTo({ kind: "idle" })} />
      );
    }
    if (step.kind === "setup") {
      return form(
        confirm,
        <>
          <AuthenticatorKey session={session} secret={step.secret} />
          {codeField("Code from the app", true)}
        </>,
        "Turn on",
        () => goTo({ kind: "idle" }),
      );
    }
    if (!loaded.on) {
      return (
        <>
          <p className="field-hint">
            With this on, signing in also needs a code from an app on your phone. Then a stolen
            password or reset link is not enough to get into your account.
          </p>
          {form(start, passwordField, "Set up")}
        </>
      );
    }
    return (
      <>
        <p>
          <strong>On.</strong> Signing in needs a code from your authenticator app. You have{" "}
          {loaded.recoveryCodesLeft} recovery {loaded.recoveryCodesLeft === 1 ? "code" : "codes"}{" "}
          left. For new codes, turn it off and on again.
        </p>
        {form(
          turnOff,
          <>
            {passwordField}
            {codeField("Code from the app, or a recovery code", false)}
          </>,
          "Turn off",
        )}
      </>
    );
  }

  return (
    <section className="two-factor" aria-labelledby="two-factor-heading">
      <h3 id="two-factor-heading" ref={headingRef} tabIndex={-1}>
        Two-factor sign-in
      </h3>
      {formError !== null ? (
        <div className="alert alert--error" role="alert">
          {formError}
        </div>
      ) : null}
      {notice !== null ? (
        <p className="alert alert--success" role="status">
          {notice}
        </p>
      ) : null}
      {state !== null ? (
        content(state)
      ) : loadError !== null ? (
        <>
          <div className="alert alert--error" role="alert">
            {loadError}
          </div>
          <button className="button button--ghost" type="button" onClick={retry}>
            Try again
          </button>
        </>
      ) : (
        <p className="field-hint" role="status">
          Loading…
        </p>
      )}
    </section>
  );
}

function CodeOrPasswordField({
  id,
  label,
  value,
  error,
  onChange,
  ...input
}: {
  id: string;
  label: string;
  value: string;
  error: string | undefined;
  onChange: (value: string) => void;
} & Pick<
  React.ComponentProps<"input">,
  "type" | "autoComplete" | "inputMode" | "readOnly"
>): React.JSX.Element {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        {...input}
        id={id}
        value={value}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={error !== undefined ? true : undefined}
        aria-describedby={error !== undefined ? `${id}-error` : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {error !== undefined ? (
        <p className="field-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CopyButton({ text, label }: { text: string; label: string }): React.JSX.Element {
  const [status, setStatus] = useState<string | null>(null);
  return (
    <>
      <button
        className="button button--ghost"
        type="button"
        onClick={() => {
          void copyToClipboard(text).then((copied) =>
            setStatus(copied ? "Copied." : "Could not copy. Select the text instead."),
          );
        }}
      >
        {label}
      </button>
      <span className="field-hint" role="status">
        {status}
      </span>
    </>
  );
}

/** The new key, for an authenticator app: as a QR code, as text, and as a link on a phone. */
function AuthenticatorKey({
  session,
  secret,
}: {
  session: AuthSessionResponse;
  secret: string;
}): React.JSX.Element {
  const link = authenticatorLink({
    workspaceName: session.workspace.name,
    email: session.user.email,
    secret,
  });
  const squares = useMemo(() => qrCode(link), [link]);
  return (
    <>
      <p>
        Scan this with an authenticator app, or enter the key in it. Then type the code that the app
        shows.
      </p>
      {isTouchPrimary() ? (
        <a className="button button--ghost two-factor-open-app" href={link}>
          Open in an app on this device
        </a>
      ) : null}
      {squares === null ? null : (
        <svg
          className="two-factor-qr"
          role="img"
          aria-label="QR code with the key"
          viewBox={`-4 -4 ${squares.length + 8} ${squares.length + 8}`}
          shapeRendering="crispEdges"
        >
          <path
            d={squares
              .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")))
              .join("")}
          />
        </svg>
      )}
      <div className="two-factor-key">
        <span>Key</span>
        <code data-testid="two-factor-key">{inGroupsOfFour(secret, " ")}</code>
        <CopyButton text={secret} label="Copy key" />
      </div>
    </>
  );
}

function RecoveryCodes({
  codes,
  onSaved,
}: {
  codes: readonly string[];
  onSaved: () => void;
}): React.JSX.Element {
  return (
    <>
      <p className="alert alert--success" role="status">
        Two-factor sign-in is on.
      </p>
      <p>
        <strong>Save these recovery codes now.</strong> They are not shown again. Each one signs you
        in once if you lose your phone. Keep them somewhere other than your phone. An Admin can’t turn
        this off for you: without the app and the codes, only whoever runs the server can help.
      </p>
      <ul className="two-factor-codes" aria-label="Recovery codes">
        {codes.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ul>
      <div className="form-actions">
        <button className="button button--primary" type="button" onClick={onSaved}>
          I saved them
        </button>
        <CopyButton text={codes.join("\n")} label="Copy codes" />
      </div>
    </>
  );
}
