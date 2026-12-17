import { useCallback, useEffect, useRef, useState } from "react";

import { parseOneTimeTokenFromFragment } from "../shared/one-time-token-link";
import { ApiRequestError } from "./api";

export interface FragmentTokenInspectResult {
  email: string;
  workspaceName: string;
  expiresAt: string;
}

export type FragmentTokenInspectionPhase =
  | { phase: "checking" }
  | { phase: "unavailable" }
  | { phase: "error"; message: string }
  | { phase: "ready"; email: string; workspaceName: string; expiresAt: string };

export interface UseFragmentTokenInspectionOptions {
  inspect: (token: string, signal: AbortSignal) => Promise<FragmentTokenInspectResult>;
  unavailableCode: string;
  fallbackErrorMessage: string;
}

export interface FragmentTokenInspectionState {
  token: string | null;
  phase: FragmentTokenInspectionPhase;
  retry: () => void;
  markUnavailable: () => void;
}

/** Reads a raw one-time token from the current URL fragment. */
function readTokenFromLocation(): string | null {
  return parseOneTimeTokenFromFragment(window.location.hash);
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
 * Shared fragment-scrubbing and token-inspection lifecycle for Invite and
 * password-reset landing pages.
 */
export function useFragmentTokenInspection(
  options: UseFragmentTokenInspectionOptions,
): FragmentTokenInspectionState {
  const [token, setToken] = useState<string | null>(() => readTokenFromLocation());
  const [phase, setPhase] = useState<FragmentTokenInspectionPhase>(() =>
    token === null ? { phase: "unavailable" } : { phase: "checking" },
  );
  const [inspectAttempt, setInspectAttempt] = useState(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // A fragment-only navigation (for example pasting a second link while already
  // on /invite or /reset) does not remount the page. Capture the new token from
  // the hashchange, scrub it from the address bar, and re-inspect.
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
    const currentToken = token;

    async function runInspection(): Promise<void> {
      const { inspect, unavailableCode, fallbackErrorMessage } = optionsRef.current;
      try {
        const result = await inspect(currentToken, controller.signal);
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
          (error.code === unavailableCode || error.status === 404)
        ) {
          setPhase({ phase: "unavailable" });
          return;
        }
        setPhase({
          phase: "error",
          message: error instanceof Error ? error.message : fallbackErrorMessage,
        });
      }
    }

    void runInspection();
    return () => {
      controller.abort();
    };
  }, [token, inspectAttempt]);

  const retry = useCallback((): void => {
    setInspectAttempt((attempt) => attempt + 1);
  }, []);

  const markUnavailable = useCallback((): void => {
    setPhase({ phase: "unavailable" });
  }, []);

  return { token, phase, retry, markUnavailable };
}
