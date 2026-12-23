import { useEffect, useMemo, useRef, useState } from "react";

import type { MemberDirectoryEntry } from "../shared/api";
import { isBot } from "../shared/bots";
import { fetchMembers } from "./api";
import { AuthorBadge } from "./AuthorBadge";
import { usePresence } from "./presence";
import { useLiveResource } from "./use-live-resource";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";

export interface MemberPickerProps {
  /** Unique prefix for DOM ids so multiple pickers can coexist on one screen. */
  id: string;
  label: string;
  hint?: string;
  placeholder?: string;
  /** Exclude these User IDs from results (for example the current User in a DM picker). */
  excludeIds?: readonly string[];
  /** Which Users can be chosen at all; everyone when omitted. */
  offers?: (userId: string) => boolean;
  /** Said when there is nobody at all to choose. */
  emptyText?: string;
  /** Currently selected Member, or null when nothing is selected. */
  selected: MemberDirectoryEntry | null;
  /**
   * Called with the chosen Member, or null when the selection is cleared or the
   * Admin edits the search text after choosing someone.
   */
  onSelect: (member: MemberDirectoryEntry | null) => void;
  disabled?: boolean;
  /**
   * Optional externally loaded active-Member list. When omitted, the picker
   * loads active Members from GET /api/members (never emails).
   */
  members?: readonly MemberDirectoryEntry[];
  /** Called when the directory request is rejected as unauthorized (401). */
  onUnauthorized: () => void;
}

const loadMembers = async (signal: AbortSignal): Promise<readonly MemberDirectoryEntry[]> =>
  (await fetchMembers(signal)).members;
/** `useUserIdentity` already keeps the names and Avatars shown here current. */
const ignoreEvent = (members: readonly MemberDirectoryEntry[]) => members;

/**
 * Reusable accessible Member picker for active Members. Searches display names
 * and Handles, renders each result with its derived Avatar and Handle, and
 * never displays or requests emails. It is a combobox with a listbox of
 * options and keyboard support (ArrowUp/ArrowDown/Enter/Escape).
 */
