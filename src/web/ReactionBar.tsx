import { useCallback, useEffect, useRef, useState } from "react";

import type { Message } from "../shared/api";
import { formatReactionReactors } from "../shared/reactions";
import { ApiRequestError } from "./api";
import { EmojiPicker } from "./EmojiPicker";

type ReactionAction = "add" | "remove";

/** Inline error text for a failed Reaction operation without echoing Message content. */
function reactionErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    return error.message;
  }
  return "Could not update the reaction. Please try again.";
}

export interface ReactionBarProps {
  /** Canonical Message whose viewer-specific Reaction summary is rendered. */
  message: Message;
  /** Adds the acting Member's Reaction; rejects with an API error on failure. */
  onAddReaction: (messageId: string, emoji: string) => Promise<void>;
  /** Removes the acting Member's own Reaction; rejects with an API error on failure. */
  onRemoveReaction: (messageId: string, emoji: string) => Promise<void>;
  /** True while another destructive action on the Message (delete) is in flight. */
  disabled?: boolean;
}

/**
 * Reactions display and controls for one live Message, shared by the main
 * timeline and the Thread panel (roots and Replies, Channels and DMs).
 *
 * - Groups by emoji with counts and who-reacted: each chip's accessible name
 *   lists reactors as "Display Name (@handle)" (never email) plus whether the
 *   acting Member reacted, and its `title` tooltip shows the same email-free
 *   who-reacted list. Chips with `reactedByMe` are visually pressed.
 * - Clicking a chip toggles the acting Member's own Reaction tuple: add when
 *   absent, remove when present. Clicking a chip for somebody else's Reaction
 *   only adds the acting Member's own; there is no Admin or other-Member
 *   removal path.
 * - "Add reaction" opens the built-in Unicode picker. Choosing an emoji adds
 *   it, or removes the acting Member's existing Reaction with that emoji.
 * - While a Reaction request is pending, all controls are disabled and a
 *   "Saving…" status is exposed; a failed request shows an inline error and a
 *   Retry button that repeats the same operation. Tombstones never render this
 *   component, and a Message that becomes a Tombstone unmounts it, so controls
 *   are inert for deleted Messages.
 * - The component is rendered only by MessageItem when the acting Member has
 *   Conversation access (the timeline/Thread panel is member-only) and only on
 *   server-confirmed Messages; optimistic local entries have no Reaction
 *   controls.
 */
export function ReactionBar({
  message,
  onAddReaction,
  onRemoveReaction,
  disabled = false,
}: ReactionBarProps): React.JSX.Element {
  const [pending, setPending] = useState<{ action: ReactionAction; emoji: string } | null>(null);
  const [error, setError] = useState<{
    message: string;
    action: ReactionAction;
    emoji: string;
  } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const busy = pending !== null;

  // Controls become inert when a delete is in flight or the Message is being
  // replaced; close any open picker so no stale selection can be applied.
  useEffect(() => {
    if (disabled) {
      setPickerOpen(false);
    }
  }, [disabled]);

  // Close the picker when the pointer goes down anywhere outside this bar.
  useEffect(() => {
    if (!pickerOpen) {
      return;
    }
    function handlePointerDown(event: PointerEvent): void {
      if (barRef.current !== null && !barRef.current.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [pickerOpen]);

  const runOperation = useCallback(
    async (action: ReactionAction, emoji: string): Promise<void> => {
      if (busy || disabled) {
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
    [busy, disabled, message.id, onAddReaction, onRemoveReaction],
  );

  /** Closes the picker and returns focus to the trigger (Escape/close path). */
  function closePicker(): void {
    setPickerOpen(false);
    addButtonRef.current?.focus();
  }

  function chooseFromPicker(emoji: string): void {
    setPickerOpen(false);
    const alreadyMine = message.reactions.some(
      (summary) => summary.emoji === emoji && summary.reactedByMe,
    );
    void runOperation(alreadyMine ? "remove" : "add", emoji);
  }

  function retry(): void {
    if (error === null || busy || disabled) {
      return;
    }
    void runOperation(error.action, error.emoji);
  }

  const selectedEmojis = message.reactions
    .filter((summary) => summary.reactedByMe)
    .map((summary) => summary.emoji);

  return (
    <div
      className="reaction-bar"
      data-testid="reaction-bar"
      ref={barRef}
      aria-busy={busy || undefined}
    >
      {message.reactions.length > 0 ? (
        <ul className="reaction-list" aria-label="Reactions">
          {message.reactions.map((summary) => {
            const mine = summary.reactedByMe;
            const reactorsText = formatReactionReactors(summary.reactors);
            const people = summary.count === 1 ? "person" : "people";
            const label = `${summary.emoji} reaction, ${summary.count} ${people}: ${reactorsText}. ${
              mine ? "You reacted. Activate to remove your reaction." : "Activate to react."
            }`;
            return (
              <li key={summary.emoji}>
                <button
                  type="button"
                  className={`reaction-chip${mine ? " reaction-chip--mine" : ""}`}
                  data-testid="reaction-chip"
                  data-emoji={summary.emoji}
                  data-count={summary.count}
                  data-reacted-by-me={mine ? "true" : "false"}
                  aria-pressed={mine}
                  aria-label={label}
                  title={`Reacted by ${reactorsText}`}
                  disabled={busy || disabled}
                  onClick={() => {
                    void runOperation(mine ? "remove" : "add", summary.emoji);
                  }}
                >
                  <span className="reaction-emoji" aria-hidden="true">
                    {summary.emoji}
                  </span>
                  <span className="reaction-count" aria-hidden="true">
                    {summary.count}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <div className="reaction-controls">
        <button
          ref={addButtonRef}
          type="button"
          className="reaction-add-button"
          data-testid="reaction-add-button"
          aria-label={pickerOpen ? "Close reaction picker" : "Add reaction"}
          aria-haspopup="dialog"
          aria-expanded={pickerOpen}
          title="Add reaction"
          disabled={busy || disabled}
          onClick={() => {
            setPickerOpen((open) => !open);
          }}
        >
          <span aria-hidden="true">☺</span>
        </button>
      </div>

      {pickerOpen ? (
        <EmojiPicker
          selectedEmojis={selectedEmojis}
          disabled={busy || disabled}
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
