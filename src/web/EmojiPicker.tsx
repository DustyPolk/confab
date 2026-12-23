import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { customEmojiImagePath, customEmojiText } from "../shared/custom-emoji";
import { REACTION_PICKER_EMOJIS, validateReactionEmojiEntry } from "../shared/reactions";
import { EmojiPicture, spokenEmoji, useCustomEmoji, useCustomEmojiSet } from "./custom-emoji";
import { findCustomEmoji, readNameSearch } from "./custom-emoji-state";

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
  /** Whether the Workspace's Custom emoji can be chosen too, as `:name:`. */
  offerCustom?: boolean;
  optionLabel?: (emoji: string) => string;
}

/**
 * Emoji picker for Reactions, and for the Custom status.
 *
 * Scope: a fixed, bundled grid of common Unicode emoji (`REACTION_PICKER_EMOJIS`,
 * including multi-codepoint sequences such as ❤️) plus a labelled free-entry
 * field for any other Unicode emoji accepted by the shared validation rule
 * (`validateReactionEmojiEntry`), so the API's full Unicode scope is reachable
 * in the browser. With `offerCustom` the Workspace's Custom emoji follow the grid,
 * and the same field finds them by name. Their pictures come from this server, and
 * only those in view are loaded. Unicode emoji are native text without a search.
 * Selecting an emoji the acting Member already used toggles
 * that Reaction off; otherwise it adds the Reaction.
 */
export function EmojiPicker({
  selectedEmojis,
  onSelect,
  onClose,
  disabled = false,
  label: pickerLabel = "Choose a reaction emoji",
  optionLabel,
  offerCustom = false,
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
  const customEmoji = useCustomEmojiSet();
  const openCustomEmojiPage = useCustomEmoji()?.openPage;
  /** Part of a Custom emoji's name, while that is what the field holds. */
  const search = offerCustom ? readNameSearch(entry) : null;
  const custom = offerCustom ? findCustomEmoji(customEmoji, search ?? "") : [];

  function handleEntrySubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (disabled) {
      return;
    }
    if (search !== null && custom[0] !== undefined) {
      onSelect(customEmojiText(custom[0].name));
      return;
    }
    const validation = validateReactionEmojiEntry(entry);
    if (!validation.ok) {
      setError(
        offerCustom ? "Enter one emoji, or the name of a Custom emoji." : validation.message,
      );
      inputRef.current?.focus();
      return;
    }
    setError(null);
    onSelect(validation.value);
  }

  function renderOption(
    emoji: string,
    glyph: React.ReactNode,
    ref?: React.Ref<HTMLButtonElement>,
  ): React.JSX.Element {
    const isSelected = selected.has(emoji);
    const spoken = spokenEmoji(emoji);
    const label =
      optionLabel?.(emoji) ??
      (isSelected ? `Remove your ${spoken} reaction` : `React with ${spoken}`);
    return (
      <button
        key={emoji}
        ref={ref}
        type="button"
        className="reaction-picker-emoji"
        data-testid="reaction-picker-emoji"
        data-emoji={emoji}
        aria-label={label}
        aria-pressed={isSelected}
        title={label}
        disabled={disabled}
        onClick={() => onSelect(emoji)}
      >
        <span aria-hidden="true">{glyph}</span>
      </button>
    );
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
        Choose an emoji
      </p>
      <form className="reaction-picker-entry" onSubmit={handleEntrySubmit} noValidate>
        <label className="reaction-picker-entry-label" htmlFor={inputId}>
          {offerCustom ? "Find or enter an emoji" : "Enter any emoji"}
        </label>
        <div className="reaction-picker-entry-row">
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            className="reaction-picker-input"
            data-testid="reaction-picker-input"
            value={entry}
            placeholder={offerCustom ? "A name, or any emoji" : "Type or paste an emoji"}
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
      <div className={offerCustom ? "reaction-picker-options" : undefined}>
        {search === null ? (
          <div className="reaction-picker-grid" role="group" aria-label="Emoji">
            {REACTION_PICKER_EMOJIS.map((emoji, index) =>
              renderOption(emoji, emoji, index === 0 ? firstButtonRef : undefined),
            )}
          </div>
        ) : null}
        {custom.length > 0 ? (
          <>
            <p className="reaction-picker-title" aria-hidden="true">
              Custom emoji
            </p>
            <div className="reaction-picker-grid reaction-picker-grid--custom" role="group" aria-label="Custom emoji">
              {custom.map(({ id, name }) =>
                renderOption(
                  customEmojiText(name),
                  <EmojiPicture src={customEmojiImagePath(id)} text={name} inLongList />,
                ),
              )}
            </div>
          </>
        ) : null}
        {search !== null && custom.length === 0 ? (
          <p className="reaction-picker-none" role="status">
            No Custom emoji has this name.
          </p>
        ) : null}
      </div>
      {offerCustom && openCustomEmojiPage !== undefined ? (
        <button type="button" className="reaction-picker-manage" onClick={openCustomEmojiPage}>
          Add emoji
        </button>
      ) : null}
    </div>
  );
}
