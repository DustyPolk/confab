import { useEffect, useRef } from "react";

import { REACTION_PICKER_EMOJIS } from "../shared/reactions";

export interface EmojiPickerProps {
  /** Emoji the acting Member has already reacted with, shown as pressed. */
  selectedEmojis: readonly string[];
  /** Chooses one emoji; adding or removing is decided by the caller from own state. */
  onSelect: (emoji: string) => void;
  /** Closes the picker (Escape); the caller restores focus to the add button. */
  onClose: () => void;
  disabled?: boolean;
}

/**
 * Built-in Unicode emoji picker for Reactions.
 *
 * Scope: a fixed, bundled grid of common Unicode emoji (`REACTION_PICKER_EMOJIS`,
 * including multi-codepoint sequences such as ❤️). There are no custom emoji,
 * images, shortcodes, skin-tone variants, search, or external requests; the
 * picker renders native Unicode text, so no CDN or image assets are loaded. The
 * API accepts any emoji satisfying the shared Unicode validation rule, not only
 * this grid. Selecting an emoji the acting Member already used toggles that
 * Reaction off; otherwise it adds the Reaction.
 */
export function EmojiPicker({
  selectedEmojis,
  onSelect,
  onClose,
  disabled = false,
}: EmojiPickerProps): React.JSX.Element {
  const firstButtonRef = useRef<HTMLButtonElement>(null);

  // Move focus into the dialog when it opens so keyboard and screen-reader
  // users land on the first emoji and Escape works immediately.
  useEffect(() => {
    firstButtonRef.current?.focus();
  }, []);

  const selected = new Set(selectedEmojis);

  return (
    <div
      className="reaction-picker"
      role="dialog"
      aria-label="Choose a reaction emoji"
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
      <div className="reaction-picker-grid" role="group" aria-label="Emoji">
        {REACTION_PICKER_EMOJIS.map((emoji, index) => {
          const isSelected = selected.has(emoji);
          const label = isSelected ? `Remove your ${emoji} reaction` : `React with ${emoji}`;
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
