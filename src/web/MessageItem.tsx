import { useEffect, useRef, useState } from "react";

import type { LocalEntry, TimelineEntry } from "./timeline-state";
import { formatUnreadReplyCount } from "../shared/read-state";
import { formatThreadReplyCount } from "../shared/threads";
import { validateMessageComposition } from "../shared/validation";
import { ApiRequestError } from "./api";
import { MarkdownBody } from "./MarkdownBody";
import { MessageAttachments } from "./MessageAttachments";
import { ReactionBar } from "./ReactionBar";

/** Formats a Message timestamp for compact display (local time zone). */
export function formatMessageTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Longer timestamp used as the edited marker's title/tooltip. */
function formatEditedTitle(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "Edited";
  }
  return `Edited ${date.toLocaleString()}`;
}

function stateLabel(state: "sent" | "pending" | "failed"): string {
  switch (state) {
    case "sent":
      return "Sent";
    case "pending":
      return "Sending…";
    case "failed":
      return "Failed to send";
  }
}

/** Human-readable error for inline edit/delete forms without echoing Message bodies. */
function actionErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiRequestError) {
    return error.fields?.body ?? error.message;
  }
  return fallback;
}

export interface MessageItemProps {
  entry: TimelineEntry;
  /** Acting Member's User ID; enables author-only edit and delete controls. */
  currentUserId: string;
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
  /**
   * Viewer-specific Thread indicator for a root Message in the main timeline
   * (from the timeline's read-state overlay). When omitted, the Message's own
   * server-computed `threadParticipant`/`unreadReplyCount` fields are used.
   */
  viewerThreadState?: { threadParticipant: boolean; unreadReplyCount: number } | null;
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
}

/**
 * One rendered Message (root or Reply), shared by the main timeline and the
 * Thread panel. Shows author Avatar, display name, Handle, timestamp, body
 * rendered through the safe Markdown subset with structured mention chips,
 * edited marker, send state, failed-send Retry, and permission-aware Edit and
 * Delete controls.
 *
 * Live Messages render their body through `MarkdownBody` using the structured
 * `mentions` on the canonical Message DTO; optimistic local entries render the
 * same formatting with no resolved chips until the server response arrives.
 * A Message with an empty body and Attachments renders no body element at all,
 * and Tombstones render a content-free placeholder with no body, Mentions, or
 * actions; root Tombstones still let the viewer open their Thread to read
 * existing Replies (no Reply action). Edit is author-only (including for
 * Admins); Delete is author-only except in public Channels, where an Admin may
 * delete any Message.
 *
 * Live Messages with Conversation access also render `ReactionBar` (chips with
 * counts and email-free who-reacted names, plus the built-in Unicode picker):
 * optimistic local entries and Tombstones never render Reaction controls, and
 * only the acting Member's own Reaction can be toggled (no Admin removal).
 */
