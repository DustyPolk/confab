import { memo, useEffect, useRef, useState } from "react";

import type { LocalEntry, TimelineEntry } from "./timeline-state";
import { formatUnreadReplyCount } from "../shared/read-state";
import { formatThreadReplyCount } from "../shared/threads";
import { validateMessageComposition } from "../shared/validation";
import { ApiRequestError, actionErrorMessage } from "./api";
import { useConnection } from "./connection";
import { dateText } from "./date-text";
import { onMessageCommand, type MessageCommand } from "./context-menu/message-commands";
import { useIsArchived } from "./archived";
import { PollCard } from "./PollCard";
import { resolveMessageCapabilities } from "./message-capabilities";
import {
  MoreIcon,
  PencilIcon,
  PinIcon,
  ReplyThreadIcon,
  SmilePlusIcon,
  TrashIcon,
} from "./Icons";
import { LaterMark } from "./later-list";
import { LinkPreviewCard } from "./LinkPreviewCard";
import { MarkdownBody } from "./MarkdownBody";
import { MessageAttachments } from "./MessageAttachments";
import { QUICK_REACTIONS } from "./quick-reactions";
import { ReactionBar, useMessageReactions } from "./ReactionBar";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";
import { hasProfile } from "./author-profile";
import { AuthorBadge } from "./AuthorBadge";

const DAY_AND_TIME: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
const dayAndTimeText = dateText(DAY_AND_TIME);
const dayYearAndTimeText = dateText({ ...DAY_AND_TIME, year: "numeric" });
const timeText = dateText({ hour: "numeric", minute: "2-digit" });
const fullText = dateText();

/** Formats a Message timestamp for compact display (local time zone), with the year when it isn't this one. */
export function formatMessageTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return (date.getFullYear() === new Date().getFullYear() ? dayAndTimeText : dayYearAndTimeText)(date);
}

/** Compact Slack time-of-day display (`3:45 PM`), used inside date-divided feeds. */
export function formatCompactTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return timeText(date);
}

function formatFullTimestamp(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : fullText(date);
}

function formatEditedTitle(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "Edited";
  }
  return `Edited ${fullText(date)}`;
}

export interface MessageItemProps {
  entry: TimelineEntry;
  /** Acting Member's User ID; enables author-only edit/delete and self-mention highlighting. */
  currentUserId: string;
  /** True for consecutive same-author rows within the 5-minute Slack grouping window. */
  compact?: boolean;
  /** True while briefly highlighted as the target of a jump-to-message deep link. */
  highlighted?: boolean;
  /**
   * True when the viewer is an active Admin looking at a public Channel. Admins
   * may delete any Message there, but never edit others' Messages and never
   * moderate private Channels or DMs.
   */
  canModeratePublicChannel?: boolean;
  /**
   * Root Messages in a main timeline show a Reply affordance plus reply count
   * and last-reply metadata. Replies and Thread-panel roots do not pass this.
   */
  onOpenThread?: (rootMessageId: string) => void;
  /** Retry handler for a failed optimistic entry. */
  onRetry?: (entry: LocalEntry) => void;
  retryDisabled?: boolean;
  /** Saves an edited body for the acting author; rejects with an API error on failure. */
  onEditMessage?: (messageId: string, body: string) => Promise<void>;
  /** Deletes a Message (author, or public-Channel Admin); rejects with an API error on failure. */
  onDeleteMessage?: (messageId: string) => Promise<void>;
  /** Adds the acting Member's Reaction; rejects with an API error on failure. */
  onAddReaction?: (messageId: string, emoji: string) => Promise<void>;
  /** Removes the acting Member's own Reaction; rejects with an API error on failure. */
  onRemoveReaction?: (messageId: string, emoji: string) => Promise<void>;
  /** Replaces the acting Member's vote; rejects with an API error on failure. */
  onVoteInPoll?: (messageId: string, options: readonly number[]) => Promise<void>;
  /** Ends the voting; rejects with an API error on failure. */
  onClosePoll?: (messageId: string) => Promise<void>;
  /** Leaves the action buttons out, for a first frame in which nobody can press them yet. */
  actionsFollow?: boolean;
  /** Whether this Message is currently pinned in the Conversation. */
  isPinned?: boolean;
  /** Pins this Message in the Conversation; rejects with an API error on failure. */
  onPinMessage?: (messageId: string) => Promise<void>;
  /** Unpins this Message from the Conversation; rejects with an API error on failure. */
  onUnpinMessage?: (messageId: string) => Promise<void>;
}