export function MemberPicker({
  id,
  label,
  hint,
  placeholder,
  excludeIds,
  offers,
  emptyText = "No active Members are available.",
  selected,
  onSelect,
  disabled = false,
  members,
  onUnauthorized,
}: MemberPickerProps): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const presence = usePresence();
  const directory = useLiveResource(
    members === undefined ? loadMembers : null,
    ignoreEvent,
    { onSignedOut: onUnauthorized, onAccessLost: async () => {} },
    { keepContent: true },
  );
  const loaded = members ?? directory.value;
  const loadError = directory.error;
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const resolvedSelected = selected !== null ? resolveUser(selected) : null;
  const excluded = useMemo(() => new Set(excludeIds ?? []), [excludeIds]);
  const allCandidates = useMemo(
    () =>
      (loaded ?? [])
        .filter((member) => !excluded.has(member.id) && (offers?.(member.id) ?? true))
        .map(resolveUser),
    [loaded, excluded, offers, resolveUser],
  );
  const normalizedQuery = query.trim().toLowerCase();
  const handleQuery = normalizedQuery.startsWith("@")
    ? normalizedQuery.slice(1)
    : normalizedQuery;
  const candidates = useMemo(() => {
    if (normalizedQuery.length === 0) {
      return allCandidates;
    }
    return allCandidates.filter(
      (member) =>
        member.displayName.toLowerCase().includes(normalizedQuery) ||
        member.handle.toLowerCase().includes(handleQuery),
    );
  }, [allCandidates, normalizedQuery, handleQuery]);

  const activeOptionIndex =
    candidates.length === 0 ? -1 : Math.min(activeIndex, candidates.length - 1);
  const activeOption = activeOptionIndex >= 0 ? candidates[activeOptionIndex] : undefined;

  const inputId = `${id}-input`;
  const hintId = `${id}-hint`;
  const listboxId = `${id}-listbox`;
  const showList = open && !disabled && loadError === null && loaded !== null;

  useEffect(() => {
    if (!showList || activeOption === undefined) {
      return;
    }
    document.getElementById(`${id}-option-${activeOption.id}`)?.scrollIntoView({ block: "nearest" });
  }, [showList, activeOption, id]);

  function choose(member: MemberDirectoryEntry): void {
    onSelect(member);
    setQuery("");
    setActiveIndex(0);
    setOpen(false);
  }

  function clearSelection(): void {
    onSelect(null);
    setQuery("");
    setActiveIndex(0);
    setOpen(false);
    inputRef.current?.focus();
  }

  function handleChange(event: React.ChangeEvent<HTMLInputElement>): void {
    setQuery(event.target.value);
    // Editing the search text invalidates any previous selection so the parent
    // can never act on a Member that is no longer shown as selected.
    if (selected !== null) {
      onSelect(null);
    }
    setActiveIndex(0);
    setOpen(true);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(0);
        return;
      }
      if (candidates.length > 0) {
        setActiveIndex((current) => (Math.min(current, candidates.length - 1) + 1) % candidates.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(candidates.length > 0 ? candidates.length - 1 : 0);
        return;
      }
      if (candidates.length > 0) {
        setActiveIndex(
          (current) =>
            (Math.min(current, candidates.length - 1) - 1 + candidates.length) % candidates.length,
        );
      }
      return;
    }
    if (event.key === "Enter") {
      if (showList && activeOption !== undefined) {
        event.preventDefault();
        choose(activeOption);
      }
      return;
    }
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        setOpen(false);
      }
    }
  }

  const describedBy = [hint !== undefined ? hintId : null, loadError !== null ? `${id}-error` : null]
    .filter((value): value is string => value !== null)
    .join(" ");

  return (
    <div className="member-picker">
      <label className="member-picker-label" htmlFor={inputId}>
        {label}
      </label>
      {hint !== undefined ? (
        <p className="field-hint" id={hintId}>
          {hint}
        </p>
      ) : null}

      {resolvedSelected !== null ? (
        <div className="member-picker-selected" data-testid={`${id}-selected`}>
          <UserAvatar
            avatar={resolvedSelected.avatar}
            presence={isBot(resolvedSelected.id) ? null : presence.statusOf(resolvedSelected.id)}
          />
          <span className="member-picker-selected-copy">
            <span className="member-picker-name">
              {resolvedSelected.displayName} <AuthorBadge authorId={resolvedSelected.id} />
            </span>
            <span className="member-picker-handle">@{resolvedSelected.handle}</span>
          </span>
          <button
            className="button button--ghost"
            type="button"
            aria-label="Clear selected Member"
            onClick={clearSelection}
            disabled={disabled}
          >
            Clear
          </button>
        </div>
      ) : null}

      <input
        ref={inputRef}
        id={inputId}
        name={id}
        type="text"
        role="combobox"
        aria-expanded={showList}
        aria-controls={showList && candidates.length > 0 ? listboxId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={
          showList && activeOption !== undefined ? `${id}-option-${activeOption.id}` : undefined
        }
        aria-describedby={describedBy.length > 0 ? describedBy : undefined}
        value={query}
        onChange={handleChange}
        // It keeps the focus after a choice, so only a click can open the list again.
        onClick={() => setOpen(true)}
        onFocus={() => {
          if (!disabled) {
            setOpen(true);
          }
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={handleKeyDown}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        placeholder={placeholder ?? "Search by display name or Handle"}
        disabled={disabled}
      />

      {loaded === null && loadError === null ? (
        <p className="member-picker-state muted" role="status">
          Loading Members…
        </p>
      ) : null}

      {loadError !== null ? (
        <div className="member-picker-state">
          <div className="alert alert--error" role="alert" id={`${id}-error`}>
            {loadError}
          </div>
          <button
            className="button button--ghost"
            type="button"
            onClick={directory.retry}
            disabled={disabled}
          >
            Try again
          </button>
        </div>
      ) : null}

      {showList && candidates.length > 0 ? (
        <ul className="member-picker-list" id={listboxId} role="listbox" aria-label={`${label} results`}>
          {candidates.map((member) => {
            const optionId = `${id}-option-${member.id}`;
            const isActive = activeOption?.id === member.id;
            return (
              <li
                key={member.id}
                id={optionId}
                role="option"
                aria-selected={isActive}
                className={`member-picker-option${isActive ? " member-picker-option--active" : ""}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(member)}
              >
                <UserAvatar
                  avatar={member.avatar}
                  presence={isBot(member.id) ? null : presence.statusOf(member.id)}
                />
                <span className="member-picker-option-copy">
                  <span className="member-picker-name">
                    {member.displayName} <AuthorBadge authorId={member.id} />
                  </span>
                  <span className="member-picker-handle">@{member.handle}</span>
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}

      {showList && candidates.length === 0 ? (
        <p className="member-picker-empty muted" role="status">
          {allCandidates.length === 0
            ? emptyText
            : "No active Members match your search."}
        </p>
      ) : null}
    </div>
  );
}
