import { useCallback, useEffect, useRef, useState } from "react";

import type { Message, ReactionSummary } from "../shared/api";
import { formatReactionReactors } from "../shared/reactions";
import { customEmojiNameIn } from "../shared/custom-emoji";
import { ApiRequestError } from "./api";
import { EmojiGlyph, spokenEmoji, useCustomEmojiNamed } from "./custom-emoji";
import { EmojiPicker } from "./EmojiPicker";
import { SmilePlusIcon } from "./Icons";
import { useUserIdentity } from "./user-identity";

type ReactionAction = "add" | "remove";

/** Inline error text for a failed Reaction operation without echoing Message content. */
function reactionErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    return error.fields?.emoji ?? error.message;
  }
  return "Could not update the reaction. Please try again.";
}

export interface MessageReactionsController {
  busy: boolean;
  pickerOpen: boolean;
  error: { message: string; action: ReactionAction; emoji: string } | null;
  selectedEmojis: string[];
  togglePicker: () => void;
  closePicker: () => void;
  toggleEmoji: (emoji: string) => void;
  chooseFromPicker: (emoji: string) => void;
  retry: () => void;
  hasReactedWith: (emoji: string) => boolean;
}

export interface UseMessageReactionsParams {
  message: Message | null;
  onAddReaction?: (messageId: string, emoji: string) => Promise<void>;
  onRemoveReaction?: (messageId: string, emoji: string) => Promise<void>;
  disabled?: boolean;
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>;
}

/**
 * Coordinates Reaction toggling, EmojiPicker visibility, pending status, and
 * retry state between a Message's floating hover bar (quick-reacts + add
 * button) and its inline Reaction pills.
 */
export function useMessageReactions({
  message,
  onAddReaction,
  onRemoveReaction,
  disabled = false,
  returnFocusRef,
}: UseMessageReactionsParams): MessageReactionsController {
  const [pending, setPending] = useState<{ action: ReactionAction; emoji: string } | null>(null);
  const [error, setError] = useState<{
    message: string;
    action: ReactionAction;
    emoji: string;
  } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const busy = pending !== null;

  useEffect(() => {
    if (disabled || message === null) {
      setPickerOpen(false);
    }
  }, [disabled, message]);

  const runOperation = useCallback(
    async (action: ReactionAction, emoji: string): Promise<void> => {
      if (
        busy ||
        disabled ||
        message === null ||
        onAddReaction === undefined ||
        onRemoveReaction === undefined
      ) {
        return;
      }
      setPending({ action, emoji });
      setError(null);
      try {
        if (action === "add") {
          await onAddReaction(message.id, emoji);
        } else {
          await onRemoveReaction(message.id, emoji);
        }
      } catch (caught) {
        setError({ message: reactionErrorMessage(caught), action, emoji });
      } finally {
        setPending(null);
      }
    },
    [busy, disabled, message, onAddReaction, onRemoveReaction],
  );

  const hasReactedWith = useCallback(
    (emoji: string): boolean =>
      message?.reactions.some((summary) => summary.emoji === emoji && summary.reactedByMe) ?? false,
    [message],
  );

  const toggleEmoji = useCallback(
    (emoji: string): void => {
      const mine = hasReactedWith(emoji);
      void runOperation(mine ? "remove" : "add", emoji);
    },
    [hasReactedWith, runOperation],
  );

  const chooseFromPicker = useCallback(
    (emoji: string): void => {
      setPickerOpen(false);
      const mine = hasReactedWith(emoji);
      void runOperation(mine ? "remove" : "add", emoji);
    },
    [hasReactedWith, runOperation],
  );

  const closePicker = useCallback((): void => {
    setPickerOpen(false);
    returnFocusRef?.current?.focus();
  }, [returnFocusRef]);

  const togglePicker = useCallback((): void => {
    setPickerOpen((open) => !open);
  }, []);

  const retry = useCallback((): void => {
    if (error === null || busy || disabled) {
      return;
    }
    void runOperation(error.action, error.emoji);
  }, [busy, disabled, error, runOperation]);

  const selectedEmojis =
    message?.reactions.filter((summary) => summary.reactedByMe).map((summary) => summary.emoji) ??
    [];

  return {
    busy,
    pickerOpen,
    error,
    selectedEmojis,
    togglePicker,
    closePicker,
    toggleEmoji,
    chooseFromPicker,
    retry,
    hasReactedWith,
  };
}

