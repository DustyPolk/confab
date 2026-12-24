import { useCallback, useEffect, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  ConversationSummary,
  LaterEntry,
} from "../shared/api";
import { ApiRequestError, fetchLaterPage, removeFromLater, saveForLater } from "./api";
import { hasProfile } from "./author-profile";
import { AuthorBadge } from "./AuthorBadge";
import { useAppMenuActions } from "./context-menu/app-actions";
import { useContextMenuController } from "./context-menu/ContextMenuProvider";
import { buildReminderMenu } from "./context-menu/menus/reminder";
import { reminderMenuContext, resolveMessageRegionMenu } from "./context-menu/message-region";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { BellIcon, PaperclipIcon } from "./Icons";
import { useConversationGained, useLaterList, type LaterList } from "./later-list";
import {
  announcesEntry,
  applyEventToLaterPage,
  mergeEntries,
  withoutEntry,
  type LaterPage,
} from "./later-list-state";
import { MarkdownBody } from "./MarkdownBody";
import { messageDestination, threadSummary } from "./message-destination";
import { formatMessageTimestamp } from "./MessageItem";
import { reminderText } from "./reminder-times";
import { handleSpaLinkClick } from "./router";
import { useLiveResource } from "./use-live-resource";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";

/** How long "Undo" stays in the place of an entry that was taken off. */
const UNDO_VISIBLE_MS = 10_000;

export interface LaterListPageProps {
  session: AuthSessionResponse;
  conversations: readonly ConversationSummary[] | null;
  joinedChannels: readonly ChannelSummary[];
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

/**
 * The Later list: the Messages that the Member saved for themselves. The ones
 * whose Reminder is due come first, then the others, newest entry first. "Done" takes one off and leaves "Undo" in its place for a while.
 */
export function LaterListPage({
  session,
  conversations,
  joinedChannels,
  onNavigate,
  onSignedOut,
}: LaterListPageProps): React.JSX.Element {
  const identity = useUserIdentity();
  const appActions = useAppMenuActions();
  const later = useLaterList();
  const listRef = useRef<HTMLOListElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Loading again brings back as much as was on screen, so the list doesn't jump.
  const shownCount = useRef(0);
  const load = useCallback(async (signal: AbortSignal): Promise<LaterPage> => {
    let page: LaterPage = { entries: [], nextCursor: null };
    do {
      const next = await fetchLaterPage(page.nextCursor, signal);
      page = {
        entries: mergeEntries(page.entries, next.entries),
        nextCursor: next.nextCursor,
      };
    } while (page.nextCursor !== null && page.entries.length < shownCount.current);
    return page;
  }, []);
  const { value, error, retry, refresh, change } = useLiveResource(
    load,
    applyEventToLaterPage,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true, needsRefresh: announcesEntry },
  );
  useConversationGained(conversations, refresh);
  useEffect(() => {
    shownCount.current = value?.entries.length ?? 0;
  }, [value]);

  /** Entries that were taken off a moment ago and can still come back. */
  const [done, setDone] = useState<readonly LaterEntry[]>([]);
  const timers = useRef(new Map<string, number>());
  useEffect(() => {
    const running = timers.current;
    return () => running.forEach((timer) => window.clearTimeout(timer));
  }, []);

  const rowOf = (messageId: string): HTMLElement | null =>
    listRef.current?.querySelector<HTMLElement>(
      `[data-later-id="${CSS.escape(messageId)}"]`,
    ) ?? null;

  /** Moves the focus off a row that is about to go, so that the keyboard keeps its place. */
  function leaveRow(messageId: string): void {
    const row = rowOf(messageId);
    if (row !== null && row.contains(document.activeElement)) {
      const near = row.nextElementSibling ?? row.previousElementSibling;
      (near instanceof HTMLElement ? near : headingRef.current)?.focus();
    }
  }

  function forgetDone(messageId: string): void {
    window.clearTimeout(timers.current.get(messageId));
    timers.current.delete(messageId);
    setDone((current) => current.filter((entry) => entry.message.id !== messageId));
  }

  function offerUndo(messageId: string): void {
    timers.current.set(
      messageId,
      window.setTimeout(() => {
        leaveRow(messageId);
        forgetDone(messageId);
      }, UNDO_VISIBLE_MS),
    );
  }

  function reportFailure(caught: unknown): void {
    if (caught instanceof ApiRequestError && caught.status === 401) {
      onSignedOut();
      return;
    }
    later?.announce({
      text:
        caught instanceof ApiRequestError
          ? caught.message
          : "Could not change your Later list. Please try again.",
      failed: true,
    });
  }

  async function finish(entry: LaterEntry): Promise<void> {
    const { id } = entry.message;
    if (timers.current.has(id)) {
      return;
    }
    offerUndo(id);
    setDone((current) => [...current, entry]);
    try {
      await removeFromLater(id);
      change((page) => withoutEntry(page, id));
    } catch (caught) {
      forgetDone(id);
      // A Message that is gone or out of reach is off the list already.
      if (caught instanceof ApiRequestError && caught.status === 404) {
        change((page) => withoutEntry(page, id));
        return;
      }
      reportFailure(caught);
    }
  }

