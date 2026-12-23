/**
 * Everyone's Custom status, for the emoji beside names and the texts, and the
 * changes to the Member's own. The dialog is `CustomStatusDialog.tsx`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";

import type { CustomStatus } from "../shared/api";
import { clearCustomStatus, fetchCustomStatuses, setCustomStatus } from "./api";
import {
  applyEventToCustomStatuses,
  describeStatus,
  nextEndMs,
  statusEmoji,
  toCustomStatuses,
  withStatus,
  withoutEnded,
  type CustomStatuses,
} from "./custom-status-state";
import { useLiveResourceStore } from "./use-live-resource";

/** A device that slept may run a long timer late, so the ends are looked at this often. */
const LONGEST_WAIT_MS = 60_000;

export interface CustomStatusSource {
  /** The one that counts now, or null. */
  of(userId: string): CustomStatus | null;
  subscribe(listener: () => void): () => void;
}

const CustomStatusContext = createContext<CustomStatusSource | null>(null);

export const CustomStatusProvider = CustomStatusContext.Provider;

const loadStatuses = async (signal: AbortSignal): Promise<CustomStatuses> =>
  withoutEnded(toCustomStatuses(await fetchCustomStatuses(signal)), Date.now());
const NO_STATUSES: CustomStatuses = new Map();

/**
 * The shell's Custom statuses. They come with the answer that opens Confab, so
 * `opened` says when they are there. Until then, as on a Device copy, nobody has one.
 */
export function useCustomStatusSource(
  opened: boolean,
  ownUserId: string,
  onSignedOut: () => void,
): {
  source: CustomStatusSource;
  setOwn: (customStatus: CustomStatus) => Promise<void>;
  clearOwn: () => Promise<void>;
} {
  const store = useLiveResourceStore(
    opened ? loadStatuses : null,
    applyEventToCustomStatuses,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true },
  );

  useEffect(() => {
    let timer: number | undefined;
    const wait = (): void => {
      window.clearTimeout(timer);
      const next = nextEndMs(store.getSnapshot().value ?? NO_STATUSES);
      if (next !== null) {
        const waitMs = Math.min(Math.max(next - Date.now(), 0), LONGEST_WAIT_MS);
        timer = window.setTimeout(removeEnded, waitMs);
      }
    };
    const removeEnded = (): void => {
      store.change((statuses) => withoutEnded(statuses, Date.now()));
      wait();
    };
    const stop = store.subscribe(wait);
    document.addEventListener("visibilitychange", removeEnded);
    window.addEventListener("focus", removeEnded);
    wait();
    return () => {
      stop();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", removeEnded);
      window.removeEventListener("focus", removeEnded);
    };
  }, [store]);

  const source = useMemo<CustomStatusSource>(
    () => ({
      of: (userId) => store.getSnapshot().value?.get(userId) ?? null,
      subscribe: store.subscribe,
    }),
    [store],
  );
  const setOwn = useCallback(
    async (customStatus: CustomStatus): Promise<void> => {
      const saved = (await setCustomStatus(customStatus)).customStatus;
      store.change((statuses) => withStatus(statuses, ownUserId, saved), NO_STATUSES);
    },
    [store, ownUserId],
  );
  const clearOwn = useCallback(async (): Promise<void> => {
    await clearCustomStatus();
    store.change((statuses) => withStatus(statuses, ownUserId, null));
  }, [store, ownUserId]);
  return { source, setOwn, clearOwn };
}

const noSubscription = (): (() => void) => () => undefined;

/** One User's Custom status. Redraws only the caller, and only when that one changes. */
export function useCustomStatus(userId: string): CustomStatus | null {
  const source = useContext(CustomStatusContext);
  return useSyncExternalStore(
    source?.subscribe ?? noSubscription,
    () => source?.of(userId) ?? null,
  );
}

/** The emoji beside a name. Its text shows when pointing at it, and screen readers hear it. */
export function CustomStatusMark({ userId }: { userId: string }): React.JSX.Element | null {
  const status = useCustomStatus(userId);
  if (status === null) {
    return null;
  }
  const description = describeStatus(status, new Date());
  return (
    <span
      className="custom-status-mark"
      role="img"
      aria-label={`Custom status: ${description}`}
      title={description}
      data-testid="custom-status-mark"
    >
      {statusEmoji(status)}
    </span>
  );
}

/**
 * The text under a name that has its emoji beside it. The emoji says it to a
 * screen reader already.
 */
export function CustomStatusText({
  userId,
  className,
}: {
  userId: string;
  className: string;
}): React.JSX.Element | null {
  const status = useCustomStatus(userId);
  return status === null || status.text === "" ? null : (
    <span
      className={`custom-status-text ${className}`}
      aria-hidden="true"
      data-testid="custom-status-text"
    >
      {status.text}
    </span>
  );
}
