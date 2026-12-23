import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useIsArchived } from "./archived";

/** How long typing pauses before it is saved. */
const AUTOSAVE_MS = 800;

/**
 * Text that grows with its content and saves itself after a pause, on leaving
 * the field, and when it is taken off the screen. While someone types, their
 * text stays put even if another Member changes the saved one.
 */
export function AutosaveText({
  className,
  label,
  placeholder,
  value,
  maxLength,
  singleLine = false,
  onEnter,
  onSave,
}: {
  className: string;
  label: string;
  placeholder?: string;
  value: string;
  maxLength: number;
  /** Enter leaves the field, and an empty text is not saved. */
  singleLine?: boolean;
  /** Called when Enter leaves a `singleLine` field. */
  onEnter?: () => void;
  onSave: (value: string) => Promise<boolean>;
}): React.JSX.Element {
  const archived = useIsArchived();
  const [draft, setDraft] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const shown = draft ?? value;

  /** The last text handed to `onSave`, so that one text is never sent twice. */
  const sent = useRef(value);
  async function flush(): Promise<boolean> {
    const text = draft?.trim();
    if (text === undefined || text === value || text === sent.current) {
      return true;
    }
    if (singleLine && text === "") {
      return true;
    }
    sent.current = text;
    const saved = await onSave(text);
    if (!saved) {
      sent.current = value;
    }
    return saved;
  }
  const flushRef = useRef(flush);
  flushRef.current = flush;

  useEffect(() => {
    // What was typed just before the Channel was archived is saved once it is back.
    if (draft === null || archived) {
      return undefined;
    }
    const timer = setTimeout(() => {
      void flushRef.current().then((saved) => {
        // Nobody is in the field when a restored Channel saves what was left in it.
        if (saved && document.activeElement !== field.current) {
          setDraft((current) => (current === draft ? null : current));
        }
      });
    }, AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [draft, archived]);
  useEffect(() => () => void flushRef.current(), []);

  useLayoutEffect(() => {
    const element = field.current;
    if (element !== null) {
      element.style.height = "auto";
      element.style.height = `${element.scrollHeight}px`;
    }
  }, [shown]);

  return (
    <textarea
      ref={field}
      className={className}
      aria-label={label}
      placeholder={placeholder}
      rows={1}
      value={shown}
      maxLength={maxLength}
      readOnly={archived}
      onChange={(event) => {
        if (draft === null) {
          sent.current = value;
        }
        setDraft(singleLine ? event.target.value.replace(/\n/g, " ") : event.target.value);
      }}
      onBlur={() => {
        if (archived) {
          // Text that was not saved stays until the Channel is back.
          setDraft((current) => (current?.trim() === value ? null : current));
          return;
        }
        const left = draft;
        void flush().then((saved) => {
          if (saved) {
            setDraft((current) => (current === left ? null : current));
          }
        });
      }}
      onKeyDown={(event) => {
        if (singleLine && event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.blur();
          onEnter?.();
        }
      }}
    />
  );
}
