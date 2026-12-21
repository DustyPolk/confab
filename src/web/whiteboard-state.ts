/** Pure state rules for the Whiteboard list: folding events in, newest copy wins. */
import type { RealtimeEvent } from "../shared/realtime";
import type { Whiteboard } from "../shared/whiteboards";

export function newerWhiteboard(current: Whiteboard, incoming: Whiteboard): Whiteboard {
  return incoming.version >= current.version ? incoming : current;
}

export function upsertWhiteboard(
  whiteboards: readonly Whiteboard[],
  whiteboard: Whiteboard,
): readonly Whiteboard[] {
  return whiteboards.some((entry) => entry.id === whiteboard.id)
    ? whiteboards.map((entry) =>
        entry.id === whiteboard.id ? newerWhiteboard(entry, whiteboard) : entry,
      )
    : [...whiteboards, whiteboard];
}

/** A Channel's Whiteboard list after an event. */
export function applyWhiteboardListEvent(
  whiteboards: readonly Whiteboard[],
  channelId: string,
  event: RealtimeEvent,
): readonly Whiteboard[] {
  if (event.type !== "whiteboard.updated" || event.payload.conversationId !== channelId) {
    return whiteboards;
  }
  const { whiteboard, whiteboardId } = event.payload;
  return whiteboard === null
    ? whiteboards.filter((entry) => entry.id !== whiteboardId)
    : upsertWhiteboard(whiteboards, whiteboard);
}
