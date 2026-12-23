/**
 * Pure viewer-specific Thread indicator state for the main timeline.
 *
 * Root Messages carry viewer-specific `threadParticipant` and `unreadReplyCount`
 * fields computed by the server. Live updates arrive through
 * `read-state.updated` events and read responses, which carry the server-side
 * ordering fields (`readRevision`, `readSequence`, `latestSequence`). The timeline keeps this
 * small overlay map keyed by root Message ID so a live read-state change is
 * never overwritten by an older Message snapshot (for example an in-flight
 * fetch or a late edit/reaction event) and so `ThreadSummary` stays the shared,
 * viewer-neutral versioned summary it has always been.
 */
import type { Message, ThreadReadState } from "../shared/api";
import { isNewerReadState, type ReadStateOrder } from "../shared/read-state";

export interface RootThreadViewerState {
  threadParticipant: boolean;
  unreadReplyCount: number;
  /**
   * Server ordering for an ordered read-state update; null for a seed from a
   * Message snapshot (first page load, reconnect, or a newly created root).
   */
  order: ReadStateOrder | null;
}

export type RootThreadViewerStates = Readonly<Record<string, RootThreadViewerState>>;

/**
 * Seeds viewer state for root Messages that are not yet known in `states`.
 * Replies are ignored, existing entries (including live read-state updates) are
 * never overwritten, and the input map is returned unchanged when nothing is
 * added.
 */
export function seedRootThreadViewerStates(
  states: RootThreadViewerStates,
  messages: readonly Message[],
): RootThreadViewerStates {
  let next: Record<string, RootThreadViewerState> | null = null;
  for (const message of messages) {
    if (message.rootMessageId !== null || states[message.id] !== undefined) {
      continue;
    }
    next ??= { ...states };
    next[message.id] = {
      threadParticipant: message.threadParticipant,
      unreadReplyCount: message.unreadReplyCount,
      order: null,
    };
  }
  return next ?? states;
}

/**
 * Rebuilds viewer state from a fresh authoritative page (reconnect or gap
 * resync) so missed read-state events cannot leave stale indicators.
 */
export function replaceRootThreadViewerStatesFromMessages(
  messages: readonly Message[],
): RootThreadViewerStates {
  return seedRootThreadViewerStates({}, messages);
}

/**
 * Applies an ordered Thread read state (a `read-state.updated` event, a Thread
 * read response, or a Thread fetch's `threadState`). States are merged by
 * revision, then `(latestSequence, readSequence)`, so a stale event or late HTTP response never
 * regresses a newer read position or unread count; ties accept the incoming
 * state so replayed events stay idempotent.
 *
 * A non-participant state removes participation: it clears any existing
 * participant overlay when its `latestSequence` is not older than the known
 * frontier (a stale snapshot from an older frontier is ignored). This is how a
 * mention-only participant's root indicator disappears live after an edit or
 * Tombstone releases their participation, and it also lets a later
 * re-mention restore a participant state at the same frontier.
 */
export function applyThreadReadStateToViewerStates(
  states: RootThreadViewerStates,
  state: ThreadReadState,
): RootThreadViewerStates {
  const existing = states[state.rootMessageId];
  const incomingOrder: ReadStateOrder = {
    readRevision: state.readRevision,
    readSequence: state.readSequence,
    latestSequence: state.latestSequence,
  };
  if (state.participant === false) {
    if (existing !== undefined && existing.order !== null) {
      if (incomingOrder.latestSequence < existing.order.latestSequence) {
        return states;
      }
      if (
        existing.threadParticipant === false &&
        existing.order.latestSequence === incomingOrder.latestSequence &&
        existing.order.readSequence === null
      ) {
        return states;
      }
    }
    return {
      ...states,
      [state.rootMessageId]: {
        threadParticipant: false,
        unreadReplyCount: 0,
        order: incomingOrder,
      },
    };
  }
  if (existing !== undefined && existing.order !== null && !isNewerReadState(existing.order, incomingOrder)) {
    return states;
  }
  return {
    ...states,
    [state.rootMessageId]: {
      threadParticipant: state.participant,
      unreadReplyCount: state.unreadReplyCount,
      order: incomingOrder,
    },
  };
}

export interface ViewerThreadIndicator {
  threadParticipant: boolean;
  unreadReplyCount: number;
}

/**
 * Resolves the indicator fields to render for one Message: an explicit viewer
 * overlay entry when known, otherwise the Message's own server-computed fields
 * (Replies always report non-participant with zero unread Replies).
 */
export function viewerThreadStateForRoot(
  states: RootThreadViewerStates,
  message: Pick<Message, "id" | "rootMessageId" | "threadParticipant" | "unreadReplyCount">,
): ViewerThreadIndicator {
  const state = states[message.id];
  if (state !== undefined) {
    return {
      threadParticipant: state.threadParticipant,
      unreadReplyCount: state.unreadReplyCount,
    };
  }
  if (message.rootMessageId !== null) {
    return { threadParticipant: false, unreadReplyCount: 0 };
  }
  return {
    threadParticipant: message.threadParticipant,
    unreadReplyCount: message.unreadReplyCount,
  };
}
