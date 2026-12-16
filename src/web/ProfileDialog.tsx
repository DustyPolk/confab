import { useCallback, useEffect, useRef, useState } from "react";

import type { AuthSessionResponse } from "../shared/api";
import {
  validatePasswordChangeInput,
  validateProfileUpdateInput,
  type PasswordChangeFieldErrors,
  type ProfileUpdateFieldErrors,
} from "../shared/validation";
import { ApiRequestError, changePassword, updateDisplayName } from "./api";

interface ProfileDialogProps {
  session: AuthSessionResponse;
  onSessionChange: (session: AuthSessionResponse) => void;
  onSignedOut: () => void;
  onClose: () => void;
}

/**
 * Profile surface opened from the shell header. Lets the signed-in User edit
 * their display name and change their password; Handle and email are shown as
 * fixed identity and have no edit controls. Every form has loading, success,
 * and error states, and a revoked session returns the tab to sign-in.
 */
export function ProfileDialog({
  session,
  onSessionChange,
  onSignedOut,
  onClose,
}: ProfileDialogProps): React.JSX.Element {
  const { user, membership } = session;
  const roleLabel = membership.role === "admin" ? "Admin" : "Member";

  const [displayName, setDisplayName] = useState(user.displayName);
  const [nameFieldErrors, setNameFieldErrors] = useState<ProfileUpdateFieldErrors>({});
  const [nameError, setNameError] = useState<string | null>(null);
  const [nameSuccess, setNameSuccess] = useState(false);
  const [savingName, setSavingName] = useState(false);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [passwordFieldErrors, setPasswordFieldErrors] = useState<PasswordChangeFieldErrors>({});
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const currentPasswordRef = useRef<HTMLInputElement>(null);
  const newPasswordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDisplayName(user.displayName);
  }, [user.displayName]);

  useEffect(() => {
    nameInputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const handleDisplayNameChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      setDisplayName(event.target.value);
      setNameFieldErrors((current) => {
        if (current.displayName === undefined) {
          return current;
        }
        const next = { ...current };
        delete next.displayName;
        return next;
      });
      setNameError(null);
      setNameSuccess(false);
    },
    [],
  );

  async function handleDisplayNameSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (savingName) {
      return;
    }
    const validation = validateProfileUpdateInput({ displayName });
    if (!validation.ok) {
      setNameFieldErrors(validation.fields);
      setNameError(null);
      setNameSuccess(false);
      nameInputRef.current?.focus();
      return;
    }

    setSavingName(true);
    setNameFieldErrors({});
    setNameError(null);
    setNameSuccess(false);
    try {
      const updated = await updateDisplayName(validation.values.displayName);
      onSessionChange(updated);
      setDisplayName(updated.user.displayName);
      setNameSuccess(true);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        if (error.fields !== undefined && Object.keys(error.fields).length > 0) {
          setNameFieldErrors(error.fields);
        } else {
          setNameError(error.message);
        }
      } else {
        setNameError("Could not save your display name. Please try again.");
      }
    } finally {
      setSavingName(false);
    }
  }

  const handleCurrentPasswordChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      setCurrentPassword(event.target.value);
      setPasswordFieldErrors((current) => {
        if (current.currentPassword === undefined) {
          return current;
        }
        const next = { ...current };
        delete next.currentPassword;
        return next;
      });
      setPasswordError(null);
      setPasswordSuccess(false);
    },
    [],
  );

  const handleNewPasswordChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      setNewPassword(event.target.value);
      setPasswordFieldErrors((current) => {
        if (current.newPassword === undefined) {
          return current;
        }
        const next = { ...current };
        delete next.newPassword;
        return next;
      });
      setPasswordError(null);
      setPasswordSuccess(false);
    },
    [],
  );

  async function handlePasswordSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (changingPassword) {
      return;
    }
    const validation = validatePasswordChangeInput({ currentPassword, newPassword });
    if (!validation.ok) {
      setPasswordFieldErrors(validation.fields);
      setPasswordError(null);
      setPasswordSuccess(false);
      if (validation.fields.currentPassword !== undefined) {
        currentPasswordRef.current?.focus();
      } else {
        newPasswordRef.current?.focus();
      }
      return;
    }

    setChangingPassword(true);
    setPasswordFieldErrors({});
    setPasswordError(null);
    setPasswordSuccess(false);
    try {
      await changePassword(validation.values);
      setCurrentPassword("");
      setNewPassword("");
      setPasswordSuccess(true);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        if (error.fields !== undefined && Object.keys(error.fields).length > 0) {
          setPasswordFieldErrors(error.fields as PasswordChangeFieldErrors);
          if (error.fields.currentPassword !== undefined) {
            currentPasswordRef.current?.focus();
          } else if (error.fields.newPassword !== undefined) {
            newPasswordRef.current?.focus();
          }
        } else {
          setPasswordError(error.message);
        }
      } else {
        setPasswordError("Could not change your password. Please try again.");
      }
    } finally {
      setChangingPassword(false);
    }
  }

  const displayNameError = nameFieldErrors.displayName;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        className="profile-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-dialog-title"
      >
        <header className="profile-dialog-header">
          <div className="profile-dialog-title">
            <p className="eyebrow">Account</p>
            <h2 id="profile-dialog-title">Your profile</h2>
          </div>
          <button className="button button--ghost" type="button" onClick={onClose}>
            Close
          </button>
        </header>

        <div className="profile-identity">
          <span
            className="avatar avatar--large"
            style={{ backgroundColor: user.avatar.color }}
            aria-hidden="true"
            data-testid="profile-avatar"
          >
            {user.avatar.initials}
          </span>
          <dl className="profile-facts">
            <div>
              <dt>Handle</dt>
              <dd>@{user.handle}</dd>
            </div>
            <div>
              <dt>Email</dt>
              <dd>{user.email}</dd>
            </div>
            <div>
              <dt>Role</dt>
              <dd>{roleLabel}</dd>
            </div>
          </dl>
        </div>
        <p className="profile-fixed-note">
          Your Handle and email are fixed after account creation and cannot be changed.
        </p>

        <section className="profile-section">
          <h3>Display name</h3>
          <form
            className="profile-form"
            noValidate
            aria-busy={savingName}
            onSubmit={(event) => {
              void handleDisplayNameSubmit(event);
            }}
          >
            {nameError !== null ? (
              <div className="alert alert--error" role="alert">
                {nameError}
              </div>
            ) : null}
            <div className="field">
              <label htmlFor="profile-display-name">Display name</label>
              <input
                id="profile-display-name"
                ref={nameInputRef}
                name="displayName"
                type="text"
                value={displayName}
                onChange={handleDisplayNameChange}
                autoComplete="name"
                disabled={savingName}
                aria-invalid={displayNameError !== undefined ? true : undefined}
                aria-describedby={
                  displayNameError !== undefined
                    ? "profile-display-name-error"
                    : "profile-display-name-hint"
                }
              />
              <p className="field-hint" id="profile-display-name-hint">
                1–80 characters. Shown on your messages.
              </p>
              {displayNameError !== undefined ? (
                <p className="field-error" id="profile-display-name-error">
                  {displayNameError}
                </p>
              ) : null}
            </div>
            {nameSuccess ? (
              <p className="alert alert--success" role="status">
                Display name updated.
              </p>
            ) : null}
            <div className="form-actions">
              <button
                className="button button--primary"
                type="submit"
                disabled={savingName}
              >
                {savingName ? "Saving…" : "Save display name"}
              </button>
            </div>
          </form>
        </section>

        <section className="profile-section">
          <h3>Change password</h3>
          <form
            className="profile-form"
            noValidate
            aria-busy={changingPassword}
            onSubmit={(event) => {
              void handlePasswordSubmit(event);
            }}
          >
            {passwordError !== null ? (
              <div className="alert alert--error" role="alert">
                {passwordError}
              </div>
            ) : null}
            <div className="field">
              <label htmlFor="profile-current-password">Current password</label>
              <input
                id="profile-current-password"
                ref={currentPasswordRef}
                name="currentPassword"
                type="password"
                value={currentPassword}
                onChange={handleCurrentPasswordChange}
                autoComplete="current-password"
                disabled={changingPassword}
                aria-invalid={passwordFieldErrors.currentPassword !== undefined ? true : undefined}
                aria-describedby={
                  passwordFieldErrors.currentPassword !== undefined
                    ? "profile-current-password-error"
                    : undefined
                }
              />
              {passwordFieldErrors.currentPassword !== undefined ? (
                <p className="field-error" id="profile-current-password-error">
                  {passwordFieldErrors.currentPassword}
                </p>
              ) : null}
            </div>
            <div className="field">
              <label htmlFor="profile-new-password">New password</label>
              <input
                id="profile-new-password"
                ref={newPasswordRef}
                name="newPassword"
                type="password"
                value={newPassword}
                onChange={handleNewPasswordChange}
                autoComplete="new-password"
                disabled={changingPassword}
                aria-invalid={passwordFieldErrors.newPassword !== undefined ? true : undefined}
                aria-describedby={
                  passwordFieldErrors.newPassword !== undefined
                    ? "profile-new-password-error"
                    : "profile-new-password-hint"
                }
              />
              <p className="field-hint" id="profile-new-password-hint">
                At least 12 characters. Changing your password signs out your other devices.
              </p>
              {passwordFieldErrors.newPassword !== undefined ? (
                <p className="field-error" id="profile-new-password-error">
                  {passwordFieldErrors.newPassword}
                </p>
              ) : null}
            </div>
            {passwordSuccess ? (
              <p className="alert alert--success" role="status">
                Password changed. Your other sessions have been signed out.
              </p>
            ) : null}
            <div className="form-actions">
              <button
                className="button button--primary"
                type="submit"
                disabled={changingPassword}
              >
                {changingPassword ? "Changing password…" : "Change password"}
              </button>
            </div>
          </form>
        </section>
      </section>
    </div>
  );
}
