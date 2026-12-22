import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { AuthSessionResponse } from "../shared/api";
import {
  AVATAR_ACCEPT_ATTRIBUTE,
  validateAvatarFileCandidate,
} from "../shared/avatar";
import {
  validatePasswordChangeInput,
  validateProfileUpdateInput,
  type PasswordChangeFieldErrors,
  type ProfileUpdateFieldErrors,
} from "../shared/validation";
import {
  ApiRequestError,
  changePassword,
  removeAvatar,
  updateDisplayName,
  uploadAvatar,
} from "./api";
import { AvatarCropper } from "./AvatarCropper";
import type {
  BrowserAlertController,
  BrowserNotificationPermission,
} from "./browser-alerts";
import { CloseIcon } from "./Icons";
import { PushNotificationSetting } from "./PushNotificationSetting";
import type { PushStore } from "./push-store";
import { SignedInDevices } from "./SignedInDevices";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";
import { isTouchPrimary } from "./touch";

const TwoFactorSettings = lazy(() => import("./TwoFactorSettings"));

export type ProfileTab = "profile" | "password" | "devices" | "notifications";

const PROFILE_TABS: readonly ProfileTab[] = ["profile", "password", "devices", "notifications"];

function permissionStatusLabel(permission: BrowserNotificationPermission): string {
  switch (permission) {
    case "granted":
      return "Granted";
    case "denied":
      return "Blocked by browser";
    case "default":
      return "Not requested";
    case "unsupported":
      return "Unsupported in this browser";
    default: {
      const _exhaustive: never = permission;
      return _exhaustive;
    }
  }
}

interface ProfileDialogProps {
  /** The tab shown first. */
  initialTab: ProfileTab;
  session: AuthSessionResponse;
  alertController: BrowserAlertController;
  pushStore: PushStore;
  onSessionChange: (session: AuthSessionResponse) => void;
  onSignedOut: () => void;
  onClose: () => void;
}

/**
 * Slack-style profile modal opened from the Account menu. Splits editing into
 * tabs:
 * - Profile: 2-column layout with Display name + compact read-only identity on
 *   the left, and a 148x148 Avatar preview with upload/crop/remove on the right.
 * - Password: clean current/new password form, and two-factor sign-in.
 * - Devices: where the Member is signed in.
 * - Notifications: this browser's alert settings.
 */
