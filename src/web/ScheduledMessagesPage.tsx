import { useCallback, useEffect, useId, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ChannelMention,
  ChannelSummary,
  ConversationSummary,
  ScheduledMessage,
  ScheduledMessageFailure,
} from "../shared/api";
import { extractMentions, requestedChannelMention } from "../shared/mentions";
import type { RealtimeEvent } from "../shared/realtime";
import { validateMessageBody } from "../shared/validation";
import {
  ApiRequestError,
  actionErrorMessage,
  cancelScheduledMessage,
  editScheduledMessage,
  fetchScheduledMessages,
  sendScheduledMessageNow,
} from "./api";
import { ChannelMentionDialog } from "./ChannelMentionDialog";
import { Dialog } from "./ChannelSettingsDialogs";
import { ClockIcon } from "./Icons";
import { useConversationGained, useLaterList } from "./later-list";
import { MarkdownBody } from "./MarkdownBody";
import { conversationPlace, threadPlace } from "./message-destination";
import { readLocalInput, reminderChoices, reminderText, toLocalInput } from "./reminder-times";
import { handleSpaLinkClick } from "./router";
import { useLiveResource } from "./use-live-resource";
import { useUserIdentity } from "./user-identity";

const FAILURE_TEXT: Record<ScheduledMessageFailure, string> = {
  no_access: "you can’t open this conversation any more",
  archived: "the channel is archived",
  no_recipient: "nobody else is left in this conversation",
  thread_deleted: "the message that started the thread was deleted",
  failed: "something went wrong",
};

const load = async (signal: AbortSignal): Promise<readonly ScheduledMessage[]> =>
  (await fetchScheduledMessages(signal)).scheduledMessages;
const keep = (messages: readonly ScheduledMessage[]): readonly ScheduledMessage[] => messages;
/** No event carries the Messages themselves, so each change loads the list again. */
const needsRefresh = (event: RealtimeEvent): boolean =>
  event.type === "scheduled-messages.updated" ||
  (event.type === "conversation.updated" && event.payload.removed);

export interface ScheduledMessagesPageProps {
  session: AuthSessionResponse;
  conversations: readonly ConversationSummary[] | null;
  joinedChannels: readonly ChannelSummary[];
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

/** The Member's Scheduled messages: the ones that could not be sent first, then the next to be sent. */
export function ScheduledMessagesPage({
  session,
  conversations,
  joinedChannels,
  onNavigate,
  onSignedOut,
}: ScheduledMessagesPageProps): React.JSX.Element {
  const identity = useUserIdentity();
  const later = useLaterList();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { value, error, retry, refresh } = useLiveResource(
    load,
    keep,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true, needsRefresh },
  );
  useConversationGained(conversations, refresh);
  const [editing, setEditing] = useState<ScheduledMessage | null>(null);
  const [deleting, setDeleting] = useState<ScheduledMessage | null>(null);
  const [busy, setBusy] = useState(false);

  /** Does it, says how it went, and shows the list as it is now. Whether it worked. */
  const run = useCallback(
    async (change: () => Promise<unknown>, done: string): Promise<boolean> => {
      setBusy(true);
      try {
        await change();
        later?.announce({ text: done, failed: false });
        // The row and its buttons are about to go.
        headingRef.current?.focus();
        return true;
      } catch (caught) {
        if (caught instanceof ApiRequestError && caught.status === 401) {
          onSignedOut();
          return false;
        }
        later?.announce({
          text: actionErrorMessage(caught, "That did not work. Please try again."),
          failed: true,
        });
        return false;
      } finally {
        setBusy(false);
        refresh();
      }
    },
    [later, onSignedOut, refresh],
  );