export function MessageItem({
  entry,
  currentUserId,
  canModeratePublicChannel = false,
  onOpenThread,
  viewerThreadState = null,
  onRetry,
  retryDisabled = false,
  onEditMessage,
  onDeleteMessage,
  onAddReaction,
  onRemoveReaction,
}: MessageItemProps): React.JSX.Element {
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
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  // A Message that becomes a Tombstone while an edit or delete confirmation is
  // open is inert: close the controls so no action can be attempted on it.
  useEffect(() => {
    if (isTombstone) {
      setEditing(false);
      setEditError(null);
      setSavingEdit(false);
      setConfirmingDelete(false);
      setDeleteError(null);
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

  const canOpenThread =
    entry.kind === "sent" && entry.message.rootMessageId === null && onOpenThread !== undefined;
  const rootThread =
    canOpenThread && entry.kind === "sent" ? entry.message.thread : null;
  const replyCount = rootThread?.replyCount ?? 0;
  const lastReplyAuthor = rootThread?.lastReplyAuthor ?? null;
  const lastReplyAt = rootThread?.lastReplyAt ?? null;
  // Viewer-specific unread Reply indicator: only participants with unread
  // Replies by others see it; non-participants never do. Tombstoned roots keep
  // their indicator because existing Replies remain readable.
  const rootThreadParticipant =
    canOpenThread && entry.kind === "sent"
      ? (viewerThreadState?.threadParticipant ?? entry.message.threadParticipant)
      : false;
  const unreadReplyCount =
    canOpenThread && entry.kind === "sent"
      ? (viewerThreadState?.unreadReplyCount ?? entry.message.unreadReplyCount)
      : 0;
  const showUnreadReplies = rootThreadParticipant && unreadReplyCount > 0;

  const isAuthor = sentMessage !== null && sentMessage.author.id === currentUserId;
  const canEdit =
    sentMessage !== null &&
    !isTombstone &&
    isAuthor &&
    onEditMessage !== undefined &&
    !editing &&
    !confirmingDelete;
  const canDelete =
    sentMessage !== null &&
    !isTombstone &&
    (isAuthor || canModeratePublicChannel) &&
    onDeleteMessage !== undefined &&
    !editing;
  const hasActions = canEdit || canDelete;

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
    // A Message with at least one Attachment may be edited to an empty body;
    // text-only Messages still require non-empty text.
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
      setEditError(
        actionErrorMessage(error, "Could not save the edit. Please try again."),
      );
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
      setDeleteError(
        actionErrorMessage(error, "Could not delete the message. Please try again."),
      );
    } finally {
      setDeleting(false);
    }
  }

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

  return (
    <li
      className={`message-item message-item--${view.state}${
        isTombstone ? " message-item--tombstone" : ""
      }`}
      data-message-state={view.state}
      data-message-id={view.messageId ?? undefined}
      data-tombstone={isTombstone ? "true" : undefined}
    >
      <span
        className="avatar message-avatar"
        data-testid="message-author-avatar"
        style={{ backgroundColor: view.author.avatar.color }}
        aria-hidden="true"
      >
        {view.author.avatar.initials}
      </span>
      <div className="message-main">
        <div className="message-head">
          <span className="message-author">{view.author.displayName}</span>
          <span className="message-handle">@{view.author.handle}</span>
          <time className="message-time" dateTime={view.createdAt}>
            {formatMessageTimestamp(view.createdAt)}
          </time>
          {view.editedAt !== null && !isTombstone ? (
            <span
              className="message-edited"
              data-testid="message-edited"
              title={formatEditedTitle(view.editedAt)}
            >
              Edited{" "}
              <time dateTime={view.editedAt}>{formatMessageTimestamp(view.editedAt)}</time>
            </span>
          ) : null}
          <span
            className={`message-state message-state--${
              isTombstone ? "deleted" : view.state
            }`}
          >
            {isTombstone ? "Deleted" : stateLabel(view.state)}
          </span>
        </div>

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
              <button className="button button--primary" type="submit" disabled={savingEdit}>
                {savingEdit ? "Saving…" : "Save"}
              </button>
              <button
                className="button button--ghost"
                type="button"
                onClick={cancelEdit}
                disabled={savingEdit}
              >
                Cancel
              </button>
            </div>
            <p className="field-hint">
              Plain text source up to 10,000 characters; Markdown and @mentions render on save.
              Enter saves; Shift+Enter adds a new line.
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
            <MarkdownBody body={view.body} mentions={mentions} />
          </div>
        ) : null}

        {!isTombstone && attachments.length > 0 ? (
          <MessageAttachments
            attachments={attachments}
            optimisticStatus={optimisticAttachmentStatus}
          />
        ) : null}

        {entry.kind === "local" && entry.state === "failed" ? (
          <div className="message-failure">
            <p className="message-error" role="alert">
              {entry.error ?? "Could not send the message. Please try again."}
            </p>
            <button
              className="button button--ghost"
              type="button"
              disabled={retryDisabled || onRetry === undefined}
              onClick={() => {
                onRetry?.(entry);
              }}
            >
              Retry
            </button>
          </div>
        ) : null}

        {sentMessage !== null &&
        !isTombstone &&
        onAddReaction !== undefined &&
        onRemoveReaction !== undefined ? (
          <ReactionBar
            message={sentMessage}
            onAddReaction={onAddReaction}
            onRemoveReaction={onRemoveReaction}
            disabled={deleting}
          />
        ) : null}

        {hasActions ? (
          <div className="message-actions">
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
            ) : (
              <>
                {canEdit ? (
                  <button
                    className="message-action"
                    type="button"
                    data-testid="message-edit-button"
                    title="Edit message"
                    onClick={startEdit}
                  >
                    Edit
                  </button>
                ) : null}
                {canDelete ? (
                  <button
                    className="message-action message-action--danger"
                    type="button"
                    data-testid="message-delete-button"
                    title="Delete message"
                    onClick={startDelete}
                  >
                    Delete
                  </button>
                ) : null}
              </>
            )}
            {deleteError !== null ? (
              <p className="message-error" role="alert">
                {deleteError}
              </p>
            ) : null}
          </div>
        ) : null}

        {canOpenThread ? (
          <div className="message-thread-meta">
            {showUnreadReplies ? (
              <button
                className="thread-unread-indicator"
                type="button"
                data-testid="thread-unread-indicator"
                title={`Open thread (${formatUnreadReplyCount(unreadReplyCount)})`}
                onClick={openThread}
              >
                {formatUnreadReplyCount(unreadReplyCount)}
              </button>
            ) : null}
            {!isTombstone ? (
              <button
                className="thread-action"
                type="button"
                data-testid="thread-reply-button"
                title="Reply in thread"
                onClick={openThread}
              >
                Reply
              </button>
            ) : null}
            {replyCount > 0 ? (
              <>
                <button
                  className="thread-count"
                  type="button"
                  data-testid="thread-reply-count"
                  title="Open thread"
                  onClick={openThread}
                >
                  {formatThreadReplyCount(replyCount)}
                </button>
                {lastReplyAuthor !== null && lastReplyAt !== null ? (
                  <span className="thread-last-reply" data-testid="thread-last-reply">
                    Last reply by{" "}
                    <span className="thread-last-author">{lastReplyAuthor.displayName}</span> (
                    @{lastReplyAuthor.handle}){" "}
                    <time className="thread-last-time" dateTime={lastReplyAt}>
                      {formatMessageTimestamp(lastReplyAt)}
                    </time>
                  </span>
                ) : null}
              </>
            ) : isTombstone ? (
              <button
                className="thread-action"
                type="button"
                data-testid="thread-open-button"
                title="View thread"
                onClick={openThread}
              >
                View thread
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}
