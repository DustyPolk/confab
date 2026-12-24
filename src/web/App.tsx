import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AppShell } from "./AppShell";
import { ConnectionProvider } from "./connection";
import { ContextMenuProvider } from "./context-menu/ContextMenuProvider";
import { keepBuildForLater, replaceOldBuild, startedKeptBuild } from "./current-build";
import { deviceCopy, type DeviceStart } from "./device-copy";
import { ForgotPasswordPage } from "./ForgotPasswordPage";
import { InvitePage } from "./InvitePage";
import { applyOpening, requestOpening, type OpeningAddress } from "./opening";
import { dropOpeningAnswers } from "./opening-answers";
import { holdRequests, type RequestHold } from "./request-hold";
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
import { createDrafts, type Drafts } from "./drafts";
import { finishSignOut, isSignOutPending } from "./sign-out";
import { RealtimeProvider } from "./realtime";
import { PresenceProvider } from "./presence";
import { UserIdentityProvider } from "./user-identity";
import type { AuthSessionResponse, MemberDirectoryEntry, OpeningResponse } from "../shared/api";
import { computeReconnectDelay } from "../shared/realtime";

type AppState =
  /** Reading the Device copy, which takes a few milliseconds: nothing shows yet. */
  | { phase: "starting" }
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "setup" }
  | { phase: "unauthenticated" }
  | {
      phase: "authenticated";
      /** Tells one opening from the next, so that nothing on screen outlives it. */
      opening: number;
      session: AuthSessionResponse;
      /** The mark of the opening answer, for the first WebSocket. Null until it arrives. */
      openedMark: string | null;
      /** What shows until the answer arrives. */
      saved: DeviceStart["saved"];
      /** The Drafts of this Member, starting with those on the device. */
      drafts: Drafts;
      serverReached: boolean;
    };

/** With no answer for this long, the Member is told, even though it may still come. */
const SLOW_ANSWER_MS = 5_000;
const SIGN_OUT_RETRY_MS = 15_000;
const SIGN_OUT_PENDING_NOTICE =
  "You are signed out on this device. Confab ends the session on the server when it can be reached.";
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
    case "threads":
    case "later":
    case "scheduled":
    case "custom_emoji":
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

/** Resolves when it is worth asking the server again. */
function nextAttempt(attempt: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onVisible = (): void => {
      if (document.visibilityState === "visible") {
        done();
      }
    };
    const timer = setTimeout(done, computeReconnectDelay(attempt));
    function done(): void {
      clearTimeout(timer);
      window.removeEventListener("online", done);
      document.removeEventListener("visibilitychange", onVisible);
      signal.removeEventListener("abort", done);
      resolve();
    }
    window.addEventListener("online", done);
    document.addEventListener("visibilitychange", onVisible);
    signal.addEventListener("abort", done);
  });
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
 * Top-level SPA flow: shows the Device copy when there is one, asks
 * once for the setup state, the session, and what the first screen needs, and
 * routes to setup, the sign-in screen, the public invite and reset pages, or the
 * authenticated shell. Apart from the Device copy, no protected screen renders
 * without an active session. While the copy is on screen no request but the
 * opening one is sent, and its answer updates the same screen in place.
 * Public `/invite` and `/reset` are available before sign-in; `/reset` is also
 * available to signed-in visitors so they can complete a reset (all sessions
 * are revoked on success and the User is sent to sign-in). Admin screens are
 * allowlisted only when the matching capability is present. Signed-in Members
 * may open the Channel directory, Channel routes, and DM routes; `/setup` still
 * comes first on an unconfigured deployment.
 */
