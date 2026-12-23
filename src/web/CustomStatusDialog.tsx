import { useEffect, useId, useRef, useState } from "react";

import type { CustomStatus } from "../shared/api";
import { CUSTOM_STATUS_MAX_CHARACTERS, validateSetCustomStatusInput } from "../shared/custom-status";
import { ApiRequestError } from "./api";
import { Dialog } from "./ChannelSettingsDialogs";
import { useCustomStatus } from "./custom-status";
import { READY_STATUSES, endOf, type StatusEnd } from "./custom-status-state";
import { EmojiPicker } from "./EmojiPicker";
import { CloseIcon, SmilePlusIcon } from "./Icons";
import { readLocalInput, toLocalInput } from "./reminder-times";

const ENDS: ReadonlyArray<{ value: StatusEnd; label: string }> = [
  { value: "30m", label: "In 30 minutes" },
  { value: "1h", label: "In 1 hour" },
  { value: "today", label: "Today" },
  { value: "week", label: "This week" },
  { value: "never", label: "Never" },
  { value: "custom", label: "At a date and time…" },
];

type Errors = Partial<Record<"text" | "endsAt" | "form", string>>;

/** Sets the Member's own Custom status: a ready one, or an emoji and a text of choice. */
export function CustomStatusDialog({
  userId,
  onSave,
  onClose,
  onSignedOut,
}: {
  userId: string;
  onSave: (customStatus: CustomStatus) => Promise<void>;
  onClose: () => void;
  onSignedOut: () => void;
}): React.JSX.Element {
  const id = useId();
  const current = useCustomStatus(userId);
  const [emoji, setEmoji] = useState(current?.emoji ?? null);
  const [text, setText] = useState(current?.text ?? "");
  const [end, setEnd] = useState<StatusEnd>(
    current === null ? "today" : current.endsAt === null ? "never" : "custom",
  );
  const [endInput, setEndInput] = useState(() =>
    toLocalInput(
      current?.endsAt == null ? new Date(Date.now() + 60 * 60_000) : new Date(current.endsAt),
    ),
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const emojiButton = useRef<HTMLButtonElement>(null);
  const textInput = useRef<HTMLInputElement>(null);
  useEffect(() => textInput.current?.focus(), []);

  const closePicker = (): void => {
    setPickerOpen(false);
    emojiButton.current?.focus();
  };

  /** The end as chosen, or what is wrong with it. */
  function readEnd(): { ok: true; endsAt: string | null } | { ok: false; error: string } {
    const now = new Date();
    if (end !== "custom") {
      return { ok: true, endsAt: endOf(end, now)?.toISOString() ?? null };
    }
    const read = readLocalInput(endInput, now);
    return read.ok ? { ok: true, endsAt: read.at.toISOString() } : read;
  }

  async function submit(): Promise<void> {
    const readTime = readEnd();
    const input = validateSetCustomStatusInput({
      emoji,
      text,
      endsAt: readTime.ok ? readTime.endsAt : null,
    });
    if (!readTime.ok || !input.ok) {
      setErrors({
        text: input.ok ? undefined : input.fields.text,
        endsAt: readTime.ok ? undefined : readTime.error,
      });
      return;
    }
    setBusy(true);
    setErrors({});
    try {
      await onSave(input.values);
      onClose();
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      setBusy(false);
      const fields = caught instanceof ApiRequestError ? caught.fields : undefined;
      setErrors(
        fields === undefined
          ? {
              form:
                caught instanceof ApiRequestError
                  ? caught.message
                  : "Could not set your status. Please try again.",
            }
          : { text: fields.text ?? fields.emoji, endsAt: fields.endsAt },
      );
    }
  }

  const formId = `${id}-form`;
  return (
    <Dialog title="Set a status" testId="custom-status-dialog" busy={busy} onClose={onClose}>
      <div className="channel-topic-form custom-status-form">
        <p className="field-hint">Everyone in the Workspace can see it.</p>
        <div className="custom-status-ready" role="group" aria-label="Ready ones">
          {READY_STATUSES.map((ready) => (
            <button
              key={ready.text}
              type="button"
              className="custom-status-ready-btn"
              disabled={busy}
              onClick={() => {
                setEmoji(ready.emoji);
                setText(ready.text);
                setEnd(ready.end);
                setErrors({});
              }}
            >
              <span aria-hidden="true">{ready.emoji}</span> {ready.text}
            </button>
          ))}
        </div>
        <div className="field">
          <label htmlFor={`${id}-text`}>What are you up to?</label>
          <div className="custom-status-entry">
            <button
              ref={emojiButton}
              type="button"
              className="custom-status-emoji-btn"
              aria-label={emoji === null ? "Choose an emoji" : `Emoji ${emoji}. Change it`}
              title="Choose an emoji"
              aria-expanded={pickerOpen}
              disabled={busy}
              onClick={() => setPickerOpen((open) => !open)}
            >
              {emoji ?? <SmilePlusIcon size={18} />}
            </button>
            <input
              ref={textInput}
              id={`${id}-text`}
              form={formId}
              type="text"
              value={text}
              disabled={busy}
              autoComplete="off"
              placeholder={`Up to ${CUSTOM_STATUS_MAX_CHARACTERS} characters`}
              aria-invalid={errors.text !== undefined}
              aria-describedby={errors.text === undefined ? undefined : `${id}-text-error`}
              onChange={(event) => {
                setText(event.target.value);
                setErrors({});
              }}
            />
            {emoji !== null ? (
              <button
                type="button"
                className="button button--ghost"
                disabled={busy}
                onClick={() => {
                  setEmoji(null);
                  emojiButton.current?.focus();
                }}
              >
                No emoji
              </button>
            ) : null}
          </div>
          {errors.text !== undefined ? (
            <p className="field-error" id={`${id}-text-error`} role="alert">
              {errors.text}
            </p>
          ) : null}
        </div>
        {pickerOpen ? (
          <EmojiPicker
            label="Choose an emoji for your status"
            optionLabel={(option) => `Use ${option}`}
            selectedEmojis={emoji === null ? [] : [emoji]}
            onSelect={(chosen) => {
              setEmoji(chosen);
              setErrors({});
              closePicker();
            }}
            onClose={closePicker}
          />
        ) : null}
        <div className="field">
          <label htmlFor={`${id}-end`}>Ends</label>
          <select
            id={`${id}-end`}
            form={formId}
            value={end}
            disabled={busy}
            onChange={(event) => {
              setEnd(event.target.value as StatusEnd);
              setErrors({});
            }}
          >
            {ENDS.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {end === "custom" ? (
            <input
              form={formId}
              type="datetime-local"
              aria-label="End date and time"
              value={endInput}
              disabled={busy}
              aria-invalid={errors.endsAt !== undefined}
              aria-describedby={errors.endsAt === undefined ? undefined : `${id}-end-error`}
              onChange={(event) => {
                setEndInput(event.target.value);
                setErrors({});
              }}
            />
          ) : null}
          {errors.endsAt !== undefined ? (
            <p className="field-error" id={`${id}-end-error`} role="alert">
              {errors.endsAt}
            </p>
          ) : null}
        </div>
        {errors.form !== undefined ? (
          <p className="field-error" role="alert">
            {errors.form}
          </p>
        ) : null}
        <form
          id={formId}
          className="channel-topic-actions"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <span />
          <div className="channel-topic-actions-right">
            <button className="button button--ghost" type="button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button className="button button--primary" type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save status"}
            </button>
          </div>
        </form>
      </div>
    </Dialog>
  );
}

/** What the account menu offers for it. */
export function CustomStatusMenuItems({
  userId,
  disabled,
  onSet,
  onClear,
}: {
  userId: string;
  disabled: boolean;
  onSet: () => void;
  onClear: () => void;
}): React.JSX.Element {
  const status = useCustomStatus(userId);
  return (
    <>
      <button
        type="button"
        role="menuitem"
        className="slack-account-menu-btn"
        disabled={disabled}
        onClick={onSet}
      >
        <SmilePlusIcon size={15} />
        <span>{status === null ? "Set a status" : "Change your status"}</span>
      </button>
      {status === null ? null : (
        <button
          type="button"
          role="menuitem"
          className="slack-account-menu-btn"
          disabled={disabled}
          onClick={onClear}
        >
          <CloseIcon size={15} />
          <span>Clear your status</span>
        </button>
      )}
    </>
  );
}
