import { useCallback, useEffect, useState } from "react";

import { AppShell } from "./AppShell";
import { ContextMenuProvider } from "./context-menu/ContextMenuProvider";
import { ForgotPasswordPage } from "./ForgotPasswordPage";
import { InvitePage } from "./InvitePage";
import { applyOpening, requestOpening } from "./opening";
import { dropOpeningAnswers } from "./opening-answers";
import { ResetPage } from "./ResetPage";
import {
  HOME_PATH,
  SETUP_PATH,
  SIGN_IN_PATH,
  parseAppRoute,
  useAppRouter,
  type AppRoute,
} from "./router";
import { SetupPage } from "./SetupPage";
import { SignInPage } from "./SignInPage";
import { RealtimeProvider } from "./realtime";
import { PresenceProvider } from "./presence";
import { UserIdentityProvider } from "./user-identity";
import type { AuthSessionResponse, MemberDirectoryEntry } from "../shared/api";

type AppState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "setup" }
  | { phase: "unauthenticated" }
  | {
      phase: "authenticated";
      session: AuthSessionResponse;
      /** The mark of the opening answer, for the first WebSocket. */
      openedMark: string;
    };

const RESET_COMPLETE_NOTICE = "Your password has been updated. Sign in with your new password.";

function canVisitAuthenticatedRoute(
  route: AppRoute,
  capabilities: Pick<
    AuthSessionResponse["capabilities"],
    "manageInvites" | "manageMembers" | "manageWorkspace"
  >,
): boolean {
  switch (route.kind) {
    case "home":
    case "conversation_list":
    case "reset":
    case "mentions":
    case "search":
    case "channel_directory":
    case "channel":
    case "channel_projects":
    case "channel_whiteboards":
    case "channel_notes":
    case "dm_new":
    case "dm":
      return true;
    case "admin_invites":
      return capabilities.manageInvites;
    case "admin_members":
      return capabilities.manageMembers;
    case "admin_workspace":
      return capabilities.manageWorkspace;
    case "setup":
    case "sign_in":
    case "invite":
    case "forgot_password":
    case "unknown":
      return false;
    default: {
      const _exhaustive: never = route;
      return _exhaustive;
    }
  }
}

function LoadingScreen(): React.JSX.Element {
  return (
    <div className="auth-layout">
      <main className="auth-card auth-card--narrow">
        <h1>Loading…</h1>
        <p className="auth-intro" role="status">
          Checking the deployment state.
        </p>
      </main>
    </div>
  );
}

function ErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }): React.JSX.Element {
  return (
    <div className="auth-layout">
      <main className="auth-card auth-card--narrow">
        <h1>Confab is unavailable</h1>
        <div className="alert alert--error" role="alert">
          {message}
        </div>
        <button className="button button--primary" type="button" onClick={onRetry}>
          Try again
        </button>
      </main>
    </div>
  );
}

/**
 * Top-level SPA flow: asks once for the setup state, the session, and what the
 * first screen needs, and routes to
 * setup, the sign-in screen, the public invite and reset pages, or the
 * authenticated shell. No protected screen renders without an active session.
 * Public `/invite` and `/reset` are available before sign-in; `/reset` is also
 * available to signed-in visitors so they can complete a reset (all sessions
 * are revoked on success and the User is sent to sign-in). Admin screens are
 * allowlisted only when the matching capability is present. Signed-in Members
 * may open the Channel directory, Channel routes, and DM routes; `/setup` still
 * comes first on an unconfigured deployment.
 */