export function App(): React.JSX.Element {
  const { pathname, search, navigate } = useAppRouter();
  const [state, setState] = useState<AppState>({ phase: "starting" });
  const openingRef = useRef<{ controller: AbortController; hold: RequestHold } | null>(null);
  const openingCountRef = useRef(0);
  const phaseRef = useRef(state.phase);
  phaseRef.current = state.phase;
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = state.phase === "authenticated" ? state.session.user.id : null;
  const [bootAttempt, setBootAttempt] = useState(0);
  const [signInNotice, setSignInNotice] = useState<string | null>(null);
  // Whether "Forgot password?" is offered. The opening answer says so.
  const [emailEnabled, setEmailEnabled] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const hold = holdRequests();
    openingRef.current = { controller, hold };
    openingCountRef.current += 1;
    const opening = openingCountRef.current;
    setState({ phase: "starting" });

    /** Nobody is signed in here: the pages that show now may send requests. */
    function endWith(next: AppState): void {
      hold.drop();
      setState(next);
    }

    async function boot(): Promise<void> {
      const currentAddress = (): OpeningAddress => {
        const { pathname, search } = window.location;
        return { pathname, search };
      };
      dropOpeningAnswers();
      const first = currentAddress();
      const route = parseAppRoute(first.pathname, first.search);
      // Before the server is asked, so that a wipe after its answer is noticed.
      const start = await deviceCopy.open(route);
      if (signal.aborted) {
        return;
      }
      if (start.signOutPending && !(await finishSignOut())) {
        if (!signal.aborted) {
          endWith({ phase: "unauthenticated" });
        }
        return;
      }
      if (signal.aborted) {
        return;
      }
      const saved =
        start.saved !== null &&
        route.kind !== "reset" &&
        canVisitAuthenticatedRoute(route, start.saved.shell.session.capabilities)
          ? start.saved
          : null;
      const draftsOf = (userId: string): Drafts =>
        createDrafts({
          saved: start.drafts?.userId === userId ? start.drafts.list : [],
          onSave: (draft) => void deviceCopy.saveDraft(draft),
        });
      let drafts = saved === null ? null : draftsOf(saved.shell.session.user.id);
      setState(
        saved === null || drafts === null
          ? { phase: "loading" }
          : {
              phase: "authenticated",
              opening,
              session: saved.shell.session,
              openedMark: null,
              saved,
              drafts,
              serverReached: true,
            },
      );
      const setServerReached = (serverReached: boolean): void =>
        setState((current) =>
          current.phase === "authenticated" ? { ...current, serverReached } : current,
        );

      for (let attempt = 0; ; attempt += 1) {
        const address = currentAddress();
        const slowTimer = setTimeout(() => setServerReached(false), SLOW_ANSWER_MS);
        let answer: OpeningResponse;
        try {
          answer = await requestOpening(address, signal);
        } catch (error) {
          if (signal.aborted) {
            return;
          }
          if (saved === null) {
            endWith({
              phase: "error",
              message:
                error instanceof Error ? error.message : "Could not load Confab. Please try again.",
            });
            return;
          }
          hold.refuseChanges();
          setServerReached(false);
          await nextAttempt(attempt, signal);
          if (signal.aborted) {
            return;
          }
          continue;
        } finally {
          clearTimeout(slowTimer);
        }
        if (signal.aborted) {
          return;
        }

        const { setupRequired, emailEnabled, opened } = answer;
        setEmailEnabled(emailEnabled);
        if (setupRequired || opened === null) {
          endWith({ phase: setupRequired ? "setup" : "unauthenticated" });
          await deviceCopy.wipe();
          return;
        }
        if (
          (attempt > 0 || startedKeptBuild()) &&
          (await replaceOldBuild(drafts?.hasUnsaved() ?? false))
        ) {
          return;
        }
        if (signal.aborted) {
          return;
        }
        const { session, mark: openedMark, keepsDeviceCopy } = opened;
        deviceCopy.begin(session, keepsDeviceCopy);
        applyOpening(address, opened);
        if (drafts !== null && saved?.shell.session.user.id === session.user.id) {
          setState((current) =>
            current.phase === "authenticated"
              ? { ...current, session, openedMark, serverReached: true }
              : current,
          );
          hold.release();
        } else {
          openingCountRef.current += 1;
          drafts = draftsOf(session.user.id);
          endWith({
            phase: "authenticated",
            opening: openingCountRef.current,
            session,
            openedMark,
            saved: null,
            drafts,
            serverReached: true,
          });
        }
        drafts.startSaving();
        if (keepsDeviceCopy) {
          keepBuildForLater();
        }
        return;
      }
    }

    void boot();
    return () => {
      controller.abort();
      hold.drop();
    };
  }, [bootAttempt]);

  /** Stops an opening under way, whose answer would be about a session that has ended. */
  const stopOpening = useCallback((): void => {
    openingRef.current?.controller.abort();
    openingRef.current?.hold.drop();
    dropOpeningAnswers();
  }, []);

  // Signing in opens Confab like a reload does, so the first screen again needs one request.
  const handleAuthenticated = useCallback((): void => {
    setSignInNotice(null);
    setState({ phase: "starting" });
    navigate(HOME_PATH, { replace: true });
    void deviceCopy.startOver().then(() => setBootAttempt((attempt) => attempt + 1));
  }, [navigate]);

  const handleSignedOut = useCallback((): void => {
    stopOpening();
    void deviceCopy.wipe();
    setSignInNotice(null);
    setState({ phase: "unauthenticated" });
    navigate(SIGN_IN_PATH, { replace: true });
  }, [navigate, stopOpening]);

  const handleResetComplete = useCallback((): void => {
    // All sessions for the reset User were revoked; send the User to sign-in
    // with the new password.
    stopOpening();
    void deviceCopy.wipe();
    setState({ phase: "unauthenticated" });
    setSignInNotice(RESET_COMPLETE_NOTICE);
    navigate(SIGN_IN_PATH, { replace: true });
  }, [navigate, stopOpening]);

  // Another tab ended the session that this one shows. Open again, to see what is true now.
  useEffect(
    () =>
      deviceCopy.onEndedElsewhere(() => {
        if (phaseRef.current === "authenticated") {
          setBootAttempt((attempt) => attempt + 1);
        }
      }),
    [],
  );

  const drafts = state.phase === "authenticated" ? state.drafts : null;
  useEffect(
    () => (drafts === null ? undefined : deviceCopy.onDraftSavedElsewhere(drafts.take)),
    [drafts],
  );

  // The Member signed out while the server could not be reached. Tell it as soon as it can be.
  const [signOutPending, setSignOutPending] = useState(false);
  useEffect(() => {
    if (state.phase !== "unauthenticated" || !isSignOutPending()) {
      setSignOutPending(false);
      return;
    }
    setSignOutPending(true);
    const controller = new AbortController();
    const attempt = async (): Promise<void> => {
      if (!(await finishSignOut()) || controller.signal.aborted) {
        return;
      }
      controller.abort();
      clearInterval(timer);
      setSignOutPending(false);
      const { pathname, search } = window.location;
      const answer = await requestOpening({ pathname, search }).catch(() => null);
      if (answer !== null) {
        setEmailEnabled(answer.emailEnabled);
      }
    };
    const timer = setInterval(() => void attempt(), SIGN_OUT_RETRY_MS);
    window.addEventListener("online", () => void attempt(), { signal: controller.signal });
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [state.phase]);

  const handleSessionChange = useCallback((session: AuthSessionResponse): void => {
    if (userIdRef.current !== null && userIdRef.current !== session.user.id) {
      // Someone else signed in with this browser meanwhile.
      setBootAttempt((attempt) => attempt + 1);
      return;
    }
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

  const opened = state.phase === "authenticated" && state.openedMark !== null;
  const serverReached = state.phase !== "authenticated" || state.serverReached;
  const connection = useMemo(() => ({ opened, serverReached }), [opened, serverReached]);

  if (state.phase === "starting") {
    return <></>;
  }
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
        notice={signOutPending ? SIGN_OUT_PENDING_NOTICE : signInNotice}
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
      key={state.opening}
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
            <ConnectionProvider value={connection}>
              <AppShell
                session={state.session}
                saved={state.saved}
                drafts={state.drafts}
                pathname={pathname}
                search={search}
                onNavigate={navigate}
                onSessionChange={handleSessionChange}
                onSignedOut={handleSignedOut}
              />
            </ConnectionProvider>
          </ContextMenuProvider>
        </PresenceProvider>
      </UserIdentityProvider>
    </RealtimeProvider>
  );
}
