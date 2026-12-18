import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type { AuthSessionResponse } from "../shared/api";
import {
  EMPTY_PRESENCE_PROJECTION,
  createPresenceStore,
  type PresenceProjection,
} from "./presence-store";
import { useWebTransport } from "./realtime";
import type { WebRealtimePort } from "./transport";

const PresenceContext = createContext<PresenceProjection>(EMPTY_PRESENCE_PROJECTION);

/**
 * Returns the live shell-level Member Presence projection (`isOnline`,
 * `statusOf`, `onlineUserIds`) fed by `presence.snapshot` and
 * `presence.updated` realtime events.
 */
export function usePresence(): PresenceProjection {
  return useContext(PresenceContext);
}

export interface PresenceProviderProps {
  session: AuthSessionResponse;
  /** Optional realtime port override; defaults to the enclosing `RealtimeProvider`. */
  realtime?: WebRealtimePort;
  children: ReactNode;
}

/**
 * Shell-level provider for ephemeral Member Presence. Bridges the
 * presentation-free `PresenceStore` to React via `useSyncExternalStore`,
 * syncing `session.user.id` before paint and detaching realtime listeners
 * cleanly on unmount or sign-out.
 */
export function PresenceProvider({
  session,
  realtime,
  children,
}: PresenceProviderProps): React.JSX.Element {
  const defaultTransport = useWebTransport();
  const effectiveRealtime = realtime ?? defaultTransport.realtime;

  const store = useMemo(
    () =>
      createPresenceStore({
        realtime: effectiveRealtime,
        deferConnect: true,
      }),
    [effectiveRealtime],
  );

  useEffect(() => {
    store.connect();
    return () => {
      store.dispose();
    };
  }, [store]);

  useLayoutEffect(() => {
    store.syncSession(session.user.id);
  }, [store, session.user.id]);

  const projection = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );

  return <PresenceContext.Provider value={projection}>{children}</PresenceContext.Provider>;
}