export function App(): React.JSX.Element {
  const { pathname, search, navigate } = useAppRouter();
  const [state, setState] = useState<AppState>({ phase: "loading" });
  const [bootAttempt, setBootAttempt] = useState(0);
  const [signInNotice, setSignInNotice] = useState<string | null>(null);
  // Whether "Forgot password?" is offered. The opening answer says so.
  const [emailEnabled, setEmailEnabled] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setState({ phase: "loading" });

    async function boot(): Promise<void> {
      try {
        const { pathname, search } = window.location;
        const address = { pathname, search };
        const { setupRequired, emailEnabled, opened } = await requestOpening(
          address,
          controller.signal,
        );
        if (controller.signal.aborted) {
          return;
        }
        setEmailEnabled(emailEnabled);
        if (setupRequired) {
          setState({ phase: "setup" });
        } else if (opened === null) {
          setState({ phase: "unauthenticated" });
        } else {
          applyOpening(address, opened);
          setState({ phase: "authenticated", session: opened.session, openedMark: opened.mark });
        }
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        setState({
          phase: "error",
          message:
            error instanceof Error ? error.message : "Could not load Confab. Please try again.",
        });
      }
    }

    void boot();
    return () => {
      controller.abort();
    };
  }, [bootAttempt]);

  // Signing in opens Confab like a reload does, so the first screen again needs one request.
  const handleAuthenticated = useCallback((): void => {
    setSignInNotice(null);
    setState({ phase: "loading" });
    navigate(HOME_PATH, { replace: true });
    setBootAttempt((attempt) => attempt + 1);
  }, [navigate]);

  const handleSignedOut = useCallback((): void => {
    dropOpeningAnswers();
    setSignInNotice(null);
    setState({ phase: "unauthenticated" });
    navigate(SIGN_IN_PATH, { replace: true });
  }, [navigate]);

  const handleResetComplete = useCallback((): void => {
    // All sessions for the reset User were revoked; send the User to sign-in
    // with the new password.
    dropOpeningAnswers();
    setState({ phase: "unauthenticated" });
    setSignInNotice(RESET_COMPLETE_NOTICE);
    navigate(SIGN_IN_PATH, { replace: true });
  }, [navigate]);

  const handleSessionChange = useCallback((session: AuthSessionResponse): void => {
    setState((current) =>
      current.phase === "authenticated" ? { ...current, session } : current,
    );
  }, []);

  const handleCurrentUserUpdated = useCallback((updated: MemberDirectoryEntry): void => {
    setState((current) => {
      if (current.phase !== "authenticated" || current.session.user.id !== updated.id) {
        return current;
      }
      const existing = current.session.user;
      if (
        existing.displayName === updated.displayName &&
        existing.avatar.initials === updated.avatar.initials &&
        existing.avatar.color === updated.avatar.color &&
        existing.avatar.imageUrl === updated.avatar.imageUrl
      ) {
        return current;
      }
      return {
        ...current,
        session: {
          ...current.session,
          user: {
            ...existing,
            displayName: updated.displayName,
            avatar: updated.avatar,
          },
        },
      };
    });
  }, []);

  const recheckSetup = useCallback((): void => {
    setBootAttempt((attempt) => attempt + 1);
  }, []);

  const retry = useCallback((): void => {
    setBootAttempt((attempt) => attempt + 1);
  }, []);

  // Routing: an unconfigured deployment always shows setup first. A configured
  // deployment lets unauthenticated visitors see the public invite and reset
  // pages and routes everything else to sign-in. An authenticated visitor is
  // taken to the application shell, may still complete a reset link, and may
  // open an Admin screen only when the matching capability is present.
  const route = parseAppRoute(pathname, search);
  const canManageInvites =
    state.phase === "authenticated" && state.session.capabilities.manageInvites;
  const canManageMembers =
    state.phase === "authenticated" && state.session.capabilities.manageMembers;
  const canManageWorkspace =
    state.phase === "authenticated" && state.session.capabilities.manageWorkspace;

  useEffect(() => {
    const currentRoute = parseAppRoute(pathname, search);
    if (state.phase === "setup") {
      if (currentRoute.kind !== "setup") {
        navigate(SETUP_PATH, { replace: true });
      }
    } else if (state.phase === "unauthenticated") {
      if (
        currentRoute.kind !== "sign_in" &&
        currentRoute.kind !== "invite" &&
        currentRoute.kind !== "reset" &&
        !(currentRoute.kind === "forgot_password" && emailEnabled)
      ) {
        navigate(SIGN_IN_PATH, { replace: true });
      }
    } else if (state.phase === "authenticated") {
      const allowed = canVisitAuthenticatedRoute(currentRoute, {
        manageInvites: canManageInvites,
        manageMembers: canManageMembers,
        manageWorkspace: canManageWorkspace,
      });
      if (!allowed) {
        navigate(HOME_PATH, { replace: true });
      }
    }
  }, [
    state.phase,
    emailEnabled,
    canManageInvites,
    canManageMembers,
    canManageWorkspace,
    pathname,
    search,
    navigate,
  ]);

  if (state.phase === "loading") {
    return <LoadingScreen />;
  }
  if (state.phase === "error") {
    return <ErrorScreen message={state.message} onRetry={retry} />;
  }
  if (state.phase === "setup") {
    return <SetupPage onAuthenticated={handleAuthenticated} onSetupClosed={recheckSetup} />;
  }
  if (state.phase === "unauthenticated") {
    if (route.kind === "invite") {
      return <InvitePage onAuthenticated={handleAuthenticated} />;
    }
    if (route.kind === "reset") {
      return <ResetPage signedIn={false} onResetComplete={handleResetComplete} />;
    }
    if (route.kind === "forgot_password" && emailEnabled) {
      return <ForgotPasswordPage onNavigate={navigate} />;
    }
    return (
      <SignInPage
        onAuthenticated={handleAuthenticated}
        emailEnabled={emailEnabled}
        onNavigate={navigate}
        notice={signInNotice}
      />
    );
  }

  // Signed-in visitors can open and complete a reset link.
  if (route.kind === "reset") {
    return <ResetPage signedIn onResetComplete={handleResetComplete} />;
  }

  if (!canVisitAuthenticatedRoute(route, state.session.capabilities)) {
    return <LoadingScreen />;
  }
  // The realtime connection is scoped to the authenticated shell: signing out,
  // losing the session, or leaving the shell unmounts the provider and closes
  // the WebSocket cleanly.
  return (
    <RealtimeProvider
      openedMark={state.openedMark}
      onSessionRefreshed={handleSessionChange}
      onSignedOut={handleSignedOut}
    >
      <UserIdentityProvider
        session={state.session}
        onCurrentUserUpdated={handleCurrentUserUpdated}
      >
        <PresenceProvider session={state.session}>
          <ContextMenuProvider routeKey={`${pathname}${search}`}>
            <AppShell
              session={state.session}
              pathname={pathname}
              search={search}
              onNavigate={navigate}
              onSessionChange={handleSessionChange}
              onSignedOut={handleSignedOut}
            />
          </ContextMenuProvider>
        </PresenceProvider>
      </UserIdentityProvider>
    </RealtimeProvider>
  );
}
