/** Loads a Channel's Whiteboards, or opens one of them. */
import { useCallback } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import type { Whiteboard, WhiteboardDetailResponse } from "../shared/whiteboards";
import type { AccessEndHandlers } from "./live-resource";
import { useLiveResource } from "./use-live-resource";
import { useOpenContent, type LoadedContent, type OpenContent } from "./use-open-content";
import { applyWhiteboardListEvent, upsertWhiteboard } from "./whiteboard-state";
import { createWhiteboard, fetchWhiteboard, fetchWhiteboards } from "./whiteboards-api";

export interface WhiteboardList {
  whiteboards: readonly Whiteboard[] | null;
  error: string | null;
  retry: () => void;
  create: (name: string) => Promise<Whiteboard>;
}

export function useWhiteboardList(
  channelId: string,
  handlers: AccessEndHandlers,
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