export interface ReactionBarProps {
  message: Message;
  controller: MessageReactionsController;
  disabled?: boolean;
  /** Shows the Reactions without a way to add one. */
  readOnly?: boolean;
  /** Container ref used to keep outside-click picker closing aware of hover bar triggers. */
  containerRef: React.RefObject<HTMLLIElement | null>;
}

function ReactionChip({
  summary,
  disabled,
  readOnly,
  onToggle,
}: {
  summary: ReactionSummary;
  disabled: boolean;
  readOnly: boolean;
  onToggle: (emoji: string) => void;
}): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const { emoji, count, reactedByMe: mine } = summary;
  /** Nobody can add another, but one's own can be taken back. */
  const removed = useCustomEmojiNamed(customEmojiNameIn(emoji)) === null;
  const reactorsText = formatReactionReactors(summary.reactors.map(resolveUser));
  const people = count === 1 ? "person" : "people";
  const hint = readOnly
    ? ""
    : mine
      ? " You reacted. Activate to remove your reaction."
      : removed
        ? " This emoji was removed."
        : " Activate to react.";
  return (
    <button
      type="button"
      className={`reaction-chip${mine ? " reaction-chip--mine" : ""}`}
      data-testid="reaction-chip"
      data-emoji={emoji}
      data-count={count}
      data-reacted-by-me={mine ? "true" : "false"}
      aria-pressed={mine}
      aria-label={`${spokenEmoji(emoji)} reaction, ${count} ${people}: ${reactorsText}.${hint}`}
      title={`Reacted by ${reactorsText}`}
      disabled={disabled || (removed && !mine)}
      onClick={() => onToggle(emoji)}
    >
      <span className="reaction-emoji" aria-hidden="true">
        <EmojiGlyph emoji={emoji} />
      </span>
      <span className="reaction-count" aria-hidden="true">
        {count}
      </span>
    </button>
  );
}

/**
 * Slack-style inline Reaction pills beneath a live Message. Renders nothing
 * when there are no reactions, no in-flight update, no error, and no open
 * picker so Messages without reactions keep a crisp Slack rhythm.
 */
export function ReactionBar({
  message,
  controller,
  disabled = false,
  readOnly = false,
  containerRef,
}: ReactionBarProps): React.JSX.Element | null {
  const { busy, pickerOpen, error, selectedEmojis, togglePicker, closePicker, toggleEmoji, chooseFromPicker, retry } =
    controller;
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!pickerOpen) {
      return;
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target as Node;
      if (containerRef.current !== null && !containerRef.current.contains(target)) {
        closePicker();
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [pickerOpen, containerRef, closePicker]);

  const hasReactions = message.reactions.length > 0;
  if (!hasReactions && !pickerOpen && !busy && error === null) {
    return null;
  }

  return (
    <div
      className={`reaction-bar${!hasReactions ? " reaction-bar--empty" : ""}`}
      data-testid="reaction-bar"
      ref={barRef}
      aria-busy={busy || undefined}
    >
      {hasReactions ? (
        <>
          <ul className="reaction-list" aria-label="Reactions">
            {message.reactions.map((summary) => (
              <li key={summary.emoji}>
                <ReactionChip
                  summary={summary}
                  disabled={busy || disabled}
                  readOnly={readOnly}
                  onToggle={toggleEmoji}
                />
              </li>
            ))}
          </ul>
          {readOnly ? null : (
            <button
              type="button"
              className="reaction-add-chip"
              aria-label={pickerOpen ? "Close reaction picker" : "Add another reaction"}
              aria-haspopup="dialog"
              aria-expanded={pickerOpen}
              title="Add reaction"
              disabled={busy || disabled}
              onClick={togglePicker}
            >
              <SmilePlusIcon size={15} />
            </button>
          )}
        </>
      ) : null}

      {pickerOpen ? (
        <EmojiPicker
          selectedEmojis={selectedEmojis}
          disabled={busy || disabled}
          offerCustom
          onSelect={chooseFromPicker}
          onClose={closePicker}
        />
      ) : null}

      {busy ? (
        <span className="reaction-status" role="status">
          Saving…
        </span>
      ) : null}

      {error !== null ? (
        <div className="reaction-error-row">
          <p className="message-error" role="alert">
            {error.message}
          </p>
          <button
            className="message-action"
            type="button"
            data-testid="reaction-retry-button"
            disabled={busy || disabled}
            onClick={retry}
          >
            Retry
          </button>
        </div>
      ) : null}
    </div>
  );
}
