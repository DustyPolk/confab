/** Opens one Whiteboard or Note, and follows its name and version. */
import { useCallback, useEffect, useRef, useState } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import { ApiRequestError } from "./api";
import { useRealtime } from "./realtime";
import type { ChannelContentHandlers } from "./use-live-resource";

/** What was first loaded. From then on the editor holds the current content. */
export interface LoadedContent<TDetail> {
  detail: TDetail;
  /** Connections seen before the load, to notice one that was lost since. */
  reconnectCount: number;
}

export interface OpenContent<TItem, TDetail> {
  loaded: LoadedContent<TDetail> | null;
  /** The newest known name and version. */
  item: TItem | null;
  gone: boolean;
  error: string | null;
  retry: () => void;
  received: (item: TItem) => void;
  lost: (error: ApiRequestError) => void;
}

/** `load` and `select` must keep their identity between renders. */
export function useOpenContent<TItem extends { version: number }, TDetail>(
  id: string,
  load: (id: string, signal: AbortSignal) => Promise<{ item: TItem; detail: TDetail }>,
  /** What an event says about this item (`item` null once deleted), or null. */
  select: (event: RealtimeEvent, id: string) => { item: TItem | null } | null,
  handlers: ChannelContentHandlers,
): OpenContent<TItem, TDetail> {
  const { subscribe, reconnectCount } = useRealtime();
  const [loaded, setLoaded] = useState<LoadedContent<TDetail> | null>(null);
  const [item, setItem] = useState<TItem | null>(null);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const received = useCallback((incoming: TItem) => {
    setItem((current) =>
      current === null || incoming.version >= current.version ? incoming : current,
    );
  }, []);

  const lost = useCallback((caught: ApiRequestError) => {
    if (caught.status === 401) {
      handlersRef.current.onSignedOut();
      return;
    }
    setGone(true);
    void handlersRef.current.onAccessLost();
  }, []);

  useEffect(
    () =>
      subscribe((event) => {
        const selected = select(event, id);
        if (selected === null) {
          return;
        }
        if (selected.item === null) {
          setGone(true);
        } else {
          received(selected.item);
        }
      }),
    [subscribe, id, select, received],
  );

  const isLoaded = loaded !== null;
  useEffect(() => {
    // Once loaded, the open editor catches up by itself after a reconnect.
    if (isLoaded) {
      return;
    }
    const controller = new AbortController();
    setError(null);
    load(id, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          received(result.item);
          setLoaded({ detail: result.detail, reconnectCount });
        }
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (caught instanceof ApiRequestError && [401, 403, 404].includes(caught.status)) {
          lost(caught);
          return;
        }
        setError(
          caught instanceof ApiRequestError ? caught.message : "Could not load. Please try again.",
        );
      });
    return () => controller.abort();
  }, [isLoaded, id, load, attempt, reconnectCount, received, lost]);

  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  return { loaded, item, gone, error, retry, received, lost };
}
