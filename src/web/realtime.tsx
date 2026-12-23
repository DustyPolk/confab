import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { AuthSessionResponse } from "../shared/api";
import {
  OPENED_QUERY_PARAM,
  PRESENCE_CHANGES,
  PRESENCE_QUERY_PARAM,
  REALTIME_CLOSE_CODES,
  REALTIME_PATH,
  buildRealtimeUrl,
  computeReconnectDelay,
  parseRealtimeEventJson,
  type RealtimeEvent,
} from "../shared/realtime";
import { createBrowserWebTransport, fetchSession } from "./api";
import { deviceCopy } from "./device-copy";
import { dropOpeningAnswers } from "./opening-answers";
import type {
  RealtimeConnectionStatus,
  WebRealtimePort,
  WebTransportPort,
} from "./transport";

export type RealtimeStatus = RealtimeConnectionStatus;

/**
 * One authenticated realtime connection per tab. The provider owns the
 * WebSocket lifecycle; consumers read the connection status, subscribe to
 * server-pushed events, and observe `reconnectCount` (or `onReconnect`) to
 * reconcile active Conversation history and live User identity after a
 * reconnect. Conversation summaries are refreshed by the shell in response to
 * events and reconnects.
 */
export interface RealtimeClient extends WebRealtimePort {
  readonly status: RealtimeStatus;
  /** Increments after every successful reconnect (never for the initial connect). */
  readonly reconnectCount: number;
}

const noopSubscribe = (): (() => void) => () => {};

const DEFAULT_REALTIME_PORT: WebRealtimePort = {
  subscribe: noopSubscribe,
  onReconnect: noopSubscribe,
};

const RealtimeContext = createContext<RealtimeClient>({
  status: "open",
  reconnectCount: 0,
  subscribe: noopSubscribe,
  onReconnect: noopSubscribe,
});

const WebTransportContext = createContext<WebTransportPort>(
  createBrowserWebTransport(DEFAULT_REALTIME_PORT),
);

export function useRealtime(): RealtimeClient {
  return useContext(RealtimeContext);
}

/**
 * Returns the stable shared Web transport-and-realtime port seam for the active
 * authenticated shell (backed by the browser HTTP client and live WebSocket).
 */
export function useWebTransport(): WebTransportPort {
  return useContext(WebTransportContext);
}

export interface RealtimeProviderProps {
  /** The mark of the answer that opened Confab. Null until it arrives: nothing connects before. */
  openedMark: string | null;
  /** Called with the refreshed session after a reconnect (rolling cookie renewed). */
  onSessionRefreshed: (session: AuthSessionResponse) => void;
  /** Called when the session is revoked, the Membership is deactivated, or re-auth fails. */
  onSignedOut: () => void;
  children: ReactNode;
}

/** Abandon a handshake that has not opened within this bound and retry with backoff. */
const CONNECT_TIMEOUT_MS = 10_000;

function detachSocket(ws: WebSocket): void {
  ws.onopen = null;
  ws.onmessage = null;
  ws.onclose = null;
  ws.onerror = null;
}

/**
 * Opens one authenticated WebSocket to the current origin while mounted. The
 * session cookie is sent by the browser automatically; the server validates
 * Origin and session before upgrading.
 *
 * Reconnect behavior:
 * - Any drop (network, server restart) closes the socket and retries with
 *   bounded exponential backoff plus jitter; the attempt counter resets on open.
 * - A handshake that fails before opening, or a revocation close (4001/4002),
 *   triggers an immediate auth re-check over HTTP: a revoked/deactivated
 *   session returns to sign-in, while a transient error keeps retrying.
 * - On a successful reconnect the provider re-fetches session state via
 *   `GET /api/auth/me` (rolling the session cookie), updates the session, and
 *   increments `reconnectCount` so the shell re-fetches Conversation summaries
 *   and the active timeline re-fetches its history (later Threads/Mentions too).
 * - The first connection hands back the mark of the opening answer. When the
 *   server says that something may have changed since (`opening.outdated`),
 *   the provider refreshes as after a reconnect, so nothing in between is missed.
 * - A prompt `session.revoked` notice triggers the same auth re-check without
 *   waiting for the WebSocket close handshake to finish.
 * - Unmounting or signing out closes the socket cleanly and cancels all timers.
 */