  const [undoing, setUndoing] = useState<string | null>(null);
  async function undo(entry: LaterEntry): Promise<void> {
    const { id } = entry.message;
    window.clearTimeout(timers.current.get(id));
    setUndoing(id);
    try {
      const { reminder } = await saveForLater(id, {
        savedAt: entry.savedAt,
        remindAt: entry.reminder?.at ?? null,
      });
      change((page) => ({
        ...page,
        entries: mergeEntries(page.entries, [{ ...entry, reminder }]),
      }));
      later?.announce({ text: "Back on your Later list.", failed: false });
      rowOf(id)?.focus();
      forgetDone(id);
    } catch (caught) {
      reportFailure(caught);
      if (caught instanceof ApiRequestError && caught.status === 404) {
        leaveRow(id);
        forgetDone(id);
      } else {
        offerUndo(id);
      }
    } finally {
      setUndoing(null);
    }
  }

  const [older, setOlder] = useState<"idle" | "loading" | "failed">("idle");
  async function loadOlder(cursor: string): Promise<void> {
    setOlder("loading");
    try {
      const next = await fetchLaterPage(cursor);
      // The list may have been loaded again meanwhile, and then it has its own next page.
      change((page) =>
        page.nextCursor === cursor
          ? {
              entries: mergeEntries(page.entries, next.entries),
              nextCursor: next.nextCursor,
            }
          : page,
      );
      setOlder("idle");
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      setOlder("failed");
    }
  }

  const shown = value === null ? null : mergeEntries(value.entries, done);
  const doneIds = new Set(done.map((entry) => entry.message.id));
  const findEntry = (messageId: string): LaterEntry | undefined =>
    value?.entries.find((entry) => entry.message.id === messageId);

  /** The entry whose Reminder the Member just changed, which may move it. */
  const reminded = useRef<string | null>(null);
  useEffect(() => {
    // Moving a row takes the focus off it. Give it back, so that the keyboard keeps its place.
    if (reminded.current !== null && document.activeElement === document.body) {
      rowOf(reminded.current)?.focus();
    }
    reminded.current = null;
  }, [value]);
  const reminders: Pick<LaterList, "reminderOf" | "remind" | "pickReminder"> = {
    reminderOf: (messageId) => findEntry(messageId)?.reminder ?? null,
    remind: (messageId, at) => {
      reminded.current = messageId;
      later?.remind(messageId, at);
    },
    pickReminder: (messageId) => {
      reminded.current = messageId;
      later?.pickReminder(messageId);
    },
  };
  const contextMenu = useContextMenuController();
  function openReminderMenu(event: React.MouseEvent<HTMLButtonElement>, messageId: string): void {
    const button = event.currentTarget;
    const box = button.getBoundingClientRect();
    contextMenu.open({
      x: box.left,
      y: box.bottom,
      items: buildReminderMenu(reminderMenuContext(reminders, messageId)),
      // A click without a pointer comes from the keyboard.
      origin: event.detail === 0 ? "keyboard" : "pointer",
      restoreFocusTo: button,
    });
  }

  const menuTargets = useContextMenuTargets((target) =>
    resolveMessageRegionMenu(target, {
      viewerId: session.user.id,
      canModeratePublicChannel: false,
      wired: {
        openThread: false,
        edit: false,
        delete: false,
        react: false,
        pin: false,
        createTask: false,
        markUnread: false,
      },
      findMessage: (messageId) => findEntry(messageId)?.message ?? null,
      isPinned: () => false,
      later: {
        ...reminders,
        isSaved: () => true,
        toggle: (messageId) => {
          const entry = findEntry(messageId);
          if (entry !== undefined) {
            void finish(entry);
          }
        },
      },
      linkPath: (message) => {
        const entry = findEntry(message.id);
        return entry === undefined
          ? null
          : messageDestination(entry, identity, joinedChannels).openHref;
      },
      navigate: onNavigate,
      openDirectMessage: appActions?.openDirectMessage,
    }),
  );

  const follow = (event: React.MouseEvent<HTMLAnchorElement>, path: string): void =>
    handleSpaLinkClick(event, path, onNavigate);

  function renderDone(entry: LaterEntry): React.JSX.Element {
    const { id } = entry.message;
    return (
      <li className="mention-item later-done" key={id} data-later-id={id} tabIndex={-1}>
        <span>
          Done. {identity.resolveDisplayName(entry.message.author)}’s message is off your list.
        </span>
        <button
          className="button button--ghost"
          type="button"
          autoFocus
          disabled={undoing === id}
          onClick={() => void undo(entry)}
        >
          Undo
        </button>
      </li>
    );
  }

