import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import type { ConversationPin } from "../shared/api";
import {
  ApiRequestError,
  pinMessage as apiPinMessage,
  unpinMessage as apiUnpinMessage,
} from "./api";
import type { AccessEndHandlers, LiveResourceSnapshot } from "./live-resource";
import { useOpenedConversations } from "./opened-conversations-context";
import { withoutPin } from "./pin-state";

const NOTHING_OPEN: LiveResourceSnapshot<readonly ConversationPin[]> = {
  value: null,
  error: null,
  gone: false,
};
const noSubscription = (): (() => void) => () => undefined;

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

/** The live Pins of the open Conversation, or of none while its ID is null. */
export function useConversationPins(
  conversationId: string | null,
  handlers: AccessEndHandlers,
): ConversationPinsController {
  const { onSignedOut, onAccessLost } = handlers;
  const opened = useOpenedConversations();
  const store = conversationId === null ? null : opened.get(conversationId).pins;
  useEffect(() => {
    store?.resume();
    return () => store?.pause();
  }, [store]);
  const { value: pins, error } = useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.getSnapshot ?? (() => NOTHING_OPEN),
  );
  const retry = useCallback((): void => store?.retry(), [store]);

  /** Ends the session or the access that a refused request says is lost. */
  const handleRefusal = useCallback(
    async (caught: unknown): Promise<void> => {
      if (caught instanceof ApiRequestError) {
        if (caught.status === 401) {
          onSignedOut();
          return;
        }
        if (caught.status === 403 || caught.status === 404) {
          await onAccessLost(caught);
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
        store?.change((current) => [pin, ...withoutPin(current, pin.message.id)], []);
      } catch (caught) {
        await handleRefusal(caught);
      }
    },
    [conversationId, store, handleRefusal],
  );

  const unpinMessage = useCallback(
    async (messageId: string): Promise<void> => {
      if (conversationId === null) {
        return;
      }
      try {
        await apiUnpinMessage(conversationId, messageId);
        store?.change((current) => withoutPin(current, messageId));
      } catch (caught) {
        await handleRefusal(caught);
      }
    },
    [conversationId, store, handleRefusal],
  );

  const pinnedMessageIds = useMemo(
    () => new Set((pins ?? []).map((pin) => pin.message.id)),
    [pins],
  );

  return {
    pins,
    pinCount: pins?.length ?? 0,
    pinnedMessageIds,
    loading: conversationId !== null && pins === null && error === null,
    error,
    retry,
    pinMessage,
    unpinMessage,
  };
}