  function renderMessage(message: ScheduledMessage): React.JSX.Element {
    const { id, conversation, thread, body, sendAt, failure } = message;
    const place =
      conversation === null ? null : conversationPlace(conversation, identity, joinedChannels);
    const inThread = place === null || thread === null ? null : threadPlace(place, thread, identity);
    const where = place?.label ?? "a conversation you can’t open";
    return (
      <li className="mention-item" key={id} data-testid="scheduled-item" data-scheduled-id={id}>
        <p className="scheduled-place">
          {place === null ? (
            "A conversation you can’t open"
          ) : (
            <a
              className="mention-conversation-link"
              href={place.href}
              onClick={(event) => handleSpaLinkClick(event, place.href, onNavigate)}
            >
              {place.label}
            </a>
          )}
        </p>
        <p className={`scheduled-time${failure === null ? "" : " scheduled-time--failed"}`}>
          <ClockIcon size={13} />
          <span>
            {failure === null ? "Sends on" : "Not sent on"}{" "}
            <time dateTime={sendAt}>{reminderText(sendAt)}</time>
            {failure === null ? "" : `: ${FAILURE_TEXT[failure]}.`}
          </span>
        </p>
        {inThread !== null ? (
          <a
            className="mention-thread-context scheduled-thread"
            href={inThread.href}
            onClick={(event) => handleSpaLinkClick(event, inThread.href, onNavigate)}
          >
            {inThread.label}
          </a>
        ) : null}
        <div className="message-body message-body--markdown">
          <MarkdownBody body={body} mentions={[]} currentUserId={session.user.id} />
        </div>
        <div className="mention-actions later-actions scheduled-actions">
          <button
            className="button button--ghost"
            type="button"
            disabled={busy}
            aria-label={`Edit the message to ${where}`}
            onClick={() => setEditing(message)}
          >
            {failure === null ? "Edit" : "Edit or reschedule"}
          </button>
          <button
            className="button button--ghost"
            type="button"
            disabled={busy || conversation === null}
            aria-label={`Send the message to ${where} now`}
            onClick={() => void run(() => sendScheduledMessageNow(id), "Message sent.")}
          >
            Send now
          </button>
          <button
            className="button button--ghost"
            type="button"
            disabled={busy}
            aria-label={`Delete the message to ${where}`}
            onClick={() => setDeleting(message)}
          >
            Delete
          </button>
        </div>
      </li>
    );
  }