  function renderEntry(entry: LaterEntry): React.JSX.Element {
    const { message, reminder } = entry;
    const author = identity.resolveUser(message.author);
    const destination = messageDestination(entry, identity, joinedChannels);
    const thread = threadSummary(entry, identity, joinedChannels);
    return (
      <li
        className="mention-item"
        key={message.id}
        tabIndex={-1}
        data-testid="later-item"
        data-later-id={message.id}
        data-message-id={message.id}
      >
        <div className="mention-head" data-context-user-id={hasProfile(author.id) ? author.id : undefined}>
          <UserAvatar avatar={author.avatar} className="mention-avatar" />
          <div className="mention-head-copy">
            <div className="mention-head-line">
              <span className="mention-author">{author.displayName}</span>
              {hasProfile(author.id) ? (
                <span className="mention-handle">@{author.handle}</span>
              ) : null}
              <AuthorBadge authorId={author.id} messageId={message.id} />
              <span className="mention-in">in</span>
              <a
                className="mention-conversation-link"
                href={destination.conversationHref}
                onClick={(event) => follow(event, destination.conversationHref)}
              >
                {destination.conversationLabel}
              </a>
              <time className="mention-time" dateTime={message.createdAt}>
                {formatMessageTimestamp(message.createdAt)}
              </time>
            </div>
          </div>
        </div>
        {reminder !== null ? (
          <p
            className={`later-reminder${reminder.due ? " later-reminder--due" : ""}`}
            data-testid="later-reminder"
          >
            <BellIcon size={13} />
            {reminder.due ? "Due since" : "Reminder"}{" "}
            <time dateTime={reminder.at}>{reminderText(reminder.at)}</time>
          </p>
        ) : null}
        {thread !== null ? (
          <a
            className="mention-thread-context"
            href={thread.href}
            onClick={(event) => follow(event, thread.href)}
          >
            {thread.label}
          </a>
        ) : null}
        {message.body.length > 0 ? (
          <div className="message-body message-body--markdown mention-body">
            <MarkdownBody
              body={message.body}
              mentions={message.mentions}
              channelMention={message.channelMention}
              currentUserId={session.user.id}
            />
          </div>
        ) : null}
        {message.attachments.length > 0 ? (
          <ul className="search-result-attachments mention-body" aria-label="Attachments">
            {message.attachments.map((attachment) => (
              <li className="search-result-attachment-chip" key={attachment.id}>
                <PaperclipIcon size={13} />
                <span>{attachment.filename}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="mention-actions later-actions">
          <a
            className="button button--ghost"
            data-testid="later-open"
            href={destination.openHref}
            onClick={(event) => follow(event, destination.openHref)}
          >
            {destination.openLabel}
          </a>
          <button
            className="button button--ghost"
            type="button"
            aria-haspopup="menu"
            aria-label={`${reminder === null ? "Remind me about" : "Change the reminder for"} ${author.displayName}’s message`}
            onClick={(event) => openReminderMenu(event, message.id)}
          >
            {reminder === null ? "Remind me" : "Change reminder"}
          </button>
          <button
            className="button button--ghost"
            type="button"
            aria-label={`Done with ${author.displayName}’s message`}
            onClick={() => void finish(entry)}
          >
            Done
          </button>
        </div>
      </li>
    );
  }

  return (
    <div className="mentions-view" data-testid="later-view">
      <header className="conversation-header conversation-header--stacked mentions-header">
        <h2 ref={headingRef} tabIndex={-1}>
          Later
        </h2>
        <p className="conversation-subtitle">
          Messages you saved to come back to. Only you see this list and its reminders.
        </p>
      </header>
      <div className="page-scroll">
        <div className="page-scroll-inner">
          {error !== null ? (
            <div className="channel-list-state">
              <div className="alert alert--error" role="alert">
                {error}
              </div>
              <button className="button button--ghost" type="button" onClick={retry}>
                Try again
              </button>
            </div>
          ) : shown === null ? (
            <p className="muted" role="status">
              Loading your Later list…
            </p>
          ) : null}
          {shown === null ? null : shown.length === 0 && value?.nextCursor === null ? (
            <div className="conversation-empty mentions-empty" data-testid="later-empty">
              <p className="empty-title">Nothing saved for later</p>
              <p className="muted">
                To add a Message, right-click it, or press and hold it on a phone, and choose “Save
                for later”.
              </p>
            </div>
          ) : (
            <ol className="mention-list" aria-label="Later" ref={listRef} {...menuTargets}>
              {shown.map((entry) =>
                doneIds.has(entry.message.id) ? renderDone(entry) : renderEntry(entry),
              )}
            </ol>
          )}
          {value !== null && value.nextCursor !== null ? (
            <div className="timeline-older mentions-older">
              {older === "failed" ? (
                <div className="alert alert--error" role="alert">
                  Could not load older entries.
                </div>
              ) : null}
              <button
                className="button button--ghost"
                type="button"
                disabled={older === "loading"}
                onClick={() => {
                  if (value.nextCursor !== null) {
                    void loadOlder(value.nextCursor);
                  }
                }}
              >
                {older === "loading" ? "Loading…" : older === "failed" ? "Try again" : "Load older entries"}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
