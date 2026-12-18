import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ConversationPin } from "../shared/api";
import {
  ApiRequestError,
  fetchConversationPins,
  pinMessage as apiPinMessage,
  unpinMessage as apiUnpinMessage,
} from "./api";
import { useRealtime } from "./realtime";

export interface UseConversationPinsOptions {
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
}

export interface ConversationPinsController {
  readonly pins: ConversationPin[] | null;
  readonly pinCount: number;
  readonly pinnedMessageIds: ReadonlySet<string>;
  readonly loading: boolean;
  readonly error: string | null;
  readonly retry: () => void;
  readonly pinMessage: (messageId: string) => Promise<void>;
  readonly unpinMessage: (messageId: string) => Promise<void>;
}

/**
 * Loads and live-syncs Conversation Pins for one Conversation.
 *
 * Refreshes on initial open, WebSocket reconnect, and matching `pin.updated`
 * realtime frames, and folds matching `message.updated` / `message.deleted`
 * events immediately so edited pinned Messages reflect fresh text and deleted
 * Messages vanish without flicker.
 */
export function useConversationPins(
  conversationId: string | null,
  { onSignedOut, onAccessLost }: UseConversationPinsOptions,
): ConversationPinsController {
  const { subscribe, reconnectCount } = useRealtime();
  const [pins, setPins] = useState<ConversationPin[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const requestSeqRef = useRef(0);
  const seenReconnectRef = useRef(reconnectCount);

  const loadPins = useCallback(
    async (
      targetConversationId: string,
      options: { signal?: AbortSignal; silent?: boolean } = {},
    ): Promise<void> => {
      const seq = ++requestSeqRef.current;
      if (!options.silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const result = await fetchConversationPins(targetConversationId, options.signal);
        if (options.signal?.aborted === true || seq !== requestSeqRef.current) {
          return;
        }
        setPins(result.pins);
        setError(null);
      } catch (caught) {
        if (options.signal?.aborted === true || seq !== requestSeqRef.current) {
          return;
        }
        if (caught instanceof ApiRequestError) {
          if (caught.status === 401) {
            onSignedOut();
            return;
          }
          if (!options.silent) {
            setError(caught.message);
          }
          if (caught.status === 403 || caught.status === 404) {
            await onAccessLost();
          }
          return;
        }
        if (!options.silent) {
          setError("Could not load pinned messages. Please try again.");
        }
      } finally {
        if (!options.silent && seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [onAccessLost, onSignedOut],
  );

  useEffect(() => {
    if (conversationId === null) {
      requestSeqRef.current += 1;
      setPins(null);
      setLoading(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setPins(null);
    void loadPins(conversationId, { signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [conversationId, attempt, loadPins]);

  useEffect(() => {
    if (reconnectCount === seenReconnectRef.current) {
      return;
    }
    seenReconnectRef.current = reconnectCount;
    if (conversationId === null) {
      return;
    }
    const controller = new AbortController();
    void loadPins(conversationId, { signal: controller.signal, silent: true });
    return () => {
      controller.abort();
    };
  }, [conversationId, reconnectCount, loadPins]);

  useEffect(() => {
    if (conversationId === null) {
      return;
    }
    return subscribe((event) => {
      if (event.type === "pin.updated" && event.payload.conversationId === conversationId) {
        if (event.payload.action === "unpinned") {
          setPins((current) =>
            current === null
              ? current
              : current.filter((pin) => pin.message.id !== event.payload.messageId),
          );
        }
        void loadPins(conversationId, { silent: true });
        return;
      }
      if (event.type === "message.updated" && event.payload.conversationId === conversationId) {
        setPins((current) => {
          if (current === null) {
            return current;
          }
          let changed = false;
          const next = current.map((pin) => {
            if (pin.message.id !== event.payload.message.id) {
              return pin;
            }
            changed = true;
            return { ...pin, message: event.payload.message };
          });
          return changed ? next : current;
        });
        return;
      }
      if (event.type === "message.deleted" && event.payload.conversationId === conversationId) {
        setPins((current) => {
          if (current === null) {
            return current;
          }
          const next = current.filter((pin) => pin.message.id !== event.payload.message.id);
          return next.length === current.length ? current : next;
        });
      }
    });
  }, [conversationId, loadPins, subscribe]);

  const pinMessage = useCallback(
    async (messageId: string): Promise<void> => {
      if (conversationId === null) {
        return;
      }
      try {
        const result = await apiPinMessage(conversationId, messageId);
        setPins((current) => {
          const filtered = (current ?? []).filter((pin) => pin.message.id !== result.pin.message.id);
          return [result.pin, ...filtered];
        });
      } catch (caught) {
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
      }
    },
    [conversationId, onAccessLost, onSignedOut],
  );

  const unpinMessage = useCallback(
    async (messageId: string): Promise<void> => {
      if (conversationId === null) {
        return;
      }
      try {
        await apiUnpinMessage(conversationId, messageId);
        setPins((current) =>
          current === null ? current : current.filter((pin) => pin.message.id !== messageId),
        );
      } catch (caught) {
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
      }
    },
    [conversationId, onAccessLost, onSignedOut],
  );

  const retry = useCallback((): void => {
    setAttempt((current) => current + 1);
  }, []);

  const pinnedMessageIds = useMemo(
    () => new Set((pins ?? []).map((pin) => pin.message.id)),
    [pins],
  );

  return {
    pins,
    pinCount: pins?.length ?? 0,
    pinnedMessageIds,
    loading,
    error,
    retry,
    pinMessage,
    unpinMessage,
  };
}
