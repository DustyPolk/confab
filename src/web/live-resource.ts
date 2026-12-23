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

/** What a screen does when a request shows that the session or access has ended. */
export interface AccessEndHandlers {
  onSignedOut: () => void;
  /** `caught` is what the server answered, when it was a request that was refused. */
  onAccessLost: (caught?: unknown) => Promise<void>;
}

export interface LiveResourceOptions<T> extends AccessEndHandlers {
  realtime: WebRealtimePort;
  load: (signal: AbortSignal) => Promise<T>;
  /** The value after an event, or null when the event says it no longer exists. */
  applyEvent: (value: T, event: RealtimeEvent) => T | null;
  /**
   * Whether an event announces a change that it does not carry, so it takes a
   * `refresh`. `value` is what was loaded before the event, or null.
   */
  needsRefresh?: (event: RealtimeEvent, value: T | null) => boolean;
  /**
   * Keep what is on screen through trouble. A reconnect does a `refresh` instead
   * of a `retry`, and a 403 or 404 is, besides being reported, like any other
   * failure: a load shows the server's message instead of ending in `gone`.
   */
  keepContent?: boolean;
}

export interface LiveResourceStore<T> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): LiveResourceSnapshot<T>;
  /** Starts loading and following events. Does nothing when already connected. */
  connect(): void;
  dispose(): void;
  /** Off screen: keeps following events, and leaves every load for `resume`. */
  pause(): void;
  /** On screen again: connects, or loads what was missed or failed meanwhile. */
  resume(): void;
  /** Loads again, keeping what is on screen meanwhile, and shows a failure. */
  retry(): void;
  /**
   * Loads again in the background: a failure shows only when nothing was loaded.
   * A 401 still signs out, and lost access is still reported.
   */
  refresh(): void;
  /** Applies a local change to what is loaded, or to `ifNotLoaded` when that is given. */
  change(update: (value: T) => T, ifNotLoaded?: T): void;
}

export function createLiveResource<T>(options: LiveResourceOptions<T>): LiveResourceStore<T> {
  const { realtime, load, applyEvent } = options;
  const listeners = new Set<() => void>();
  let snapshot: LiveResourceSnapshot<T> = { value: null, error: null, gone: false };
  /** False while `value` holds only local changes, which a failure must not pass off as all. */
  let loaded = false;
  let inFlight: { controller: AbortController; events: RealtimeEvent[] } | null = null;
  let disconnect: (() => void) | null = null;
  let paused = false;
  /** What is loaded may be out of date, so `resume` loads again. */
  let outdated = false;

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
    const before = snapshot.value;
    if (before !== null) {
      const value = applyEvent(before, event);
      publish({ value, gone: value === null });
    }
    if (options.needsRefresh?.(event, before) === true) {
      refresh();
    }
  }

  function handleFailure(caught: unknown, quiet: boolean): void {
    if (caught instanceof ApiRequestError && caught.status === 401) {
      options.onSignedOut();
      return;
    }
    const accessLost =
      caught instanceof ApiRequestError && (caught.status === 403 || caught.status === 404);
    if (accessLost && options.keepContent !== true) {
      publish({ value: null, error: null, gone: true });
    } else if (!quiet || !loaded || snapshot.value === null) {
      publish({
        error:
          caught instanceof ApiRequestError ? caught.message : "Could not load. Please try again.",
      });
    }
    if (accessLost) {
      void options.onAccessLost(caught);
    }
  }

  async function start(quiet: boolean): Promise<void> {
    if (disconnect === null) {
      return;
    }
    inFlight?.controller.abort();
    const request = { controller: new AbortController(), events: [] as RealtimeEvent[] };
    inFlight = request;
    outdated = false;
    if (!quiet) {
      publish({ error: null });
    }
    try {
      let value: T | null = await load(request.controller.signal);
      if (inFlight !== request) {
        return;
      }
      inFlight = null;
      loaded = true;
      for (const event of request.events) {
        value = value === null ? null : applyEvent(value, event);
      }
      publish({ value, error: null, gone: value === null });
    } catch (caught) {
      if (inFlight !== request) {
        return;
      }
      inFlight = null;
      outdated = true;
      handleFailure(caught, quiet);
    }
  }

  function reload(quiet: boolean): void {
    if (paused) {
      outdated = true;
    } else {
      void start(quiet);
    }
  }

  const retry = (): void => reload(false);
  const refresh = (): void => reload(true);

  function connect(): void {
    if (disconnect !== null) {
      return;
    }
    const stops = [
      realtime.subscribe(handleEvent),
      realtime.onReconnect(options.keepContent === true ? refresh : retry),
    ];
    disconnect = () => stops.forEach((stop) => stop());
    retry();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    connect,
    dispose() {
      disconnect?.();
      disconnect = null;
      inFlight?.controller.abort();
      inFlight = null;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      if (disconnect === null) {
        connect();
      } else if (outdated) {
        reload(loaded);
      }
    },
    retry,
    refresh,
    change(update, ifNotLoaded) {
      const current = snapshot.value ?? ifNotLoaded;
      if (current !== undefined) {
        publish({ value: update(current) });
      }
    },
  };
}
