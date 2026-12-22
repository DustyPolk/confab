/**
 * Presentation-free live loading: loads a value, folds realtime events into it,
 * and loads it again after a reconnect.
 *
 * Events that arrive while a load is in flight are applied again on top of its
 * result, so a snapshot read just before a change cannot hide that change.
 */
import type { RealtimeEvent } from "../shared/realtime";
import { ApiRequestError, type WebRealtimePort } from "./transport";

export interface LiveResourceSnapshot<T> {
  readonly value: T | null;
  readonly error: string | null;
  /** The resource does not exist, or no longer does. */
  readonly gone: boolean;
}

export interface LiveResourceOptions<T> {
  realtime: WebRealtimePort;
  load: (signal: AbortSignal) => Promise<T>;
  /** The value after an event, or null when the event says it no longer exists. */
  applyEvent: (value: T, event: RealtimeEvent) => T | null;
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
  /** After a reconnect, `refresh` instead of `retry`. */
  quietReconnect?: boolean;
}

export interface LiveResourceStore<T> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): LiveResourceSnapshot<T>;
  /** Starts loading and following events. Does nothing when already connected. */
  connect(): void;
  dispose(): void;
  /** Loads again, keeping what is on screen meanwhile, and shows a failure. */
  retry(): void;
  /**
   * Loads again in the background: a failure shows only when nothing is loaded.
   * A 401 still signs out, and lost access still ends in `gone`.
   */
  refresh(): void;
  /** Applies a local change if something is loaded. */
  change(update: (value: T) => T): void;
}

export function createLiveResource<T>(options: LiveResourceOptions<T>): LiveResourceStore<T> {
  const { realtime, load, applyEvent } = options;
  const listeners = new Set<() => void>();
  let snapshot: LiveResourceSnapshot<T> = { value: null, error: null, gone: false };
  let inFlight: { controller: AbortController; events: RealtimeEvent[] } | null = null;
  let disconnect: (() => void) | null = null;

  function publish(next: Partial<LiveResourceSnapshot<T>>): void {
    const merged = { ...snapshot, ...next };
    if (
      merged.value === snapshot.value &&
      merged.error === snapshot.error &&
      merged.gone === snapshot.gone
    ) {
      return;
    }
    snapshot = merged;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function handleEvent(event: RealtimeEvent): void {
    inFlight?.events.push(event);
    if (snapshot.value !== null) {
      const value = applyEvent(snapshot.value, event);
      publish({ value, gone: value === null });
    }
  }

  function handleFailure(caught: unknown, quiet: boolean): void {
    if (caught instanceof ApiRequestError && caught.status === 401) {
      options.onSignedOut();
      return;
    }
    if (caught instanceof ApiRequestError && (caught.status === 403 || caught.status === 404)) {
      publish({ value: null, error: null, gone: true });
      void options.onAccessLost();
      return;
    }
    if (quiet && snapshot.value !== null) {
      return;
    }
    publish({
      error:
        caught instanceof ApiRequestError ? caught.message : "Could not load. Please try again.",
    });
  }

  async function start(quiet: boolean): Promise<void> {
    if (disconnect === null) {
      return;
    }
    inFlight?.controller.abort();
    const request = { controller: new AbortController(), events: [] as RealtimeEvent[] };
    inFlight = request;
    if (!quiet) {
      publish({ error: null });
    }
    try {
      let value: T | null = await load(request.controller.signal);
      if (inFlight !== request) {
        return;
      }
      inFlight = null;
      for (const event of request.events) {
        value = value === null ? null : applyEvent(value, event);
      }
      publish({ value, error: null, gone: value === null });
    } catch (caught) {
      if (inFlight !== request) {
        return;
      }
      inFlight = null;
      handleFailure(caught, quiet);
    }
  }

  const retry = (): void => void start(false);
  const refresh = (): void => void start(true);

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    connect() {
      if (disconnect !== null) {
        return;
      }
      const stops = [
        realtime.subscribe(handleEvent),
        realtime.onReconnect(options.quietReconnect === true ? refresh : retry),
      ];
      disconnect = () => stops.forEach((stop) => stop());
      retry();
    },
    dispose() {
      disconnect?.();
      disconnect = null;
      inFlight?.controller.abort();
      inFlight = null;
    },
    retry,
    refresh,
    change(update) {
      if (snapshot.value !== null) {
        publish({ value: update(snapshot.value) });
      }
    },
  };
}
