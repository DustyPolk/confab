import { useEffect, useMemo, useSyncExternalStore } from "react";

import {
  createChannelMembersStore,
  type ChannelMembersSnapshot,
  type ChannelMembersStore,
} from "./channel-members";
import type { AccessEndHandlers } from "./live-resource";
import { useWebTransport } from "./realtime";

export interface OpenChannelMembers extends ChannelMembersSnapshot {
  store: ChannelMembersStore;
}

const NOT_JOINED: ChannelMembersSnapshot = { members: null, error: null };
const noSubscription = (): (() => void) => () => undefined;

/** Keeps the member list of the open Channel; null until a joined Channel is open. */
export function useChannelMembers(
  channelId: string | null,
  { onSignedOut, onAccessLost }: AccessEndHandlers,
): OpenChannelMembers | null {
  const transport = useWebTransport();
  const store = useMemo(
    () => (channelId === null ? null : createChannelMembersStore({ transport, channelId })),
    [transport, channelId],
  );
  useEffect(() => {
    store?.setHandlers({ onSignedOut, onAccessLost });
  }, [store, onSignedOut, onAccessLost]);
  useEffect(() => {
    store?.connect();
    return () => store?.dispose();
  }, [store]);
  const snapshot = useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.getSnapshot ?? (() => NOT_JOINED),
  );
  return useMemo(() => (store === null ? null : { ...snapshot, store }), [snapshot, store]);
}