/**
 * Slack-style flat Message row (root or Reply), shared by main timelines and
 * the docked Thread panel. Supports 5-minute compact grouping, floating
 * hover/focus action bar (3 quick-reacts, emoji picker, Reply in thread, Edit,
 * Delete), inline edit/delete confirmation, Slack reaction pills, and the
 * compact Thread summary bar.
 *
 * Memoized: a timeline renders hundreds of rows, and an unrelated parent update
 * (a composer keystroke, a realtime event for another row) must not re-render
 * every row. Callers keep entry identity and callback props stable.
 */
export const MessageItem = memo(function MessageItem({
  entry,
  currentUserId,
  compact = false,
  highlighted = false,
  canModeratePublicChannel = false,
  onOpenThread,
  onRetry,
  retryDisabled = false,
  onEditMessage,
  onDeleteMessage,
  onAddReaction,
  onRemoveReaction,
  onVoteInPoll,
  onClosePoll,
  actionsFollow = false,
  isPinned = false,
  onPinMessage,
  onUnpinMessage,
}: MessageItemProps): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const sentMessage = entry.kind === "sent" ? entry.message : null;
  const isTombstone = sentMessage !== null && sentMessage.deletedAt !== null;
  const mentions = sentMessage !== null && !isTombstone ? sentMessage.mentions : [];
  const attachments =
    entry.kind === "sent"
      ? isTombstone
        ? []
        : entry.message.attachments
      : entry.attachments;
  const optimisticAttachmentStatus =
    entry.kind === "local" ? (entry.state === "failed" ? "failed" : "pending") : null;

  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [pinning, setPinning] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);

  const itemRef = useRef<HTMLLIElement>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const addReactionButtonRef = useRef<HTMLButtonElement>(null);

  const archived = useIsArchived();
  const capabilities = resolveMessageCapabilities({
    authorId: sentMessage !== null ? sentMessage.author.id : null,
    deleted: isTombstone,
    isPoll: sentMessage?.poll !== undefined,
    isRoot: sentMessage !== null && sentMessage.rootMessageId === null,
    takesPartInThread: false,
    viewerId: currentUserId,
    canModeratePublicChannel,
    wired: {
      openThread: onOpenThread !== undefined && !archived,
      edit: onEditMessage !== undefined && !archived,
      delete: onDeleteMessage !== undefined,
      react: onAddReaction !== undefined && onRemoveReaction !== undefined && !archived,
      pin: onPinMessage !== undefined && onUnpinMessage !== undefined && !archived,
      // Only in the menu, which its region builds.
      createTask: false,
      markUnread: false,
    },
  });
  const canReact = capabilities.canReact;

  const reactions = useMessageReactions({
    message: canReact ? sentMessage : null,
    onAddReaction,
    onRemoveReaction,
    disabled: deleting || !canReact,
    returnFocusRef: addReactionButtonRef,
  });

  useEffect(() => {
    if (isTombstone) {
      setEditing(false);
      setEditError(null);
      setSavingEdit(false);
      setConfirmingDelete(false);
      setDeleteError(null);
      setPinning(false);
      setPinError(null);
    }
  }, [isTombstone]);

  useEffect(() => {
    if (editing) {
      editTextareaRef.current?.focus();
    }
  }, [editing]);

  const view =
    entry.kind === "sent"
      ? {
          key: entry.message.id,
          messageId: entry.message.id,
          author: entry.message.author,
          body: entry.message.body,
          createdAt: entry.message.createdAt,
          editedAt: entry.message.editedAt,
          state: "sent" as const,
        }
      : {
          key: `local:${entry.clientMessageId}`,
          messageId: null,
          author: entry.author,
          body: entry.body,
          createdAt: entry.createdAt,
          editedAt: null,
          state: entry.state,
        };

  const author = resolveUser(view.author);
  const isMember = hasProfile(author.id);

  const canOpenThread =
    entry.kind === "sent" && entry.message.rootMessageId === null && onOpenThread !== undefined;
  const rootThread = canOpenThread && entry.kind === "sent" ? entry.message.thread : null;
  const replyCount = rootThread?.replyCount ?? 0;
  const lastReplyAuthor =
    rootThread?.lastReplyAuthor !== undefined && rootThread.lastReplyAuthor !== null
      ? resolveUser(rootThread.lastReplyAuthor)
      : null;
  const lastReplyAt = rootThread?.lastReplyAt ?? null;
  const rootThreadParticipant =
    canOpenThread && entry.kind === "sent" ? entry.message.threadParticipant : false;
  const unreadReplyCount =
    canOpenThread && entry.kind === "sent" ? entry.message.unreadReplyCount : 0;
  const showUnreadReplies = rootThreadParticipant && unreadReplyCount > 0;

  const canEdit = capabilities.canEdit && !editing && !confirmingDelete;
  const canDelete = capabilities.canDelete && !editing;
  const canReplyInBar = capabilities.canReplyInThread;
  const canPin = capabilities.canPin;
  const { serverReached } = useConnection();
  const showHoverBar =
    serverReached &&
    !isTombstone &&
    !editing &&
    !confirmingDelete &&
    (canReact || canReplyInBar || canPin || canEdit || canDelete);

  async function togglePin(): Promise<void> {
    if (sentMessage === null || isTombstone || pinning) {
      return;
    }
    setPinning(true);
    setPinError(null);
    try {
      if (isPinned) {
        await onUnpinMessage?.(sentMessage.id);
      } else {
        await onPinMessage?.(sentMessage.id);
      }
    } catch (error) {
      setPinError(
        actionErrorMessage(
          error,
          isPinned
            ? "Could not unpin the message. Please try again."
            : "Could not pin the message. Please try again.",
        ),
      );
    } finally {
      setPinning(false);
    }
  }

  function openThread(): void {
    if (entry.kind === "sent") {
      onOpenThread?.(entry.message.id);
    }
  }

  function startEdit(): void {
    if (sentMessage === null || isTombstone) {
      return;
    }
    setEditDraft(sentMessage.body);
    setEditError(null);
    setDeleteError(null);
    setConfirmingDelete(false);
    setEditing(true);
  }

  function cancelEdit(): void {
    setEditing(false);
    setEditDraft("");
    setEditError(null);
    setSavingEdit(false);
  }

  async function submitEdit(): Promise<void> {
    if (sentMessage === null || savingEdit || onEditMessage === undefined) {
      return;
    }
    const validation = validateMessageComposition(editDraft, sentMessage.attachments.length);
    if (!validation.ok) {
      setEditError(validation.message);
      editTextareaRef.current?.focus();
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    try {
      await onEditMessage(sentMessage.id, validation.value);
      setEditing(false);
      setEditDraft("");
    } catch (error) {
      setEditError(actionErrorMessage(error, "Could not save the edit. Please try again."));
    } finally {
      setSavingEdit(false);
    }
  }

  function startDelete(): void {
    setDeleteError(null);
    setEditError(null);
    setEditing(false);
    setConfirmingDelete(true);
  }

  function cancelDelete(): void {
    setConfirmingDelete(false);
    setDeleteError(null);
  }

  async function confirmDelete(): Promise<void> {
    if (sentMessage === null || deleting || onDeleteMessage === undefined) {
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDeleteMessage(sentMessage.id);
      setConfirmingDelete(false);
    } catch (error) {
      setDeleteError(actionErrorMessage(error, "Could not delete the message. Please try again."));
    } finally {
      setDeleting(false);
    }
  }

  const commandRef = useRef<(command: MessageCommand) => void>(() => {});
  commandRef.current = (command) => {
    switch (command.type) {
      case "edit":
        if (canEdit) {
          startEdit();
        }
        break;
      case "delete":
        if (canDelete) {
          startDelete();
        }
        break;
      case "toggle-pin":
        if (canPin) {
          void togglePin();
        }
        break;
      case "react":
        if (canReact && !reactions.busy && !deleting) {
          reactions.toggleEmoji(command.emoji);
        }
        break;
      case "open-reaction-picker":
        if (canReact && !reactions.pickerOpen) {
          reactions.togglePicker();
        }
        break;
      case "open-lightbox":
        break;
    }
  };

  useEffect(() => {
    const row = itemRef.current;
    if (row === null) {
      return undefined;
    }
    return onMessageCommand(row, (command) => {
      commandRef.current(command);
    });
  }, []);

  function handleEditKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelEdit();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submitEdit();
    }
  }

  /** On touch screens a button stands in for the hover bar; it opens the row's long-press menu. */
  function openMenu(event: React.MouseEvent<HTMLButtonElement>): void {
    const box = event.currentTarget.getBoundingClientRect();
    event.currentTarget.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: box.right,
        clientY: box.bottom,
      }),
    );
  }

  const isCompactRow = compact && !isTombstone;
  const laterMark =
    view.messageId === null || isTombstone ? null : <LaterMark messageId={view.messageId} />;

  return (
    <li
      ref={itemRef}
      className={`message-item message-item--${view.state}${
        isCompactRow ? " message-item--compact" : ""
      }${isTombstone ? " message-item--tombstone" : ""}${
        showHoverBar ? " message-item--actions" : ""
      }${
        reactions.pickerOpen ? " message-item--picker-open" : ""
      }${highlighted ? " message-item--highlighted" : ""}`}
      data-message-state={view.state}
      data-message-id={view.messageId ?? undefined}
      data-message-sequence={sentMessage !== null ? sentMessage.sequence : undefined}
      data-highlighted={highlighted ? "true" : undefined}
      data-pinned={isPinned && !isTombstone ? "true" : undefined}
      data-tombstone={isTombstone ? "true" : undefined}
      data-compact={isCompactRow ? "true" : undefined}
    >
      {showHoverBar && !actionsFollow ? (
        <div
          className="message-hover-bar"
          role="toolbar"
          aria-label="Message actions"
          data-testid="message-hover-bar"
        >
          {canReact ? (
            <>
              {QUICK_REACTIONS.map(({ emoji }) => {
                const reacted = reactions.hasReactedWith(emoji);
                return (
                  <button
                    key={emoji}
                    type="button"
                    className={`hover-action-btn${reacted ? " hover-action-btn--active" : ""}`}
                    data-testid="quick-react-button"
                    data-emoji={emoji}
                    aria-label={reacted ? `Remove ${emoji} reaction` : `React with ${emoji}`}
                    aria-pressed={reacted}
                    title={reacted ? `Remove ${emoji}` : `React with ${emoji}`}
                    disabled={reactions.busy || deleting}
                    onClick={() => reactions.toggleEmoji(emoji)}
                  >
                    <span aria-hidden="true">{emoji}</span>
                  </button>
                );
              })}
              <button
                ref={addReactionButtonRef}
                type="button"
                className="hover-action-btn"
                data-testid="reaction-add-button"
                aria-label={reactions.pickerOpen ? "Close reaction picker" : "Add reaction"}
                aria-haspopup="dialog"
                aria-expanded={reactions.pickerOpen}
                title="Add reaction"
                disabled={reactions.busy || deleting}
                onClick={reactions.togglePicker}
              >
                <SmilePlusIcon size={16} />
              </button>
            </>
          ) : null}

          {canReplyInBar ? (
            <button
              type="button"
              className="hover-action-btn"
              data-testid="thread-reply-button"
              aria-label="Reply"
              title="Reply in thread"
              onClick={openThread}
            >
              <ReplyThreadIcon size={16} />
            </button>
          ) : null}

          {canPin ? (
            <button
              type="button"
              className={`hover-action-btn${isPinned ? " hover-action-btn--active" : ""}`}
              data-testid="message-pin-button"
              aria-label={isPinned ? "Unpin message" : "Pin message"}
              aria-pressed={isPinned}
              title={isPinned ? "Unpin message" : "Pin message"}
              disabled={pinning || deleting}
              onClick={() => {
                void togglePin();
              }}
            >
              <PinIcon size={15} />
            </button>
          ) : null}

          {canEdit || canDelete ? <span className="hover-bar-divider" aria-hidden="true" /> : null}

          {canEdit ? (
            <button
              type="button"
              className="hover-action-btn"
              data-testid="message-edit-button"
              aria-label="Edit"
              title="Edit message"
              onClick={startEdit}
            >
              <PencilIcon size={15} />
            </button>
          ) : null}

          {canDelete ? (
            <button
              type="button"
              className="hover-action-btn hover-action-btn--danger"
              data-testid="message-delete-button"
              aria-label="Delete"
              title="Delete message"
              onClick={startDelete}
            >
              <TrashIcon size={15} />
            </button>
          ) : null}
        </div>
      ) : null}
      {showHoverBar && !actionsFollow ? (
        <button
          type="button"
          className="message-more-btn"
          data-testid="message-more-button"
          aria-label="Message actions"
          aria-haspopup="menu"
          onClick={openMenu}
        >
          <MoreIcon size={18} />
        </button>
      ) : null}

      <div
        className="message-gutter"
        data-context-user-id={!isTombstone && !isCompactRow && isMember ? author.id : undefined}
      >
        {isTombstone ? (
          <span className="message-tombstone-icon" aria-hidden="true">
            <TrashIcon size={15} />
          </span>
        ) : isCompactRow ? (
          <time
            className="message-compact-time"
            dateTime={view.createdAt}
            title={formatFullTimestamp(view.createdAt)}
          >
            {formatCompactTime(view.createdAt)}
          </time>
        ) : (
          <UserAvatar
            avatar={author.avatar}
            size="md"
            className="message-avatar"
            testId="message-author-avatar"
          />
        )}
      </div>

      <div className="message-main">
        {!isCompactRow ? (
          <div className="message-head">
            <span
              className="message-author"
              title={isMember ? `@${author.handle}` : undefined}
              data-context-user-id={isTombstone || !isMember ? undefined : author.id}
            >
              {author.displayName}
            </span>
            <AuthorBadge authorId={author.id} messageId={view.messageId ?? undefined} />
            <time
              className="message-time"
              dateTime={view.createdAt}
              title={formatFullTimestamp(view.createdAt)}
            >
              {formatCompactTime(view.createdAt)}
            </time>
            {view.editedAt !== null && !isTombstone ? (
              <span
                className="message-edited"
                data-testid="message-edited"
                title={formatEditedTitle(view.editedAt)}
              >
                (edited)
                <time className="sr-only" dateTime={view.editedAt}>
                  {formatMessageTimestamp(view.editedAt)}
                </time>
              </span>
            ) : null}
            {isPinned && !isTombstone ? (
              <span className="message-pinned-badge" data-testid="message-pinned-badge">
                <PinIcon size={11} />
                <span>Pinned</span>
              </span>
            ) : null}
            {laterMark}
            {view.state === "pending" ? (
              <span className="message-state message-state--pending">Sending…</span>
            ) : view.state === "failed" ? (
              <span className="message-state message-state--failed">Failed to send</span>
            ) : null}
          </div>
        ) : null}

        {editing ? (
          <form
            className="message-edit-form"
            noValidate
            aria-busy={savingEdit}
            onSubmit={(event) => {
              event.preventDefault();
              void submitEdit();
            }}
          >
            {editError !== null ? (
              <p
                className="field-error"
                id={`edit-message-error-${view.messageId}`}
                role="alert"
              >
                {editError}
              </p>
            ) : null}
            <textarea
              ref={editTextareaRef}
              aria-label="Edit message text"
              value={editDraft}
              rows={2}
              onChange={(event) => {
                setEditDraft(event.target.value);
                if (editError !== null) {
                  setEditError(null);
                }
              }}
              onKeyDown={handleEditKeyDown}
              disabled={savingEdit}
              aria-invalid={editError !== null ? true : undefined}
              aria-describedby={
                editError !== null ? `edit-message-error-${view.messageId}` : undefined
              }
            />
            <div className="message-edit-actions">
              <button
                className="button button--ghost"
                type="button"
                onClick={cancelEdit}
                disabled={savingEdit}
              >
                Cancel
              </button>
              <button className="button button--primary" type="submit" disabled={savingEdit}>
                {savingEdit ? "Saving…" : "Save"}
              </button>
            </div>
            <p className="field-hint">
              Enter saves · Shift+Enter for new line · Esc cancels
            </p>
          </form>
        ) : isTombstone ? (
          <p
            className="message-body message-body--tombstone"
            data-testid="message-tombstone"
          >
            This message was deleted.
          </p>
        ) : view.body.length > 0 || attachments.length === 0 ? (
          <div className="message-body message-body--markdown" data-testid="message-body">
            <MarkdownBody
              body={view.body}
              mentions={mentions}
              channelMention={sentMessage?.channelMention ?? null}
              currentUserId={currentUserId}
            />
            {isCompactRow && view.editedAt !== null ? (
              <span
                className="message-edited"
                data-testid="message-edited"
                title={formatEditedTitle(view.editedAt)}
              >
                {" "}
                (edited)
                <time className="sr-only" dateTime={view.editedAt}>
                  {formatMessageTimestamp(view.editedAt)}
                </time>
              </span>
            ) : null}
            {isCompactRow && isPinned && !isTombstone ? (
              <span className="message-pinned-badge" data-testid="message-pinned-badge">
                <PinIcon size={11} />
                <span>Pinned</span>
              </span>
            ) : null}
            {isCompactRow ? laterMark : null}
            {isCompactRow && view.state === "pending" ? (
              <span className="message-state message-state--pending">Sending…</span>
            ) : isCompactRow && view.state === "failed" ? (
              <span className="message-state message-state--failed">Failed to send</span>
            ) : null}
          </div>
        ) : null}

        {!isTombstone && attachments.length > 0 ? (
          <MessageAttachments
            attachments={attachments}
            optimisticStatus={optimisticAttachmentStatus}
          />
        ) : null}
        {sentMessage !== null && sentMessage.linkPreview !== null ? (
          <LinkPreviewCard
            key={sentMessage.linkPreview.id}
            messageId={sentMessage.id}
            preview={sentMessage.linkPreview}
            removable={sentMessage.author.id === currentUserId && !archived}
          />
        ) : null}
        {sentMessage?.poll !== undefined ? (
          <PollCard
            onVote={onVoteInPoll && !archived ? (options) => onVoteInPoll(sentMessage.id, options) : null}
            onClose={
              onClosePoll && capabilities.isAuthor && !archived ? () => onClosePoll(sentMessage.id) : null
            }
            poll={sentMessage.poll}
            viewerId={currentUserId}
          />
        ) : entry.kind === "local" && entry.poll !== undefined ? (
          <PollCard
            onVote={null}
            onClose={null}
            poll={{
              ...entry.poll,
              options: entry.poll.options.map((text) => ({ text, voters: [] })),
              closedAt: null,
              version: 0,
            }}
            viewerId={currentUserId}
          />
        ) : null}
        {isCompactRow && view.body.length === 0 ? laterMark : null}

        {entry.kind === "local" && entry.state === "failed" ? (
          <div className="message-failure">
            <p className="message-error" role="alert">
              {entry.error ?? "Could not send the message. Please try again."}
            </p>
            <button
              className="button button--ghost"
              type="button"
              disabled={retryDisabled || archived || !serverReached || onRetry === undefined}
              onClick={() => {
                onRetry?.(entry);
              }}
            >
              Retry
            </button>
          </div>
        ) : null}

        {confirmingDelete ? (
          <div className="message-delete-confirm" role="group" aria-label="Confirm delete">
            <span className="message-delete-question">Delete this message?</span>
            <button
              className="message-action message-action--danger"
              type="button"
              disabled={deleting}
              onClick={() => {
                void confirmDelete();
              }}
            >
              {deleting ? "Deleting…" : "Confirm delete"}
            </button>
            <button
              className="message-action"
              type="button"
              disabled={deleting}
              onClick={cancelDelete}
            >
              Cancel
            </button>
          </div>
        ) : null}

        {deleteError !== null ? (
          <p className="message-error" role="alert">
            {deleteError}
          </p>
        ) : null}

        {pinError !== null ? (
          <p className="message-error" role="alert">
            {pinError}
          </p>
        ) : null}

        {(canReact || (archived && !isTombstone)) && sentMessage !== null ? (
          <ReactionBar
            message={sentMessage}
            controller={reactions}
            disabled={deleting || archived || !serverReached}
            readOnly={archived}
            containerRef={itemRef}
          />
        ) : null}

        {canOpenThread && (replyCount > 0 || isTombstone) ? (
          <div className="message-thread-bar" inert={!serverReached} onClick={openThread}>
            {replyCount > 0 ? (
              <>
                {lastReplyAuthor !== null ? (
                  <UserAvatar avatar={lastReplyAuthor.avatar} size="sm" />
                ) : null}
                <button
                  className="thread-count"
                  type="button"
                  data-testid="thread-reply-count"
                  title="Open thread"
                  onClick={(event) => {
                    event.stopPropagation();
                    openThread();
                  }}
                >
                  {formatThreadReplyCount(replyCount)}
                </button>
                {showUnreadReplies ? (
                  <button
                    className="thread-unread-indicator"
                    type="button"
                    data-testid="thread-unread-indicator"
                    title={`Open thread (${formatUnreadReplyCount(unreadReplyCount)})`}
                    onClick={(event) => {
                      event.stopPropagation();
                      openThread();
                    }}
                  >
                    {formatUnreadReplyCount(unreadReplyCount)}
                  </button>
                ) : null}
                {lastReplyAuthor !== null && lastReplyAt !== null ? (
                  <span className="thread-last-reply" data-testid="thread-last-reply">
                    Last reply by {lastReplyAuthor.displayName}
                    {hasProfile(lastReplyAuthor.id) ? ` (@${lastReplyAuthor.handle})` : ""}{" "}
                    <time dateTime={lastReplyAt}>{formatMessageTimestamp(lastReplyAt)}</time>
                  </span>
                ) : null}
                <span className="thread-view-cue" aria-hidden="true">
                  View thread ›
                </span>
              </>
            ) : (
              <button
                className="thread-action"
                type="button"
                data-testid="thread-open-button"
                title="View thread"
                onClick={(event) => {
                  event.stopPropagation();
                  openThread();
                }}
              >
                View thread
              </button>
            )}
          </div>
        ) : null}
      </div>
    </li>
  );
});
