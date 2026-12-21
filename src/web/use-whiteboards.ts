/** Loads a Channel's Whiteboards, or opens one of them. */
import { useCallback, useEffect, useRef, useState } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import type { Whiteboard, WhiteboardDetailResponse } from "../shared/whiteboards";
import { ApiRequestError } from "./api";
import { useRealtime } from "./realtime";
import { useLiveResource, type ChannelContentHandlers } from "./use-live-resource";
import { applyWhiteboardListEvent, newerWhiteboard, upsertWhiteboard } from "./whiteboard-state";
import { createWhiteboard, fetchWhiteboard, fetchWhiteboards } from "./whiteboards-api";

export interface WhiteboardList {
  whiteboards: readonly Whiteboard[] | null;
  error: string | null;
  retry: () => void;
  create: (name: string) => Promise<Whiteboard>;
}

export function useWhiteboardList(
  channelId: string,
  handlers: ChannelContentHandlers,
): WhiteboardList {
  const load = useCallback(
    async (signal: AbortSignal): Promise<readonly Whiteboard[]> =>
      (await fetchWhiteboards(channelId, signal)).whiteboards,
    [channelId],
  );
  const applyEvent = useCallback(
    (whiteboards: readonly Whiteboard[], event: RealtimeEvent) =>
      applyWhiteboardListEvent(whiteboards, channelId, event),
    [channelId],
  );
  const { value, error, retry, change } = useLiveResource(load, applyEvent, handlers);
  const create = useCallback(
    async (name: string): Promise<Whiteboard> => {
      const { whiteboard } = await createWhiteboard(channelId, name);
      change((whiteboards) => upsertWhiteboard(whiteboards, whiteboard));
      return whiteboard;
    },
    [channelId, change],
  );
  return { whiteboards: value, error, retry, create };
}

/** The drawing as first loaded. From then on the editor holds the current one. */
export interface LoadedDrawing {
  detail: WhiteboardDetailResponse;
  /** Connections seen before the load, to notice one that was lost since. */
  reconnectCount: number;
}

export interface OpenWhiteboard {
  drawing: LoadedDrawing | null;
  /** The newest known name and version. */
  whiteboard: Whiteboard | null;
  gone: boolean;
  error: string | null;
  retry: () => void;
  received: (whiteboard: Whiteboard) => void;
  lost: (error: ApiRequestError) => void;
}

export function useOpenWhiteboard(
  whiteboardId: string,
  handlers: ChannelContentHandlers,
): OpenWhiteboard {
  const { subscribe, reconnectCount } = useRealtime();
  const [drawing, setDrawing] = useState<LoadedDrawing | null>(null);
  const [whiteboard, setWhiteboard] = useState<Whiteboard | null>(null);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const received = useCallback((incoming: Whiteboard) => {
    setWhiteboard((current) =>
      current === null ? incoming : newerWhiteboard(current, incoming),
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
        if (event.type !== "whiteboard.updated" || event.payload.whiteboardId !== whiteboardId) {
          return;
        }
        if (event.payload.whiteboard === null) {
          setGone(true);
        } else {
          received(event.payload.whiteboard);
        }
      }),
    [subscribe, whiteboardId, received],
  );

  const loaded = drawing !== null;
  useEffect(() => {
    // Once loaded, the open editor catches up by itself after a reconnect.
    if (loaded) {
      return;
    }
    const controller = new AbortController();
    setError(null);
    fetchWhiteboard(whiteboardId, null, controller.signal)
      .then((detail) => {
        if (!controller.signal.aborted) {
          received(detail.whiteboard);
          setDrawing({ detail, reconnectCount });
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
  }, [loaded, whiteboardId, attempt, reconnectCount, received, lost]);

  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  return { drawing, whiteboard, gone, error, retry, received, lost };
}
