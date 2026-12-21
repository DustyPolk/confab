/** HTTP client for Channel Whiteboards. */
import type {
  DeleteWhiteboardResponse,
  SaveWhiteboardElementsResponse,
  WhiteboardDetailResponse,
  WhiteboardElement,
  WhiteboardListResponse,
  WhiteboardResponse,
} from "../shared/whiteboards";
import { requestJson } from "./api";

const whiteboardsPath = (channelId: string): string =>
  `/api/channels/${encodeURIComponent(channelId)}/whiteboards`;
const whiteboardPath = (whiteboardId: string): string =>
  `/api/whiteboards/${encodeURIComponent(whiteboardId)}`;

export function fetchWhiteboards(
  channelId: string,
  signal?: AbortSignal,
): Promise<WhiteboardListResponse> {
  return requestJson(whiteboardsPath(channelId), { method: "GET", signal });
}

export function createWhiteboard(channelId: string, name: string): Promise<WhiteboardResponse> {
  return requestJson(whiteboardsPath(channelId), {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

/** The whole Whiteboard, or with `since` only what changed after that version. */
export function fetchWhiteboard(
  whiteboardId: string,
  since: number | null,
  signal?: AbortSignal,
): Promise<WhiteboardDetailResponse> {
  const query = since === null ? "" : `?since=${since}`;
  return requestJson(`${whiteboardPath(whiteboardId)}${query}`, { method: "GET", signal });
}

export function renameWhiteboard(whiteboardId: string, name: string): Promise<WhiteboardResponse> {
  return requestJson(whiteboardPath(whiteboardId), {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export function deleteWhiteboard(whiteboardId: string): Promise<DeleteWhiteboardResponse> {
  return requestJson(whiteboardPath(whiteboardId), { method: "DELETE" });
}

export function saveWhiteboardElements(
  whiteboardId: string,
  elements: readonly WhiteboardElement[],
): Promise<SaveWhiteboardElementsResponse> {
  return requestJson(`${whiteboardPath(whiteboardId)}/elements`, {
    method: "POST",
    body: JSON.stringify({ elements }),
  });
}
