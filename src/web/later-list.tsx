/**
 * Which Messages are on the Member's Later list, with their Reminders, for the
 * Message menu, the mark, and the sidebar, and the changes to them. The list
 * itself is `LaterListPage.tsx`.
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

import type { Reminder } from "../shared/api";
import type { PushPayload } from "../shared/push";
import { formatUnreadBadgeCount } from "../shared/read-state";
import { ApiRequestError, fetchLaterIds, removeFromLater, saveForLater } from "./api";
import { BookmarkIcon } from "./Icons";
import {
  applyEventToLaterIds,
  countDue,
  toLaterIds,
  withId,
  withoutId,
  type LaterIds,
} from "./later-list-state";
import { useWebTransport } from "./realtime";
import { ReminderDialog } from "./ReminderDialog";
import { reminderText } from "./reminder-times";
import { handleSpaLinkClick } from "./router";
import { useLiveResourceStore } from "./use-live-resource";

const NOTICE_VISIBLE_MS = 5_000;
const DUE_NOTICE_VISIBLE_MS = 20_000;

export interface LaterList {
  isSaved(messageId: string): boolean;
  reminderOf(messageId: string): Reminder | null;
  dueCount(): number;
  subscribe(listener: () => void): () => void;
  /** Puts the Message on the list, or takes it off, and tells the Member how that went. */
  toggle(messageId: string): void;
  /** Sets the Reminder, which also saves the Message, or removes it with null. */
  remind(messageId: string, at: Date | null): void;
  /** Asks for a date and time first. */
  pickReminder(messageId: string): void;
  /** Shows a short note over the shell. */
  announce(notice: LaterNotice): void;
}

export interface LaterNotice {
  text: string;
  failed: boolean;
  /** Where "Open" leads, for a Reminder that came due. */
  path?: string;
}

const LaterListContext = createContext<LaterList | null>(null);

export const LaterListProvider = LaterListContext.Provider;

/** Null outside the shell. */
export function useLaterList(): LaterList | null {
  return useContext(LaterListContext);
}

const loadIds = async (signal: AbortSignal): Promise<LaterIds> =>
  toLaterIds(await fetchLaterIds(signal));
