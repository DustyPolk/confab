import { useCallback, useEffect, useMemo } from "react";

import type { ConversationPin } from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";
import {
  ApiRequestError,
  fetchConversationPins,
  pinMessage as apiPinMessage,
  unpinMessage as apiUnpinMessage,
} from "./api";
import { applyPinEvent, withoutPin } from "./pin-state";
import { useRealtime } from "./realtime";
import { useLiveResource, type ChannelContentHandlers } from "./use-live-resource";

export interface ConversationPinsController {
  readonly pins: readonly ConversationPin[] | null;
  readonly pinCount: number;
  readonly pinnedMessageIds: ReadonlySet<string>;
  readonly loading: boolean;
  readonly error: string | null;
  readonly retry: () => void;
  readonly pinMessage: (messageId: string) => Promise<void>;
  readonly unpinMessage: (messageId: string) => Promise<void>;
}

/** Loads the Pins of one Conversation, or of none while its ID is null, and keeps them live. */
export function useConversationPins(
  conversationId: string | null,
  handlers: ChannelContentHandlers,
): ConversationPinsController {
  const { onSignedOut, onAccessLost } = handlers;
  const { subscribe } = useRealtime();
  const load = useMemo(
    () =>
      conversationId === null
        ? null
        : async (signal: AbortSignal): Promise<readonly ConversationPin[]> =>
            (await fetchConversationPins(conversationId, signal)).pins,
    [conversationId],
  );
  const applyEvent = useCallback(
    (pins: readonly ConversationPin[], event: RealtimeEvent) =>
      conversationId === null ? pins : applyPinEvent(pins, conversationId, event),
    [conversationId],
  );
  const {
    value: pins,
    error,
    gone,
    retry,
    refresh,
    change,
  } = useLiveResource(load, applyEvent, handlers, { quietReconnect: true });

  // The event says that a Pin was added, but does not carry it.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "pin.updated" && event.payload.conversationId === conversationId) {
          refresh();
        }
      }),
    [conversationId, refresh, subscribe],
  );

  /** Ends the session or the access that a refused request says is lost. */
  const handleRefusal = useCallback(
    async (caught: unknown): Promise<void> => {
      if (caught instanceof ApiRequestError) {
        if (caught.status === 401) {
          onSignedOut();
          return;
        }
        if (caught.status === 403 || caught.status === 404) {
          await onAccessLost();
        }
      }
      throw caught;
    },
    [onAccessLost, onSignedOut],
  );

  const pinMessage = useCallback(
    async (messageId: string): Promise<void> => {
      if (conversationId === null) {
        return;
      }
      try {
        const { pin } = await apiPinMessage(conversationId, messageId);
        change((current) => [pin, ...withoutPin(current, pin.message.id)]);
      } catch (caught) {
        await handleRefusal(caught);
      }
    },
    [conversationId, change, handleRefusal],
  );

  const unpinMessage = useCallback(
    async (messageId: string): Promise<void> => {
      if (conversationId === null) {
        return;
      }
      try {
        await apiUnpinMessage(conversationId, messageId);
        change((current) => withoutPin(current, messageId));
      } catch (caught) {
        await handleRefusal(caught);
      }
    },
    [conversationId, change, handleRefusal],
  );

  const pinnedMessageIds = useMemo(
    () => new Set((pins ?? []).map((pin) => pin.message.id)),
    [pins],
  );

  return {
    pins,
    pinCount: pins?.length ?? 0,
    pinnedMessageIds,
    loading: conversationId !== null && pins === null && error === null && !gone,
    error: gone ? "Could not load pinned messages. Please try again." : error,
    retry,
    pinMessage,
    unpinMessage,
  };
}
