import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type { AuthSessionResponse, MemberDirectoryEntry } from "../shared/api";
import { useWebTransport } from "./realtime";
import type { WebRealtimePort } from "./transport";
import {
  EMPTY_USER_IDENTITY_PROJECTION,
  createUserIdentityStore,
  type UserIdentityProjection,
} from "./user-identity-store";

const UserIdentityContext = createContext<UserIdentityProjection>(
  EMPTY_USER_IDENTITY_PROJECTION,
);

/**
 * Returns the live shell-level User identity projection (`resolveUser`,
 * `resolveDisplayName`, `get`) so every view resolves current Display names
 * and Avatars uniformly without ad-hoc session overrides.
 */
export function useUserIdentity(): UserIdentityProjection {
  return useContext(UserIdentityContext);
}

export interface UserIdentityProviderProps {
  session: AuthSessionResponse;
  /** Optional realtime port override; defaults to the enclosing `RealtimeProvider`. */
  realtime?: WebRealtimePort;
  /** Called when a remote `user.updated` event updates the signed-in User (multi-tab sync). */
  onCurrentUserUpdated?: (user: MemberDirectoryEntry) => void;
  children: ReactNode;
}

/**
 * Shell-level provider for live User identity projection. Bridges the
 * presentation-free `UserIdentityStore` to React via `useSyncExternalStore`,
 * syncing `session.user` before paint and detaching realtime listeners cleanly
 * on unmount or sign-out.
 */
export function UserIdentityProvider({
  session,
  realtime,
  onCurrentUserUpdated,
  children,
}: UserIdentityProviderProps): React.JSX.Element {
  const defaultTransport = useWebTransport();
  const effectiveRealtime = realtime ?? defaultTransport.realtime;

  const userRef = useRef(session.user);
  userRef.current = session.user;
  const store = useMemo(
    () =>
      createUserIdentityStore({
        realtime: effectiveRealtime,
        // Handed over later, this would render everything a second time.
        initialUser: userRef.current,
        deferConnect: true,
      }),
    [effectiveRealtime],
  );

  useEffect(() => {
    store.setOnCurrentUserUpdated(onCurrentUserUpdated);
  }, [store, onCurrentUserUpdated]);

  useEffect(() => {
    store.connect();
    return () => {
      store.dispose();
    };
  }, [store]);

  useLayoutEffect(() => {
    store.syncSession(session.user);
  }, [store, session.user]);

  const projection = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );

  return (
    <UserIdentityContext.Provider value={projection}>
      {children}
    </UserIdentityContext.Provider>
  );
}