const NO_IDS: LaterIds = new Map();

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
  /** Whether this device shows notifications. */
  notifies: () => boolean,
): {
  list: LaterList;
  notice: LaterNotice | null;
  closeNotice: () => void;
  dialog: React.JSX.Element | null;
} {
  const [notice, setNotice] = useState<LaterNotice | null>(null);
  const store = useLiveResourceStore(
    opened ? loadIds : null,
    applyEventToLaterIds,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true },
  );
  useConversationGained(conversations, store.refresh);

  const { realtime } = useWebTransport();
  useEffect(
    () =>
      realtime.subscribe((event) => {
        if (event.type === "later.updated" && event.payload.alert !== null) {
          setNotice(dueNotice(event.payload.alert));
        }
      }),
    [realtime],
  );

  useEffect(() => {
    if (notice === null) {
      return undefined;
    }
    const timer = window.setTimeout(
      () => setNotice(null),
      notice.path === undefined ? NOTICE_VISIBLE_MS : DUE_NOTICE_VISIBLE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [notice]);

  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  const notifiesRef = useRef(notifies);
  notifiesRef.current = notifies;
  const reportFailure = useCallback((caught: unknown): void => {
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
  }, []);
  const toggle = useCallback(
    async (messageId: string): Promise<void> => {
      // Undefined when it is not on the list.
      const before = store.getSnapshot().value?.get(messageId);
      const save = before === undefined;
      store.change(
        (ids) => (save ? withId(ids, messageId, null) : withoutId(ids, messageId)),
        NO_IDS,
      );
      try {
        await (save ? saveForLater(messageId) : removeFromLater(messageId));
        setNotice({ text: save ? "Saved for later." : "Removed from Later.", failed: false });
      } catch (caught) {
        store.change((ids) =>
          before === undefined ? withoutId(ids, messageId) : withId(ids, messageId, before),
        );
        reportFailure(caught);
      }
    },
    [store, reportFailure],
  );
  const remind = useCallback(
    async (messageId: string, at: Date | null): Promise<void> => {
      try {
        const { reminder } = await saveForLater(messageId, {
          remindAt: at?.toISOString() ?? null,
        });
        store.change((ids) => withId(ids, messageId, reminder), NO_IDS);
        setNotice({
          text:
            reminder === null
              ? "Reminder removed."
              : `Reminder set for ${reminderText(reminder.at)}.${
                  notifiesRef.current()
                    ? ""
                    : " Notifications are off on this device, so it will show only inside Confab."
                }`,
          failed: false,
        });
      } catch (caught) {
        reportFailure(caught);
      }
    },
    [store, reportFailure],
  );
  /** The Message that the dialog asks a time for. */
  const [picking, setPicking] = useState<string | null>(null);

  const list = useMemo<LaterList>(
    () => ({
      isSaved: (messageId) => store.getSnapshot().value?.has(messageId) ?? false,
      reminderOf: (messageId) => store.getSnapshot().value?.get(messageId) ?? null,
      dueCount: () => countDue(store.getSnapshot().value ?? NO_IDS),
      subscribe: store.subscribe,
      toggle: (messageId) => void toggle(messageId),
      remind: (messageId, at) => void remind(messageId, at),
      pickReminder: setPicking,
      announce: setNotice,
    }),
    [store, toggle, remind],
  );
  const dialog =
    picking === null ? null : (
      <ReminderDialog
        current={list.reminderOf(picking)?.at ?? null}
        onChoose={(at) => list.remind(picking, at)}
        onClose={() => setPicking(null)}
      />
    );
  return { list, notice, closeNotice: () => setNotice(null), dialog };
}

const dueNotice = ({ title, body, path }: PushPayload): LaterNotice => ({
  text: `${title} · ${body}`,
  failed: false,
  path,
});

/** The note about the last change. It stays in the page, so that a screen reader says it. */
export function LaterNoticeRegion({
  notice,
  onClose,
  onNavigate,
}: {
  notice: LaterNotice | null;
  onClose: () => void;
  onNavigate: (path: string) => void;
}): React.JSX.Element {
  const path = notice?.path;
  return (
    <div className="later-notice-region" role="status" data-testid="later-notice">
      {notice === null ? null : (
        <span className={`later-notice${notice.failed ? " later-notice--failed" : ""}`}>
          <span className="later-notice-text">{notice.text}</span>
          {path === undefined ? null : (
            <a
              href={path}
              onClick={(event) => {
                handleSpaLinkClick(event, path, onNavigate);
                onClose();
              }}
            >
              Open
            </a>
          )}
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
  const reminder = useSyncExternalStore(
    list?.subscribe ?? noSubscription,
    () => list?.reminderOf(messageId) ?? null,
  );
  return saved ? (
    <span
      className="message-pinned-badge"
      data-testid="message-later-mark"
      title="On your Later list. Only you see this."
    >
      <BookmarkIcon size={11} />
      <span>
        Later
        {reminder === null ? "" : reminder.due ? " · due" : ` · ${reminderText(reminder.at)}`}
      </span>
    </span>
  ) : null;
}

/** How many Reminders are due, beside "Later" in the sidebar. */
export function LaterDueBadge(): React.JSX.Element | null {
  const list = useLaterList();
  const count = useSyncExternalStore(
    list?.subscribe ?? noSubscription,
    () => list?.dueCount() ?? 0,
  );
  if (count === 0) {
    return null;
  }
  const label = count === 1 ? "1 reminder due" : `${count} reminders due`;
  return (
    <span className="mention-badge" data-testid="later-due-badge" aria-label={label} title={label}>
      {formatUnreadBadgeCount(count)}
    </span>
  );
}
