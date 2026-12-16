import { useCallback, useEffect, useState } from "react";

import { fetchSession, fetchSetupStatus } from "./api";
import { AppShell } from "./AppShell";
import { InvitePage } from "./InvitePage";
import {
  ADMIN_INVITES_PATH,
  HOME_PATH,
  INVITE_PATH,
  SETUP_PATH,
  SIGN_IN_PATH,
  useAppRouter,
} from "./router";
import { SetupPage } from "./SetupPage";
import { SignInPage } from "./SignInPage";
import type { AuthSessionResponse } from "../shared/api";

type AppState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "setup" }
  | { phase: "unauthenticated" }
  | { phase: "authenticated"; session: AuthSessionResponse };

function LoadingScreen(): React.JSX.Element {
  return (
    <div className="auth-layout">
      <main className="auth-card auth-card--narrow">
        <p className="eyebrow">Team Chat</p>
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
        <p className="eyebrow">Team Chat</p>
        <h1>Team Chat is unavailable</h1>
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
 * Top-level SPA flow: resolves setup state, then the session, and routes to
 * setup, the sign-in screen, or the authenticated shell. No protected screen
 * renders without an active session.
 */
export function App(): React.JSX.Element {
  const { pathname, navigate } = useAppRouter();
  const [state, setState] = useState<AppState>({ phase: "loading" });
  const [bootAttempt, setBootAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ phase: "loading" });

    async function boot(): Promise<void> {
      try {
        const status = await fetchSetupStatus(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        if (status.setupRequired) {
          setState({ phase: "setup" });
          return;
        }
        const session = await fetchSession(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setState(session === null ? { phase: "unauthenticated" } : { phase: "authenticated", session });
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        setState({
          phase: "error",
          message:
            error instanceof Error ? error.message : "Could not load Team Chat. Please try again.",
        });
      }
    }

    void boot();
    return () => {
      controller.abort();
    };
  }, [bootAttempt]);

  const handleAuthenticated = useCallback(
    (session: AuthSessionResponse): void => {
      setState({ phase: "authenticated", session });
      navigate(HOME_PATH, { replace: true });
    },
    [navigate],
  );

  const handleSignedOut = useCallback((): void => {
    setState({ phase: "unauthenticated" });
    navigate(SIGN_IN_PATH, { replace: true });
  }, [navigate]);

  const handleSessionChange = useCallback((session: AuthSessionResponse): void => {
    setState({ phase: "authenticated", session });
  }, []);

  const recheckSetup = useCallback((): void => {
    setBootAttempt((attempt) => attempt + 1);
  }, []);

  const retry = useCallback((): void => {
    setBootAttempt((attempt) => attempt + 1);
  }, []);

  // Routing: an unconfigured deployment always shows setup first. A configured
  // deployment lets unauthenticated visitors see the public invite page and
  // routes everything else to sign-in. An authenticated visitor is taken to
  // the application shell; only the shell and the Admin invitations screen are
  // valid authenticated routes, and the Admin screen requires the capability.
  const canManageInvites =
    state.phase === "authenticated" && state.session.capabilities.manageInvites;
  useEffect(() => {
    if (state.phase === "setup") {
      if (pathname !== SETUP_PATH) {
        navigate(SETUP_PATH, { replace: true });
      }
    } else if (state.phase === "unauthenticated") {
      if (pathname !== SIGN_IN_PATH && pathname !== INVITE_PATH) {
        navigate(SIGN_IN_PATH, { replace: true });
      }
    } else if (state.phase === "authenticated") {
      const canViewAdminInvites =
        pathname === ADMIN_INVITES_PATH && canManageInvites;
      if (pathname !== HOME_PATH && !canViewAdminInvites) {
        navigate(HOME_PATH, { replace: true });
      }
    }
  }, [state.phase, canManageInvites, pathname, navigate]);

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
    if (pathname === INVITE_PATH) {
      return <InvitePage onAuthenticated={handleAuthenticated} />;
    }
    return <SignInPage onAuthenticated={handleAuthenticated} />;
  }
  const canViewAdminInvites =
    pathname === ADMIN_INVITES_PATH && state.session.capabilities.manageInvites;
  if (pathname !== HOME_PATH && !canViewAdminInvites) {
    return <LoadingScreen />;
  }
  return (
    <AppShell
      session={state.session}
      pathname={pathname}
      onNavigate={navigate}
      onSessionChange={handleSessionChange}
      onSignedOut={handleSignedOut}
    />
  );
}
