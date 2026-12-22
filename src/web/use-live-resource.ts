/** Loading for the screens inside a Channel, kept live by realtime events. */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import {
  createLiveResource,
  type LiveResourceOptions,
  type LiveResourceSnapshot,
  type LiveResourceStore,
} from "./live-resource";
import { useWebTransport } from "./realtime";

export interface ChannelContentHandlers {
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
}

export type LiveResource<T> = LiveResourceSnapshot<T> &
  Pick<LiveResourceStore<T>, "retry" | "refresh" | "change">;

const loadNothing = (): Promise<never> => Promise.reject(new Error("Nothing to load."));

/**
 * The live resource (`live-resource.ts`) behind `load`, or an empty one while
 * `load` is null. `load` and `applyEvent` must keep their identity between
 * renders: a new one starts over, without what was on screen.
 */
export function useLiveResource<T>(
  load: ((signal: AbortSignal) => Promise<T>) | null,
  applyEvent: (value: T, event: RealtimeEvent) => T | null,
  handlers: ChannelContentHandlers,
  {
    quietReconnect = false,
    keepOnAccessLost = false,
  }: Pick<LiveResourceOptions<T>, "quietReconnect" | "keepOnAccessLost"> = {},
): LiveResource<T> {
  const { realtime } = useWebTransport();
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const store = useMemo(
    () =>
      createLiveResource<T>({
        realtime,
        load: load ?? loadNothing,
        applyEvent,
        onSignedOut: () => handlersRef.current.onSignedOut(),
        onAccessLost: () => handlersRef.current.onAccessLost(),
        quietReconnect,
        keepOnAccessLost,
      }),
    [realtime, load, applyEvent, quietReconnect, keepOnAccessLost],
  );
  useEffect(() => {
    if (load !== null) {
      store.connect();
    }
    return () => store.dispose();
  }, [store, load]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { ...snapshot, retry: store.retry, refresh: store.refresh, change: store.change };
}
