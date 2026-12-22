/** The React hook for a live resource, for any screen that loads something and keeps it live. */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import {
  createLiveResource,
  type AccessEndHandlers,
  type LiveResourceOptions,
  type LiveResourceSnapshot,
  type LiveResourceStore,
} from "./live-resource";
import { useWebTransport } from "./realtime";

export type LiveResource<T> = LiveResourceSnapshot<T> &
  Pick<LiveResourceStore<T>, "retry" | "refresh" | "change">;

type LiveResourceHookOptions<T> = Pick<LiveResourceOptions<T>, "keepContent" | "needsRefresh">;

const loadNothing = (): Promise<never> => Promise.reject(new Error("Nothing to load."));

/**
 * Keeps the live resource (`live-resource.ts`) behind `load` up to date for as
 * long as the caller is on screen, without redrawing the caller. It stays empty
 * while `load` is null. `load`, `applyEvent`, and `needsRefresh` must keep their identity between
 * renders: a new one starts over, without what was on screen.
 */
export function useLiveResourceStore<T>(
  load: ((signal: AbortSignal) => Promise<T>) | null,
  applyEvent: (value: T, event: RealtimeEvent) => T | null,
  handlers: AccessEndHandlers,
  { keepContent = false, needsRefresh }: LiveResourceHookOptions<T> = {},
): LiveResourceStore<T> {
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
        onAccessLost: (caught) => handlersRef.current.onAccessLost(caught),
        keepContent,
        needsRefresh,
      }),
    [realtime, load, applyEvent, keepContent, needsRefresh],
  );
  useEffect(() => {
    if (load !== null) {
      store.connect();
    }
    return () => store.dispose();
  }, [store, load]);
  return store;
}

/** What a live resource holds now. Redraws the caller when that changes. */
export function useLiveResourceValue<T>(store: LiveResourceStore<T>): LiveResource<T> {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { ...snapshot, retry: store.retry, refresh: store.refresh, change: store.change };
}

/** A live resource that is loaded and shown by the same screen. */
export function useLiveResource<T>(
  load: ((signal: AbortSignal) => Promise<T>) | null,
  applyEvent: (value: T, event: RealtimeEvent) => T | null,
  handlers: AccessEndHandlers,
  options: LiveResourceHookOptions<T> = {},
): LiveResource<T> {
  return useLiveResourceValue(useLiveResourceStore(load, applyEvent, handlers, options));
}

/** Tries again when a screen opens on a resource that failed to load earlier. */
export function useRetryAfterFailure<T>(store: LiveResourceStore<T>): void {
  useEffect(() => {
    if (store.getSnapshot().error !== null) {
      store.retry();
    }
  }, [store]);
}