export function RealtimeProvider({
  openedMark,
  onSessionRefreshed,
  onSignedOut,
  children,
}: RealtimeProviderProps): React.JSX.Element {
  const [status, setStatus] = useState<RealtimeStatus>("connecting");
  const [reconnectCount, setReconnectCount] = useState(0);
  const listenersRef = useRef<Set<(event: RealtimeEvent) => void>>(new Set());
  const reconnectListenersRef = useRef<Set<() => void>>(new Set());
  const callbacksRef = useRef({ onSessionRefreshed, onSignedOut });
  callbacksRef.current = { onSessionRefreshed, onSignedOut };
  const openedMarkRef = useRef(openedMark);
  openedMarkRef.current = openedMark;
  const isOpened = openedMark !== null;

  const subscribe = useCallback((listener: (event: RealtimeEvent) => void): (() => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const onReconnect = useCallback((listener: () => void): (() => void) => {
    reconnectListenersRef.current.add(listener);
    return () => {
      reconnectListenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (!isOpened) {
      return;
    }
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let openedBefore = false;
    let authCheckInFlight = false;
    let reconnectRefreshInFlight = false;

    const clearConnectTimer = (): void => {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    const dispatch = (event: RealtimeEvent): void => {
      for (const listener of [...listenersRef.current]) {
        try {
          listener(event);
        } catch {
          // A subscriber must never break event delivery to the other subscribers.
        }
      }
    };

    const revalidate = async (): Promise<"valid" | "signed_out" | "error"> => {
      try {
        const current = await fetchSession();
        if (disposed) {
          return "error";
        }
        if (current === null) {
          callbacksRef.current.onSignedOut();
          return "signed_out";
        }
        callbacksRef.current.onSessionRefreshed(current);
        return "valid";
      } catch {
        return "error";
      }
    };

    const checkAfterRevocation = async (): Promise<void> => {
      if (authCheckInFlight) {
        return;
      }
      authCheckInFlight = true;
      try {
        const outcome = await revalidate();
        if (disposed || outcome === "signed_out") {
          return;
        }
        // The session survived (for example a rotation raced the notice): reconnect.
        scheduleReconnect();
      } finally {
        authCheckInFlight = false;
      }
    };

    const refreshAfterReconnect = async (): Promise<void> => {
      if (reconnectRefreshInFlight) {
        return;
      }
      reconnectRefreshInFlight = true;
      try {
        const outcome = await revalidate();
        if (disposed || outcome === "signed_out") {
          return;
        }
        // Even if the auth re-check failed transiently, re-fetching state lets
        // the shell/timeline surface a 401 or recover.
        dropOpeningAnswers();
        for (const listener of [...reconnectListenersRef.current]) {
          try {
            listener();
          } catch {
            // A reconnect subscriber must never break recovery for other subscribers.
          }
        }
        setReconnectCount((count) => count + 1);
      } finally {
        reconnectRefreshInFlight = false;
      }
    };

    function scheduleReconnect(): void {
      if (disposed || socket !== null || reconnectTimer !== null) {
        return;
      }
      const delay = computeReconnectDelay(attempt);
      attempt += 1;
      setStatus("reconnecting");
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    }

    function connect(): void {
      if (disposed || socket !== null) {
        return;
      }
      let ws: WebSocket;
      try {
        // Later connections refresh whatever is on screen, so only the first needs the mark.
        const query = new URLSearchParams({ [PRESENCE_QUERY_PARAM]: PRESENCE_CHANGES });
        if (!openedBefore) {
          query.set(OPENED_QUERY_PARAM, openedMarkRef.current ?? "");
        }
        const path = `${REALTIME_PATH}?${query}`;
        ws = new WebSocket(buildRealtimeUrl(window.location, path));
      } catch {
        scheduleReconnect();
        return;
      }
      socket = ws;
      let openedThisSocket = false;

      connectTimer = setTimeout(() => {
        if (disposed || socket !== ws || ws.readyState !== WebSocket.CONNECTING) {
          return;
        }
        socket = null;
        detachSocket(ws);
        try {
          ws.close();
        } catch {
          // A handshake that never opened may reject close; it is abandoned.
        }
        scheduleReconnect();
      }, CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        if (disposed || socket !== ws) {
          return;
        }
        openedThisSocket = true;
        clearConnectTimer();
        attempt = 0;
        setStatus("open");
        const isReconnect = openedBefore;
        openedBefore = true;
        if (isReconnect) {
          void refreshAfterReconnect();
        }
      };

      ws.onmessage = (event: MessageEvent) => {
        if (disposed || socket !== ws || typeof event.data !== "string") {
          return;
        }
        const parsed = parseRealtimeEventJson(event.data);
        if (parsed === null) {
          return;
        }
        if (parsed.type === "session.revoked") {
          void checkAfterRevocation();
        }
        if (parsed.type === "opening.outdated") {
          void refreshAfterReconnect();
          return;
        }
        deviceCopy.serverAnswered();
        // Who is online changes none of what the opening answer holds.
        if (!parsed.type.startsWith("presence.")) {
          dropOpeningAnswers();
        }
        dispatch(parsed);
      };

      ws.onclose = (event: CloseEvent) => {
        if (disposed || socket !== ws) {
          return;
        }
        socket = null;
        clearConnectTimer();
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        const revoked =
          event.code === REALTIME_CLOSE_CODES.sessionRevoked ||
          event.code === REALTIME_CLOSE_CODES.membershipDeactivated;
        if (revoked || !openedThisSocket) {
          // A revocation close or a failed handshake: re-check auth before
          // deciding whether to sign out or retry.
          void checkAfterRevocation();
          return;
        }
        scheduleReconnect();
      };

      ws.onerror = () => {
        // A close event follows and schedules the reconnect or auth re-check.
      };
    }

    connect();

    return () => {
      disposed = true;
      clearConnectTimer();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const current = socket;
      socket = null;
      if (current !== null) {
        detachSocket(current);
        try {
          current.close(1000, "client_closed");
        } catch {
          // The socket was already closing or closed.
        }
      }
    };
  }, [isOpened]);

  const realtimePort = useMemo<WebRealtimePort>(
    () => ({ subscribe, onReconnect }),
    [subscribe, onReconnect],
  );

  const transport = useMemo<WebTransportPort>(
    () => createBrowserWebTransport(realtimePort),
    [realtimePort],
  );

  const client = useMemo<RealtimeClient>(
    () => ({ status, reconnectCount, subscribe, onReconnect }),
    [status, reconnectCount, subscribe, onReconnect],
  );

  return (
    <WebTransportContext.Provider value={transport}>
      <RealtimeContext.Provider value={client}>{children}</RealtimeContext.Provider>
    </WebTransportContext.Provider>
  );
}
