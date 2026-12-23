/**
 * Which Messages are on the Member's Later list, for the Message menu and the
 * mark, and the two changes to it. The list itself is `LaterListPage.tsx`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { ApiRequestError, fetchLaterIds, removeFromLater, saveForLater } from "./api";
import { BookmarkIcon } from "./Icons";
import { applyEventToLaterIds, withId } from "./later-list-state";
import { useLiveResourceStore } from "./use-live-resource";

const NOTICE_VISIBLE_MS = 5_000;

export interface LaterList {
  isSaved(messageId: string): boolean;
  subscribe(listener: () => void): () => void;
  /** Puts the Message on the list, or takes it off, and tells the Member how that went. */
  toggle(messageId: string): void;
  /** Shows a short note over the shell. */
  announce(notice: LaterNotice): void;
}

export interface LaterNotice {
  text: string;
  failed: boolean;
}

const LaterListContext = createContext<LaterList | null>(null);

export const LaterListProvider = LaterListContext.Provider;

/** Null outside the shell. */
export function useLaterList(): LaterList | null {
  return useContext(LaterListContext);
}

const loadIds = async (signal: AbortSignal): Promise<ReadonlySet<string>> =>
  new Set((await fetchLaterIds(signal)).messageIds);
const NO_IDS: ReadonlySet<string> = new Set();

/** Calls `onGained` when a Conversation shows up in the Member's list that was not there before. */
export function useConversationGained(
  conversations: readonly { id: string }[] | null,
  onGained: () => void,
): void {
  const known = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (conversations === null) {
      return;
    }
    const before = known.current;
    known.current = new Set(conversations.map(({ id }) => id));
    if (before !== null && conversations.some(({ id }) => !before.has(id))) {
      onGained();
    }
  }, [conversations, onGained]);
}

/**
 * The shell's Later list. Its IDs come with the answer that opens Confab, so
 * `opened` says when they are there. Until then, as on a Device copy, nothing
 * counts as saved, and saving again does no harm.
 */
export function useLaterListSource(
  opened: boolean,
  conversations: readonly { id: string }[] | null,
  onSignedOut: () => void,
): { list: LaterList; notice: LaterNotice | null } {
  const [notice, setNotice] = useState<LaterNotice | null>(null);
  const store = useLiveResourceStore(
    opened ? loadIds : null,
    applyEventToLaterIds,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true },
  );
  useConversationGained(conversations, store.refresh);

  useEffect(() => {
    if (notice === null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setNotice(null), NOTICE_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  const toggle = useCallback(
    async (messageId: string): Promise<void> => {
      const save = store.getSnapshot().value?.has(messageId) !== true;
      store.change((ids) => withId(ids, messageId, save), NO_IDS);
      try {
        await (save ? saveForLater(messageId) : removeFromLater(messageId));
        setNotice({ text: save ? "Saved for later." : "Removed from Later.", failed: false });
      } catch (caught) {
        store.change((ids) => withId(ids, messageId, !save));
        if (caught instanceof ApiRequestError && caught.status === 401) {
          onSignedOutRef.current();
          return;
        }
        setNotice({
          text:
            caught instanceof ApiRequestError
              ? caught.message
              : "Could not change your Later list. Please try again.",
          failed: true,
        });
      }
    },
    [store],
  );

  const list = useMemo<LaterList>(
    () => ({
      isSaved: (messageId) => store.getSnapshot().value?.has(messageId) ?? false,
      subscribe: store.subscribe,
      toggle: (messageId) => void toggle(messageId),
      announce: setNotice,
    }),
    [store, toggle],
  );
  return { list, notice };
}

/** The note about the last change. It stays in the page, so that a screen reader says it. */
export function LaterNoticeRegion({ notice }: { notice: LaterNotice | null }): React.JSX.Element {
  return (
    <div className="later-notice-region" role="status" data-testid="later-notice">
      {notice === null ? null : (
        <span className={`later-notice${notice.failed ? " later-notice--failed" : ""}`}>
          {notice.text}
        </span>
      )}
    </div>
  );
}

const noSubscription = (): (() => void) => () => undefined;

/** The mark on a saved Message. Redraws only the row whose Message it is. */
export function LaterMark({ messageId }: { messageId: string }): React.JSX.Element | null {
  const list = useLaterList();
  const saved = useSyncExternalStore(
    list?.subscribe ?? noSubscription,
    () => list?.isSaved(messageId) ?? false,
  );
  return saved ? (
    <span
      className="message-pinned-badge"
      data-testid="message-later-mark"
      title="On your Later list. Only you see this."
    >
      <BookmarkIcon size={11} />
      <span>Later</span>
    </span>
  ) : null;
}
