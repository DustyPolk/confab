import { useEffect, useRef, useState } from "react";

import type { NotificationPreferenceLevel } from "../shared/api";
import { ApiRequestError, updateConversationNotificationPreference } from "./api";
import { BellIcon, BellOffIcon, CheckIcon, ChevronDownIcon } from "./Icons";

interface NotificationPreferencePickerProps {
  conversationId: string;
  level: NotificationPreferenceLevel;
  onPreferenceChange?: (conversationId: string, level: NotificationPreferenceLevel) => void;
  onSignedOut: () => void;
}

const PREFERENCE_OPTIONS: ReadonlyArray<{
  readonly level: NotificationPreferenceLevel;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}> = [
  {
    level: "all",
    label: "All messages",
    shortLabel: "All",
    description: "Alert for every new message and reply",
  },
  {
    level: "mentions",
    label: "Mentions only",
    shortLabel: "Mentions",
    description: "Alert for @mentions and participated threads",
  },
  {
    level: "muted",
    label: "Muted",
    shortLabel: "Muted",
    description: "Dim in sidebar and silence all alerts",
  },
];

function optionForLevel(level: NotificationPreferenceLevel) {
  return PREFERENCE_OPTIONS.find((option) => option.level === level) ?? PREFERENCE_OPTIONS[1]!;
}

/**
 * Compact header popover allowing a Member to pick their server-persisted
 * per-Conversation Notification preference (`all`, `mentions`, or `muted`).
 */
export function NotificationPreferencePicker({
  conversationId,
  level,
  onPreferenceChange,
  onSignedOut,
}: NotificationPreferencePickerProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setOpen(false);
    setError(null);
  }, [conversationId]);

  useEffect(() => {
    if (!open) {
      return;
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target as Node;
      if (containerRef.current !== null && !containerRef.current.contains(target)) {
        setOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  async function handleSelect(nextLevel: NotificationPreferenceLevel): Promise<void> {
    if (saving) {
      return;
    }
    if (nextLevel === level) {
      setOpen(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await updateConversationNotificationPreference(conversationId, nextLevel);
      onPreferenceChange?.(result.conversationId, result.level);
      setOpen(false);
    } catch (caught) {
      if (caught instanceof ApiRequestError) {
        if (caught.status === 401) {
          onSignedOut();
          return;
        }
        setError(caught.message);
      } else {
        setError("Could not update notification preference.");
      }
    } finally {
      setSaving(false);
    }
  }

  const current = optionForLevel(level);

  return (
    <div className="notification-picker" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`notification-picker-trigger${level === "muted" ? " notification-picker-trigger--muted" : ""}`}
        data-testid="notification-preference-trigger"
        data-notification-preference={level}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Notifications: ${current.label}`}
        title={`Notifications: ${current.label}`}
        disabled={saving}
        onClick={() => {
          setError(null);
          setOpen((isOpen) => !isOpen);
        }}
      >
        {level === "muted" ? <BellOffIcon size={15} /> : <BellIcon size={15} />}
        <span className="notification-picker-label">{current.shortLabel}</span>
        <ChevronDownIcon size={12} />
      </button>

      {open ? (
        <div
          className="notification-picker-menu"
          role="menu"
          aria-label="Notification preference"
          data-testid="notification-preference-menu"
        >
          <div className="notification-picker-heading">Notifications</div>
          {PREFERENCE_OPTIONS.map((option) => {
            const selected = option.level === level;
            return (
              <button
                key={option.level}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={`notification-picker-option${selected ? " notification-picker-option--selected" : ""}`}
                data-testid={`notification-option-${option.level}`}
                disabled={saving}
                onClick={() => {
                  void handleSelect(option.level);
                }}
              >
                <span className="notification-picker-option-check" aria-hidden="true">
                  {selected ? <CheckIcon size={14} /> : null}
                </span>
                <span className="notification-picker-option-copy">
                  <span className="notification-picker-option-title">{option.label}</span>
                  <span className="notification-picker-option-desc">{option.description}</span>
                </span>
              </button>
            );
          })}
          {error !== null ? (
            <p className="notification-picker-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
