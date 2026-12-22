import { useEffect, useMemo, useSyncExternalStore } from "react";

import type { ChannelMembersSnapshot, ChannelMembersStore } from "./channel-members";
import { useOpenedConversations } from "./opened-conversations-context";

export interface OpenChannelMembers extends ChannelMembersSnapshot {
  store: ChannelMembersStore;
}

const NOT_JOINED: ChannelMembersSnapshot = { members: null, error: null };
const noSubscription = (): (() => void) => () => undefined;

/** The member list of the open Channel; null until a joined Channel is open. */
export function useChannelMembers(channelId: string | null): OpenChannelMembers | null {
  const opened = useOpenedConversations();
  const store = channelId === null ? null : opened.get(channelId).members;
  useEffect(() => {
    store?.resume();
    return () => store?.pause();
  }, [store]);
  const snapshot = useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.getSnapshot ?? (() => NOT_JOINED),
  );
  return useMemo(() => (store === null ? null : { ...snapshot, store }), [snapshot, store]);
}