export function ProfileDialog({
  initialTab,
  session,
  alertController,
  pushStore,
  onSessionChange,
  onSignedOut,
  onClose,
}: ProfileDialogProps): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const user = resolveUser(session.user);
  const { membership } = session;
  const roleLabel = membership.role === "admin" ? "Admin" : "Member";

  const alertSnapshot = useSyncExternalStore(
    alertController.subscribe,
    alertController.getSnapshot,
    alertController.getSnapshot,
  );
  const [requestingPermission, setRequestingPermission] = useState(false);

  const [activeTab, setActiveTab] = useState<ProfileTab>(initialTab);

  const [displayName, setDisplayName] = useState(user.displayName);
  const [nameFieldErrors, setNameFieldErrors] = useState<ProfileUpdateFieldErrors>({});
  const [nameError, setNameError] = useState<string | null>(null);
  const [nameSuccess, setNameSuccess] = useState(false);
  const [savingName, setSavingName] = useState(false);

  const [pendingCropFile, setPendingCropFile] = useState<File | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [avatarStatus, setAvatarStatus] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [passwordFieldErrors, setPasswordFieldErrors] = useState<PasswordChangeFieldErrors>({});
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);

  const holdOpenRef = useRef(false);
  const handleHoldOpen = useCallback((hold: boolean): void => {
    holdOpenRef.current = hold;
  }, []);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const avatarFileInputRef = useRef<HTMLInputElement>(null);
  const currentPasswordRef = useRef<HTMLInputElement>(null);
  const newPasswordRef = useRef<HTMLInputElement>(null);
  const profileTabRef = useRef<HTMLButtonElement>(null);
  const passwordTabRef = useRef<HTMLButtonElement>(null);
  const devicesTabRef = useRef<HTMLButtonElement>(null);
  const notificationsTabRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDisplayName(user.displayName);
  }, [user.displayName]);

  useEffect(() => {
    // On a phone, focusing the name would open the keyboard over the dialog.
    (isTouchPrimary() ? profileTabRef : nameInputRef).current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (pendingCropFile !== null) {
          if (!avatarBusy) {
            setPendingCropFile(null);
            setAvatarError(null);
          }
          return;
        }
        if (!holdOpenRef.current) {
          onClose();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [avatarBusy, onClose, pendingCropFile]);

  useEffect(() => {
    if (initialTab === "notifications") {
      notificationsTabRef.current?.focus();
    }
  }, [initialTab]);

  const handleSwitchTab = useCallback((tab: ProfileTab): void => {
    setActiveTab(tab);
    if (tab !== "profile") {
      setPendingCropFile(null);
    }
  }, []);

  const handleTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        const currentIndex = PROFILE_TABS.indexOf(activeTab);
        const delta = event.key === "ArrowRight" ? 1 : -1;
        const nextTab =
          PROFILE_TABS[(currentIndex + delta + PROFILE_TABS.length) % PROFILE_TABS.length]!;
        handleSwitchTab(nextTab);
        if (nextTab === "profile") {
          profileTabRef.current?.focus();
        } else if (nextTab === "password") {
          passwordTabRef.current?.focus();
        } else if (nextTab === "devices") {
          devicesTabRef.current?.focus();
        } else {
          notificationsTabRef.current?.focus();
        }
      }
    },
    [activeTab, handleSwitchTab],
  );

  const handleRequestPermission = useCallback(async (): Promise<void> => {
    if (requestingPermission) {
      return;
    }
    setRequestingPermission(true);
    try {
      const result = await alertController.requestPermission();
      if (result === "granted") {
        alertController.setSettings({
          ...alertController.getSettings(),
          desktopEnabled: true,
        });
      }
    } finally {
      setRequestingPermission(false);
    }
  }, [alertController, requestingPermission]);

  const handleDesktopToggle = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
      const checked = event.target.checked;
      if (!checked) {
        alertController.setSettings({
          ...alertController.getSettings(),
          desktopEnabled: false,
        });
        return;
      }
      const currentPermission = alertController.getPermission();
      if (currentPermission === "granted") {
        alertController.setSettings({
          ...alertController.getSettings(),
          desktopEnabled: true,
        });
        return;
      }
      if (currentPermission === "default") {
        setRequestingPermission(true);
        try {
          const nextPermission = await alertController.requestPermission();
          if (nextPermission === "granted") {
            alertController.setSettings({
              ...alertController.getSettings(),
              desktopEnabled: true,
            });
          }
        } finally {
          setRequestingPermission(false);
        }
      }
    },
    [alertController],
  );

  const handleSoundToggle = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      alertController.setSettings({
        ...alertController.getSettings(),
        soundEnabled: event.target.checked,
      });
    },
    [alertController],
  );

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

  const handleAvatarFileSelected = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (file === undefined) {
        return;
      }
      setAvatarError(null);
      setAvatarStatus(null);
      const validation = validateAvatarFileCandidate(file);
      if (!validation.ok) {
        setAvatarError(validation.message);
        return;
      }
      setPendingCropFile(file);
    },
    [],
  );

  const handleSaveCroppedAvatar = useCallback(
    async (blob: Blob, contentType: string): Promise<void> => {
      setAvatarBusy(true);
      setAvatarError(null);
      setAvatarStatus(null);
      try {
        const updated = await uploadAvatar(blob, contentType);
        onSessionChange(updated);
        setPendingCropFile(null);
        setAvatarStatus("Avatar updated.");
      } catch (error) {
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          setAvatarError(error.message);
        } else {
          setAvatarError("Could not upload your Avatar. Please try again.");
        }
      } finally {
        setAvatarBusy(false);
      }
    },
    [onSessionChange, onSignedOut],
  );

  const handleRemoveAvatar = useCallback(async (): Promise<void> => {
    if (avatarBusy) {
      return;
    }
    setAvatarBusy(true);
    setAvatarError(null);
    setAvatarStatus(null);
    try {
      const updated = await removeAvatar();
      onSessionChange(updated);
      setAvatarStatus("Avatar removed.");
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setAvatarError(error.message);
      } else {
        setAvatarError("Could not remove your Avatar. Please try again.");
      }
    } finally {
      setAvatarBusy(false);
    }
  }, [avatarBusy, onSessionChange, onSignedOut]);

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
  const hasCustomAvatar = user.avatar.imageUrl !== null;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !avatarBusy && !holdOpenRef.current) {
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
          <h2 id="profile-dialog-title">Your profile</h2>
          <button
            className="icon-button profile-close-btn"
            type="button"
            aria-label="Close"
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </header>

        <div
          className="profile-tabs"
          role="tablist"
          aria-label="Profile sections"
          onKeyDown={handleTabKeyDown}
        >
          <button
            ref={profileTabRef}
            id="profile-tab-profile"
            type="button"
            role="tab"
            className={`profile-tab${activeTab === "profile" ? " profile-tab--active" : ""}`}
            aria-selected={activeTab === "profile"}
            aria-controls="profile-panel-profile"
            tabIndex={activeTab === "profile" ? 0 : -1}
            onClick={() => handleSwitchTab("profile")}
          >
            Profile
          </button>
          <button
            ref={passwordTabRef}
            id="profile-tab-password"
            type="button"
            role="tab"
            className={`profile-tab${activeTab === "password" ? " profile-tab--active" : ""}`}
            aria-selected={activeTab === "password"}
            aria-controls="profile-panel-password"
            tabIndex={activeTab === "password" ? 0 : -1}
            onClick={() => handleSwitchTab("password")}
          >
            Password
          </button>
          <button
            ref={devicesTabRef}
            id="profile-tab-devices"
            type="button"
            role="tab"
            className={`profile-tab${activeTab === "devices" ? " profile-tab--active" : ""}`}
            aria-selected={activeTab === "devices"}
            aria-controls="profile-panel-devices"
            tabIndex={activeTab === "devices" ? 0 : -1}
            onClick={() => handleSwitchTab("devices")}
          >
            Devices
          </button>
          <button
            ref={notificationsTabRef}
            id="profile-tab-notifications"
            type="button"
            role="tab"
            data-testid="profile-tab-notifications"
            className={`profile-tab${activeTab === "notifications" ? " profile-tab--active" : ""}`}
            aria-selected={activeTab === "notifications"}
            aria-controls="profile-panel-notifications"
            tabIndex={activeTab === "notifications" ? 0 : -1}
            onClick={() => handleSwitchTab("notifications")}
          >
            Notifications
          </button>
        </div>

        <div className="profile-dialog-body">
          {activeTab === "profile" ? (
            <div
              id="profile-panel-profile"
              role="tabpanel"
              aria-labelledby="profile-tab-profile"
            >
              {pendingCropFile !== null ? (
                <AvatarCropper
                  file={pendingCropFile}
                  uploading={avatarBusy}
                  error={avatarError}
                  onCancel={() => {
                    setPendingCropFile(null);
                    setAvatarError(null);
                  }}
                  onSave={handleSaveCroppedAvatar}
                />
              ) : (
                <div className="profile-split">
                  <div className="profile-primary-col">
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

                    <div className="profile-meta-section">
                      <dl className="profile-meta-list">
                        <div className="profile-meta-row">
                          <dt>Handle</dt>
                          <dd>@{user.handle}</dd>
                        </div>
                        <div className="profile-meta-row">
                          <dt>Email</dt>
                          <dd>{user.email}</dd>
                        </div>
                        <div className="profile-meta-row">
                          <dt>Role</dt>
                          <dd>
                            <span className="role-badge">{roleLabel}</span>
                          </dd>
                        </div>
                      </dl>
                      <p className="profile-fixed-note">
                        Handle and email are fixed after account creation.
                      </p>
                    </div>
                  </div>

                  <div className="profile-avatar-col">
                    <span className="profile-avatar-heading">Avatar</span>
                    <div className="profile-avatar-frame">
                      <UserAvatar
                        avatar={user.avatar}
                        size="xl"
                        testId="profile-avatar"
                      />
                    </div>
                    <input
                      ref={avatarFileInputRef}
                      type="file"
                      accept={AVATAR_ACCEPT_ATTRIBUTE}
                      className="sr-only"
                      data-testid="avatar-file-input"
                      aria-label="Choose Avatar image"
                      onChange={handleAvatarFileSelected}
                    />
                    <div className="profile-avatar-actions">
                      <button
                        className="button button--ghost profile-avatar-upload-btn"
                        type="button"
                        disabled={avatarBusy}
                        onClick={() => avatarFileInputRef.current?.click()}
                      >
                        Upload image
                      </button>
                      {hasCustomAvatar ? (
                        <button
                          className="profile-avatar-remove-btn"
                          type="button"
                          data-testid="remove-avatar-button"
                          disabled={avatarBusy}
                          onClick={() => {
                            void handleRemoveAvatar();
                          }}
                        >
                          {avatarBusy ? "Removing…" : "Remove image"}
                        </button>
                      ) : null}
                    </div>
                    <p className="profile-avatar-hint">PNG, JPEG, or WebP up to 5 MB.</p>
                    {avatarError !== null ? (
                      <p className="field-error profile-avatar-feedback" role="alert">
                        {avatarError}
                      </p>
                    ) : null}
                    {avatarStatus !== null ? (
                      <p className="profile-avatar-status" role="status">
                        {avatarStatus}
                      </p>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          ) : activeTab === "password" ? (
            <div
              id="profile-panel-password"
              role="tabpanel"
              aria-labelledby="profile-tab-password"
            >
              <form
                className="profile-form profile-password-form"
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
              <Suspense fallback={null}>
                <TwoFactorSettings
                  session={session}
                  onSignedOut={onSignedOut}
                  onHoldOpen={handleHoldOpen}
                />
              </Suspense>
            </div>
          ) : activeTab === "devices" ? (
            <div
              id="profile-panel-devices"
              role="tabpanel"
              aria-labelledby="profile-tab-devices"
              className="profile-devices-panel"
            >
              <SignedInDevices onSignedOut={onSignedOut} />
            </div>
          ) : (
            <div
              id="profile-panel-notifications"
              role="tabpanel"
              aria-labelledby="profile-tab-notifications"
              className="profile-notifications-panel"
            >
              <p className="field-hint">
                These alert settings apply to this browser only. Per-Conversation mute and mention
                preferences sync automatically across all your devices.
              </p>

              <PushNotificationSetting store={pushStore} />

              <div className="profile-notification-card">
                <div className="profile-notification-row">
                  <label className="profile-notification-toggle" htmlFor="notifications-desktop-enabled">
                    <input
                      id="notifications-desktop-enabled"
                      type="checkbox"
                      data-testid="desktop-notifications-toggle"
                      checked={alertSnapshot.settings.desktopEnabled}
                      disabled={
                        requestingPermission ||
                        alertSnapshot.permission === "denied" ||
                        alertSnapshot.permission === "unsupported"
                      }
                      onChange={(event) => {
                        void handleDesktopToggle(event);
                      }}
                    />
                    <span className="profile-notification-copy">
                      <span className="profile-notification-title">Desktop notifications</span>
                      <span className="profile-notification-desc">
                        Show a system notification while a Confab tab is open but hidden, or you are
                        viewing another Conversation. Push notifications replace these when on.
                      </span>
                    </span>
                  </label>
                </div>

                <div className="profile-notification-permission-bar">
                  <span className="profile-notification-permission-label">
                    Browser permission:{" "}
                    <strong data-testid="notification-permission-status">
                      {permissionStatusLabel(alertSnapshot.permission)}
                    </strong>
                  </span>
                  {alertSnapshot.permission === "default" ? (
                    <button
                      type="button"
                      className="button button--ghost"
                      data-testid="request-notification-permission"
                      disabled={requestingPermission}
                      onClick={() => {
                        void handleRequestPermission();
                      }}
                    >
                      {requestingPermission ? "Requesting…" : "Request permission"}
                    </button>
                  ) : null}
                </div>

                {alertSnapshot.permission === "denied" ? (
                  <p className="field-hint" role="status">
                    Notifications are blocked in your browser site settings. Allow notifications for
                    this site to enable desktop alerts.
                  </p>
                ) : null}
              </div>

              <div className="profile-notification-card">
                <div className="profile-notification-row">
                  <label className="profile-notification-toggle" htmlFor="notifications-sound-enabled">
                    <input
                      id="notifications-sound-enabled"
                      type="checkbox"
                      data-testid="sound-notifications-toggle"
                      checked={alertSnapshot.settings.soundEnabled}
                      onChange={handleSoundToggle}
                    />
                    <span className="profile-notification-copy">
                      <span className="profile-notification-title">Notification sound chime</span>
                      <span className="profile-notification-desc">
                        Play a subtle synthesized two-tone chime when an eligible message arrives.
                      </span>
                    </span>
                  </label>
                  <button
                    type="button"
                    className="button button--ghost"
                    data-testid="test-notification-chime"
                    onClick={() => alertController.playTestChime()}
                  >
                    Test chime
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
