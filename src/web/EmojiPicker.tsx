import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { REACTION_PICKER_EMOJIS, validateReactionEmojiEntry } from "../shared/reactions";

export interface EmojiPickerProps {
  /** Emoji the acting Member has already reacted with, shown as pressed. */
  selectedEmojis: readonly string[];
  /** Chooses one emoji; adding or removing is decided by the caller from own state. */
  onSelect: (emoji: string) => void;
  /** Closes the picker (Escape); the caller restores focus to the add button. */
  onClose: () => void;
  disabled?: boolean;
  /** What the picker is for, when not for Reactions. */
  label?: string;
  optionLabel?: (emoji: string) => string;
}

/**
 * Built-in Unicode emoji picker for Reactions, and for the Custom status.
 *
 * Scope: a fixed, bundled grid of common Unicode emoji (`REACTION_PICKER_EMOJIS`,
 * including multi-codepoint sequences such as ❤️) plus a labelled free-entry
 * field for any other Unicode emoji accepted by the shared validation rule
 * (`validateReactionEmojiEntry`), so the API's full Unicode scope is reachable
 * in the browser. There are no custom emoji, images, shortcodes, search, or
 * external requests; the picker renders native Unicode text, so no CDN or image
 * assets are loaded. Selecting an emoji the acting Member already used toggles
 * that Reaction off; otherwise it adds the Reaction.
 */
export function EmojiPicker({
  selectedEmojis,
  onSelect,
  onClose,
  disabled = false,
  label: pickerLabel = "Choose a reaction emoji",
  optionLabel,
}: EmojiPickerProps): React.JSX.Element {
  const firstButtonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [entry, setEntry] = useState("");
  const [error, setError] = useState<string | null>(null);
  const idBase = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const inputId = `reaction-picker-entry-input-${idBase}`;
  const errorId = `reaction-picker-entry-error-${idBase}`;

  // Move focus into the dialog when it opens so keyboard and screen-reader
  // users land on the first emoji and Escape works immediately.
  useEffect(() => {
    firstButtonRef.current?.focus();
  }, []);

  const selected = new Set(selectedEmojis);

  function handleEntrySubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (disabled) {
      return;
    }
    const validation = validateReactionEmojiEntry(entry);
    if (!validation.ok) {
      setError(validation.message);
      inputRef.current?.focus();
      return;
    }
    setError(null);
    onSelect(validation.value);
  }

  return (
    <div
      className="reaction-picker"
      role="dialog"
      aria-label={pickerLabel}
      data-testid="reaction-picker"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <p className="reaction-picker-title" aria-hidden="true">
        Choose a Unicode emoji
      </p>
      <form className="reaction-picker-entry" onSubmit={handleEntrySubmit} noValidate>
        <label className="reaction-picker-entry-label" htmlFor={inputId}>
          Enter any emoji
        </label>
        <div className="reaction-picker-entry-row">
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            className="reaction-picker-input"
            data-testid="reaction-picker-input"
            value={entry}
            placeholder="Type or paste an emoji"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={error !== null ? "true" : undefined}
            aria-describedby={error !== null ? errorId : undefined}
            onChange={(event) => {
              setEntry(event.target.value);
              if (error !== null) {
                setError(null);
              }
            }}
          />
          <button
            type="submit"
            className="reaction-picker-submit"
            data-testid="reaction-picker-submit"
            title="Add emoji"
            disabled={disabled}
          >
            Add
          </button>
        </div>
        {error !== null ? (
          <p
            id={errorId}
            className="reaction-picker-error"
            data-testid="reaction-picker-error"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </form>
      <div className="reaction-picker-grid" role="group" aria-label="Emoji">
        {REACTION_PICKER_EMOJIS.map((emoji, index) => {
          const isSelected = selected.has(emoji);
          const label =
            optionLabel?.(emoji) ??
            (isSelected ? `Remove your ${emoji} reaction` : `React with ${emoji}`);
          return (
            <button
              key={emoji}
              ref={index === 0 ? firstButtonRef : undefined}
              type="button"
              className="reaction-picker-emoji"
              data-testid="reaction-picker-emoji"
              data-emoji={emoji}
              aria-label={label}
              aria-pressed={isSelected}
              title={label}
              disabled={disabled}
              onClick={() => {
                onSelect(emoji);
              }}
            >
              <span aria-hidden="true">{emoji}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
