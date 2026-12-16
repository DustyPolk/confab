import { useCallback, useEffect, useRef, useState } from "react";

import type { AuthSessionResponse } from "../shared/api";
import { ApiRequestError, signOut } from "./api";
import { ProfileDialog } from "./ProfileDialog";

interface AppShellProps {
  session: AuthSessionResponse;
  onSessionChange: (session: AuthSessionResponse) => void;
  onSignedOut: () => void;
}

/**
 * Authenticated application shell: Workspace header, signed-in Admin identity
 * with derived Avatar, and the Channels sidebar containing the fixed #general
 * Channel. Conversation and messaging surfaces arrive in later tickets.
 */
export function AppShell({
  session,
  onSessionChange,
  onSignedOut,
}: AppShellProps): React.JSX.Element {
  const { user, membership, workspace, generalChannel } = session;
  const roleLabel = membership.role === "admin" ? "Admin" : "Member";
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const profileButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    document.title = `${workspace.name} · Team Chat`;
  }, [workspace.name]);

  async function handleSignOut(): Promise<void> {
    if (signingOut) {
      return;
    }
    setSigningOut(true);
    setSignOutError(null);
    try {
      await signOut();
      onSignedOut();
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        // The session was already gone; return to sign-in as signed out.
        onSignedOut();
        return;
      }
      setSignOutError(
        error instanceof Error ? error.message : "Could not sign out. Please try again.",
      );
    } finally {
      setSigningOut(false);
    }
  }

  const closeProfile = useCallback((): void => {
    setProfileOpen(false);
    profileButtonRef.current?.focus();
  }, []);

  return (
    <div className="shell">
      <header className="shell-header" role="banner">
        <div className="shell-brand">
          <span className="brand-mark brand-mark--small" aria-hidden="true">
            <svg viewBox="0 0 32 32" role="presentation" focusable="false">
              <path
                d="M6 8.5A3.5 3.5 0 0 1 9.5 5h13A3.5 3.5 0 0 1 26 8.5v9a3.5 3.5 0 0 1-3.5 3.5H15l-6.2 4.7a.75.75 0 0 1-1.2-.6V21.2A3.5 3.5 0 0 1 6 17.5v-9Z"
                fill="currentColor"
              />
            </svg>
          </span>
          <div className="shell-brand-copy">
            <span className="shell-eyebrow">Team Chat</span>
            <h1>{workspace.name}</h1>
          </div>
        </div>

        <div className="shell-actions">
          <button
            ref={profileButtonRef}
            type="button"
            className="user-chip user-chip--button"
            onClick={() => setProfileOpen(true)}
            aria-haspopup="dialog"
            aria-expanded={profileOpen}
            aria-label={`Open profile for ${user.displayName} (@${user.handle})`}
          >
            <span
              className="avatar"
              data-testid="avatar-initials"
              style={{ backgroundColor: user.avatar.color }}
              aria-hidden="true"
            >
              {user.avatar.initials}
            </span>
            <span className="user-chip-copy">
              <span className="user-chip-name">{user.displayName}</span>
              <span className="user-chip-handle">@{user.handle}</span>
            </span>
            <span className="role-badge">{roleLabel}</span>
          </button>
          <button
            className="button button--ghost"
            type="button"
            onClick={() => {
              void handleSignOut();
            }}
            disabled={signingOut}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </header>

      {signOutError !== null ? (
        <div className="shell-alert alert alert--error" role="alert">
          {signOutError}
        </div>
      ) : null}

      <div className="shell-body">
        <nav className="sidebar" aria-label="Channels">
          <h2 className="sidebar-heading">Channels</h2>
          <ul className="channel-list">
            <li>
              <a className="channel-link" href="/" aria-current="page">
                #{generalChannel.slug}
              </a>
            </li>
          </ul>
        </nav>

        <main className="shell-main">
          <div className="conversation-header">
            <h2>#{generalChannel.slug}</h2>
            <p className="conversation-subtitle">
              The shared Channel for everyone in {workspace.name}.
            </p>
          </div>
          <div className="conversation-empty">
            <p className="empty-title">No messages yet</p>
            <p className="muted">Messages posted in #{generalChannel.slug} will appear here.</p>
          </div>
        </main>
      </div>

      {profileOpen ? (
        <ProfileDialog
          session={session}
          onSessionChange={onSessionChange}
          onSignedOut={onSignedOut}
          onClose={closeProfile}
        />
      ) : null}
    </div>
  );
}
