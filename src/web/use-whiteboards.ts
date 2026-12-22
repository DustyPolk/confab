/** Loads a Channel's Whiteboards, or opens one of them. */
import { useCallback, useMemo } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import type { Whiteboard, WhiteboardDetailResponse } from "../shared/whiteboards";
import type { AccessEndHandlers, LiveResourceStore } from "./live-resource";
import {
  useLiveResourceStore,
  useLiveResourceValue,
  useRetryAfterFailure,
} from "./use-live-resource";
import { useOpenContent, type LoadedContent, type OpenContent } from "./use-open-content";
import { applyWhiteboardListEvent, upsertWhiteboard } from "./whiteboard-state";
import { createWhiteboard, fetchWhiteboard, fetchWhiteboards } from "./whiteboards-api";

export interface WhiteboardList {
  whiteboards: readonly Whiteboard[] | null;
  error: string | null;
  retry: () => void;
  create: (name: string) => Promise<Whiteboard>;
}

/** A Channel's Whiteboards, kept live by the Channel's page. Empty while `channelId` is null. */
export function useWhiteboardListStore(
  channelId: string | null,
  handlers: AccessEndHandlers,
): LiveResourceStore<readonly Whiteboard[]> {
  const load = useMemo(
    () =>
      channelId === null
        ? null
        : async (signal: AbortSignal): Promise<readonly Whiteboard[]> =>
            (await fetchWhiteboards(channelId, signal)).whiteboards,
    [channelId],
  );
  const applyEvent = useCallback(
    (whiteboards: readonly Whiteboard[], event: RealtimeEvent) =>
      channelId === null ? whiteboards : applyWhiteboardListEvent(whiteboards, channelId, event),
    [channelId],
  );
  return useLiveResourceStore(load, applyEvent, handlers);
}

export function useWhiteboardList(
  channelId: string,
  store: LiveResourceStore<readonly Whiteboard[]>,
): WhiteboardList {
  const { value, error, retry, change } = useLiveResourceValue(store);
  useRetryAfterFailure(store);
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

const selectWhiteboard = (event: RealtimeEvent, whiteboardId: string) =>
  event.type === "whiteboard.updated" && event.payload.whiteboardId === whiteboardId
    ? { item: event.payload.whiteboard }
    : null;
const loadWhiteboard = async (whiteboardId: string, signal: AbortSignal) => {
  const detail = await fetchWhiteboard(whiteboardId, null, signal);
  return { item: detail.whiteboard, detail };
};

/** The drawing as first loaded. From then on the editor holds the current one. */
export type LoadedDrawing = LoadedContent<WhiteboardDetailResponse>;

export function useOpenWhiteboard(
  whiteboardId: string,
  handlers: AccessEndHandlers,
): OpenContent<Whiteboard, WhiteboardDetailResponse> {
  return useOpenContent(whiteboardId, loadWhiteboard, selectWhiteboard, handlers);
}
