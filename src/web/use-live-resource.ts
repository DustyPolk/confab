/** Loading for the screens inside a Channel, kept live by realtime events. */
import { useCallback, useEffect, useRef, useState } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import { ApiRequestError } from "./api";
import { useRealtime } from "./realtime";

export interface ChannelContentHandlers {
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
}

/** Loading, loaded, or known not to exist (any more). */
type Loaded<T> = { status: "loading" } | { status: "ready"; value: T } | { status: "gone" };

function ready<T>(value: T | null): Loaded<T> {
  return value === null ? { status: "gone" } : { status: "ready", value };
}

export interface LiveResource<T> {
  value: T | null;
  error: string | null;
  /** The resource does not exist, or no longer does. */
  gone: boolean;
  /** Loads again, keeping what is on screen meanwhile. */
  retry: () => void;
  /** Applies a local change if something is loaded. */
  change: (update: (value: T) => T) => void;
}

/**
 * Loads a value and folds realtime events into it. Events that arrive while a
 * load is in flight are applied again on top of its result, so a snapshot read
 * just before a change cannot hide that change.
 */
export function useLiveResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  applyEvent: (value: T, event: RealtimeEvent) => T | null,
  handlers: ChannelContentHandlers,
): LiveResource<T> {
  const { subscribe, reconnectCount } = useRealtime();
  const [loaded, setLoaded] = useState<Loaded<T>>({ status: "loading" });
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const pendingEvents = useRef<RealtimeEvent[] | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(
    () =>
      subscribe((event) => {
        pendingEvents.current?.push(event);
        setLoaded((current) =>
          current.status === "ready" ? ready(applyEvent(current.value, event)) : current,
        );
      }),
    [subscribe, applyEvent],
  );

  // A different resource must not show the previous one while it loads.
  useEffect(() => setLoaded({ status: "loading" }), [load]);

  useEffect(() => {
    const controller = new AbortController();
    const events: RealtimeEvent[] = [];
    pendingEvents.current = events;
    setError(null);
    load(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return;
        }
        let next: T | null = result;
        for (const event of events) {
          next = next === null ? null : applyEvent(next, event);
        }
        setLoaded(ready(next));
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (caught instanceof ApiRequestError && caught.status === 401) {
          handlersRef.current.onSignedOut();
          return;
        }
        if (caught instanceof ApiRequestError && (caught.status === 403 || caught.status === 404)) {
          setLoaded({ status: "gone" });
          void handlersRef.current.onAccessLost();
          return;
        }
        setError(
          caught instanceof ApiRequestError ? caught.message : "Could not load. Please try again.",
        );
      })
      .finally(() => {
        if (pendingEvents.current === events) {
          pendingEvents.current = null;
        }
      });
    return () => controller.abort();
  }, [load, applyEvent, attempt, reconnectCount]);

  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const change = useCallback((update: (value: T) => T) => {
    setLoaded((current) =>
      current.status === "ready" ? { status: "ready", value: update(current.value) } : current,
    );
  }, []);
  return {
    value: loaded.status === "ready" ? loaded.value : null,
    gone: loaded.status === "gone",
    error,
    retry,
    change,
  };
}
