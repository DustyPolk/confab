import { useEffect, useMemo, useRef, useState } from "react";

import type { MemberDirectoryEntry } from "../shared/api";
import { ApiRequestError, fetchMembers } from "./api";
import { usePresence } from "./presence";
import { useRealtime } from "./realtime";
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
  onUnauthorized?: () => void;
}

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
  selected,
  onSelect,
  disabled = false,
  members,
  onUnauthorized,
}: MemberPickerProps): React.JSX.Element {
  const { reconnectCount } = useRealtime();
  const { resolveUser } = useUserIdentity();
  const presence = usePresence();
  const seenReconnectCount = useRef(reconnectCount);
  const [loaded, setLoaded] = useState<MemberDirectoryEntry[] | null>(members === undefined ? null : [...members]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const onUnauthorizedRef = useRef(onUnauthorized);

  useEffect(() => {
    onUnauthorizedRef.current = onUnauthorized;
  }, [onUnauthorized]);

  useEffect(() => {
    if (members !== undefined) {
      setLoaded([...members]);
      setLoadError(null);
      return;
    }
    const controller = new AbortController();
    setLoaded(null);
    setLoadError(null);

    async function load(): Promise<void> {
      try {
        const result = await fetchMembers(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setLoaded(result.members);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onUnauthorizedRef.current?.();
            setLoadError("Your session has expired. Sign in again.");
            return;
          }
          setLoadError(error.message);
          return;
        }
        setLoadError("Could not load Members. Please try again.");
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [members, loadAttempt]);

  useEffect(() => {
    if (members !== undefined || reconnectCount === seenReconnectCount.current) {
      return;
    }
    seenReconnectCount.current = reconnectCount;
    const controller = new AbortController();
    void fetchMembers(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setLoaded(result.members);
          setLoadError(null);
        }
      })
      .catch(() => {
        // Silent reconnect refresh; Retry button handles hard failures.
      });
    return () => {
      controller.abort();
    };
  }, [members, reconnectCount]);

  const resolvedSelected = selected !== null ? resolveUser(selected) : null;
  const excluded = useMemo(() => new Set(excludeIds ?? []), [excludeIds]);
  const allCandidates = useMemo(
    () => (loaded ?? []).filter((member) => !excluded.has(member.id)).map(resolveUser),
    [loaded, excluded, resolveUser],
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
            presence={presence.statusOf(resolvedSelected.id)}
          />
          <span className="member-picker-selected-copy">
            <span className="member-picker-name">{resolvedSelected.displayName}</span>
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
          {members === undefined ? (
            <button
              className="button button--ghost"
              type="button"
              onClick={() => setLoadAttempt((attempt) => attempt + 1)}
              disabled={disabled}
            >
              Try again
            </button>
          ) : null}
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
                  presence={presence.statusOf(member.id)}
                />
                <span className="member-picker-option-copy">
                  <span className="member-picker-name">{member.displayName}</span>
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
            ? "No active Members are available."
            : "No active Members match your search."}
        </p>
      ) : null}
    </div>
  );
}