  return (
    <div className="mentions-view" data-testid="scheduled-view">
      <header className="conversation-header conversation-header--stacked mentions-header">
        <h2 ref={headingRef} tabIndex={-1}>
          Scheduled
        </h2>
        <p className="conversation-subtitle">
          Messages that Confab sends for you at a set time. Until then, only you see them.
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
          ) : value === null ? (
            <p className="muted" role="status">
              Loading your scheduled messages…
            </p>
          ) : null}
          {value === null ? null : value.length === 0 ? (
            <div className="conversation-empty mentions-empty" data-testid="scheduled-empty">
              <p className="empty-title">Nothing scheduled</p>
              <p className="muted">
                To schedule a message, write it and choose the clock below the text. On a phone, the
                clock shows after you tap the formatting button.
              </p>
            </div>
          ) : (
            <ol className="mention-list" aria-label="Scheduled messages">
              {value.map(renderMessage)}
            </ol>
          )}
        </div>
      </div>
      {editing !== null ? (
        <EditDialog
          message={editing}
          busy={busy}
          onSave={async (change, done) => {
            if (await run(() => editScheduledMessage(editing.id, change), done)) {
              setEditing(null);
            }
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {deleting !== null ? (
        <DeleteDialog
          busy={busy}
          onDelete={async () => {
            await run(() => cancelScheduledMessage(deleting.id), "Scheduled message deleted.");
            setDeleting(null);
          }}
          onClose={() => setDeleting(null)}
        />
      ) : null}
    </div>
  );
}

function EditDialog({
  message,
  busy,
  onSave,
  onClose,
}: {
  message: ScheduledMessage;
  busy: boolean;
  onSave: (change: { body?: string; sendAt?: string }, done: string) => Promise<void>;
  onClose: () => void;
}): React.JSX.Element {
  const id = useId();
  const [body, setBody] = useState(message.body);
  // The time that has passed is no use to one that failed.
  const [before] = useState(() =>
    message.failure === null
      ? toLocalInput(new Date(message.sendAt))
      : null,
  );
  const [time, setTime] = useState(
    () => before ?? toLocalInput(reminderChoices(new Date())[2]!.at),
  );
  const [errors, setErrors] = useState<{ body?: string; time?: string }>({});
  const textarea = useRef<HTMLTextAreaElement>(null);
  /** The Channel-wide Mention that this change adds, and that waits for a yes. */
  const [asked, setAsked] = useState<ChannelMention | null>(null);
  useEffect(() => textarea.current?.focus(), [asked]);

  function submit(confirmed = false): void {
    const checked = validateMessageBody(body);
    // The field holds no seconds, so a time that was not touched stays as it is.
    const read = time === before ? null : readLocalInput(time, new Date());
    setErrors({
      body: checked.ok ? undefined : checked.message,
      time: read === null || read.ok ? undefined : read.error,
    });
    if (!checked.ok || read?.ok === false) {
      return;
    }
    const sendAt = read === null ? undefined : read.at.toISOString();
    if (checked.value === message.body && sendAt === undefined) {
      onClose();
      return;
    }
    const alerts = (text: string): ChannelMention | null =>
      message.conversation?.kind === "channel" && message.thread === null
        ? requestedChannelMention(extractMentions(text))
        : null;
    const alert = alerts(checked.value);
    if (!confirmed && alert !== null && alert !== alerts(message.body)) {
      setAsked(alert);
      return;
    }
    setAsked(null);
    void onSave(
      { body: checked.value, sendAt },
      sendAt === undefined ? "Scheduled message changed." : `Scheduled for ${reminderText(sendAt)}.`,
    );
  }

  if (asked !== null) {
    return (
      <ChannelMentionDialog
        mention={asked}
        audience={{ otherMemberIds: null }}
        scheduled
        onConfirm={() => submit(true)}
        onCancel={() => setAsked(null)}
      />
    );
  }
  return (
    <Dialog title="Edit scheduled message" testId="scheduled-edit-dialog" busy={busy} onClose={onClose}>
      <form
        className="channel-topic-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="field">
          <label htmlFor={`${id}-body`}>Message</label>
          <textarea
            ref={textarea}
            id={`${id}-body`}
            rows={5}
            value={body}
            aria-invalid={errors.body !== undefined}
            aria-describedby={errors.body === undefined ? undefined : `${id}-body-error`}
            onChange={(event) => {
              setBody(event.target.value);
              setErrors((shown) => ({ ...shown, body: undefined }));
            }}
          />
          {errors.body !== undefined ? (
            <p className="field-error" id={`${id}-body-error`} role="alert">
              {errors.body}
            </p>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor={`${id}-time`}>Date and time</label>
          <input
            id={`${id}-time`}
            type="datetime-local"
            value={time}
            aria-invalid={errors.time !== undefined}
            aria-describedby={errors.time === undefined ? undefined : `${id}-time-error`}
            onChange={(event) => {
              setTime(event.target.value);
              setErrors((shown) => ({ ...shown, time: undefined }));
            }}
          />
          {errors.time !== undefined ? (
            <p className="field-error" id={`${id}-time-error`} role="alert">
              {errors.time}
            </p>
          ) : null}
        </div>
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button className="button button--ghost" type="button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button className="button button--primary" type="submit" disabled={busy}>
              Save
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

function DeleteDialog({
  busy,
  onDelete,
  onClose,
}: {
  busy: boolean;
  onDelete: () => Promise<void>;
  onClose: () => void;
}): React.JSX.Element {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <Dialog
      title="Delete scheduled message?"
      testId="scheduled-delete-dialog"
      busy={busy}
      onClose={onClose}
    >
      <div className="channel-topic-form deactivate-member-form">
        <div className="deactivate-member-body">
          <p>It won’t be sent, and its text is gone.</p>
        </div>
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button
              ref={cancel}
              type="button"
              className="button button--ghost"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button button--danger"
              disabled={busy}
              onClick={() => void onDelete()}
            >
              Delete
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
