import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";

import type { AuthSessionResponse, MemberDirectoryEntry } from "../shared/api";
import { UserAvatar } from "./UserAvatar";
import {
  applyMentionSelection,
  filterMentionCandidates,
  findMentionQuery,
  type MentionQuery,
} from "../shared/mentions";
import { ApiRequestError, fetchChannelMembers, fetchMembers } from "./api";
import { useRealtime } from "./realtime";
import { useUserIdentity } from "./user-identity";

/** Where the composer's eligible Mention recipients come from. */
export type MentionCandidatesKind = "channel" | "dm" | "new_dm" | "none";

export interface UseMentionCandidatesParams {
  kind: MentionCandidatesKind;
  /** Channel Conversation ID for `channel`. */
  channelId?: string | null;
  /** DM counterpart for `dm`; only participants are eligible. */
  counterpart?: MemberDirectoryEntry | null;
  /** Recipient for a not-yet-created DM (`new_dm`); only recipient and self are eligible. */
  recipient?: MemberDirectoryEntry | null;
  session: AuthSessionResponse;
  onUnauthorized: () => void;
}

function selfEntry(session: AuthSessionResponse): MemberDirectoryEntry {
  return {
    id: session.user.id,
    handle: session.user.handle,
    displayName: session.user.displayName,
    avatar: session.user.avatar,
  };
}

/**
 * Loads the active Members who have access to the active Conversation for
 * Handle autocomplete: Channel members for Channels, the two active
 * participants for DMs, and recipient plus self for a new DM. Non-members,
 * deactivated Members, and inactive neighbors are never candidates. A failed
 * directory request leaves autocomplete empty instead of interrupting the
 * composer; a 401 still signs the tab out. Reserved channel-wide words are
 * filtered out by `filterMentionCandidates`.
 */
export function useMentionCandidates(params: UseMentionCandidatesParams): MemberDirectoryEntry[] {
  const {
    kind,
    channelId = null,
    counterpart = null,
    recipient = null,
    session,
    onUnauthorized,
  } = params;
  const { reconnectCount } = useRealtime();
  const { resolveUser } = useUserIdentity();
  const [candidates, setCandidates] = useState<MemberDirectoryEntry[]>([]);
  const onUnauthorizedRef = useRef(onUnauthorized);
  const prevKeyRef = useRef<string | null>(null);

  useEffect(() => {
    onUnauthorizedRef.current = onUnauthorized;
  }, [onUnauthorized]);

  const key =
    kind === "channel"
      ? `channel:${channelId ?? ""}`
      : kind === "dm"
        ? `dm:${session.user.id}:${counterpart?.id ?? ""}`
        : kind === "new_dm"
          ? `new_dm:${session.user.id}:${recipient?.id ?? ""}`
          : "none";

  useEffect(() => {
    if (kind === "none") {
      setCandidates([]);
      return;
    }
    if (kind === "new_dm") {
      const self = selfEntry(session);
      const entries: MemberDirectoryEntry[] = [];
      if (recipient !== null) {
        entries.push(recipient);
      }
      if (self.id !== recipient?.id) {
        entries.push(self);
      }
      setCandidates(entries);
      return;
    }

    const controller = new AbortController();
    let active = true;
    const keyChanged = prevKeyRef.current !== key;
    prevKeyRef.current = key;
    // Never show the previous Conversation's Members while the new directory loads,
    // but keep current candidates visible during silent reconnect refreshes.
    if (keyChanged) {
      setCandidates([]);
    }
    async function load(): Promise<void> {
      try {
        if (kind === "channel" && channelId !== null) {
          const result = await fetchChannelMembers(channelId, controller.signal);
          if (!active) {
            return;
          }
          setCandidates(result.members);
          return;
        }
        if (kind === "dm" && counterpart !== null) {
          const result = await fetchMembers(controller.signal);
          if (!active) {
            return;
          }
          const allowed = new Set([session.user.id, counterpart.id]);
          setCandidates(result.members.filter((member) => allowed.has(member.id)));
          return;
        }
        setCandidates([]);
      } catch (error) {
        if (!active) {
          return;
        }
        if (error instanceof ApiRequestError && error.status === 401) {
          onUnauthorizedRef.current();
          return;
        }
        if (keyChanged) {
          setCandidates([]);
        }
      }
    }
    void load();
    return () => {
      active = false;
      controller.abort();
    };
    // `key` encodes kind and the Conversation/participant identifiers the load depends on;
    // `reconnectCount` reconciles candidates missed while offline.
  }, [key, reconnectCount]);

  return useMemo(() => candidates.map(resolveUser), [candidates, resolveUser]);
}

export interface UseMentionAutocompleteParams {
  /** DOM id of the suggestion listbox. */
  listboxId: string;
  /** Current plain-text composer value. */
  value: string;
  /** Eligible Members for this Conversation. */
  candidates: readonly MemberDirectoryEntry[];
  disabled?: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Applies a plain-text replacement to the composer draft. */
  onChange: (value: string) => void;
}

export interface MentionAutocompleteController {
  open: boolean;
  options: MemberDirectoryEntry[];
  activeIndex: number;
  activeOptionId: string | undefined;
  listboxId: string;
  handleChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  handleBlur: () => void;
  syncCaret: () => void;
  choose: (member: MemberDirectoryEntry) => void;
  setActiveIndex: (index: number) => void;
}

/**
 * Handle autocomplete state for one plain-text composer. It watches the `@`
 * token at the caret (using the same boundary rules as the Markdown mention
 * parser), filters active Conversation Members by Handle or display name,
 * exposes an accessible listbox, and replaces the typed token with
 * `@handle ` without touching surrounding text. Keyboard handling returns
 * `true` only when the menu consumed the key, so Enter still sends when no
 * suggestions are open and the caller keeps its existing send behavior.
 */
export function useMentionAutocomplete(
  params: UseMentionAutocompleteParams,
): MentionAutocompleteController {
  const {
    listboxId,
    value,
    candidates,
    disabled = false,
    textareaRef,
    onChange,
  } = params;
  const [trigger, setTrigger] = useState<MentionQuery | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [pendingCaret, setPendingCaret] = useState<number | null>(null);
  /**
   * A token explicitly dismissed with Escape. Selection events can fire on
   * keyup without the caret actually moving, so caret sync keeps this token
   * closed until the user edits it or moves on.
   */
  const dismissedRef = useRef<MentionQuery | null>(null);

  const options = useMemo(
    () => (trigger === null ? [] : filterMentionCandidates(candidates, trigger.query)),
    [candidates, trigger],
  );
  const open = !disabled && trigger !== null && options.length > 0;
  const activeOptionIndex = open ? Math.min(activeIndex, options.length - 1) : -1;
  const activeOptionId =
    open && activeOptionIndex >= 0
      ? `${listboxId}-option-${options[activeOptionIndex]?.id ?? ""}`
      : undefined;

  // A draft reset or external edit invalidates a pending token.
  useEffect(() => {
    if (trigger === null) {
      return;
    }
    const token = value.slice(trigger.start, trigger.end);
    if (trigger.end > value.length || token !== `@${trigger.query}`) {
      setTrigger(null);
      setActiveIndex(0);
    }
  }, [value, trigger]);

  // Restore the caret after React applies an inserted mention.
  useEffect(() => {
    if (pendingCaret === null) {
      return;
    }
    const textarea = textareaRef.current;
    if (textarea === null) {
      return;
    }
    textarea.focus();
    textarea.setSelectionRange(pendingCaret, pendingCaret);
    setPendingCaret(null);
  }, [pendingCaret, textareaRef, value]);

  // Keep the active suggestion visible in a long list.
  useEffect(() => {
    if (activeOptionId === undefined || typeof document === "undefined") {
      return;
    }
    document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId]);

  const syncCaret = useCallback(() => {
    const textarea = textareaRef.current;
    if (textarea === null || disabled) {
      dismissedRef.current = null;
      setTrigger(null);
      return;
    }
    const caret = textarea.selectionStart ?? textarea.value.length;
    const next = findMentionQuery(textarea.value, caret);
    if (next !== null && dismissedRef.current !== null) {
      const dismissed = dismissedRef.current;
      if (
        next.start === dismissed.start &&
        next.end === dismissed.end &&
        next.query === dismissed.query
      ) {
        return;
      }
    }
    dismissedRef.current = null;
    setTrigger(next);
  }, [disabled, textareaRef]);

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const next = event.target.value;
      const caret = event.target.selectionStart ?? next.length;
      dismissedRef.current = null;
      onChange(next);
      setTrigger(findMentionQuery(next, caret));
      setActiveIndex(0);
    },
    [onChange],
  );

  const close = useCallback(() => {
    dismissedRef.current = trigger;
    setTrigger(null);
    setActiveIndex(0);
  }, [trigger]);

  const handleBlur = useCallback(() => {
    dismissedRef.current = null;
    setTrigger(null);
    setActiveIndex(0);
  }, []);

  const choose = useCallback(
    (member: MemberDirectoryEntry) => {
      if (trigger === null) {
        return;
      }
      const insertion = applyMentionSelection(value, trigger, member);
      dismissedRef.current = null;
      setTrigger(null);
      setActiveIndex(0);
      setPendingCaret(insertion.caret);
      onChange(insertion.value);
    },
    [onChange, trigger, value],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!open || event.nativeEvent.isComposing) {
        return false;
      }
      switch (event.key) {
        case "ArrowDown": {
          event.preventDefault();
          setActiveIndex(
            (current) => (Math.min(current, options.length - 1) + 1) % options.length,
          );
          return true;
        }
        case "ArrowUp": {
          event.preventDefault();
          setActiveIndex(
            (current) =>
              (Math.min(current, options.length - 1) - 1 + options.length) % options.length,
          );
          return true;
        }
        case "Enter": {
          if (event.shiftKey) {
            return false;
          }
          event.preventDefault();
          const member = options[activeOptionIndex];
          if (member !== undefined) {
            choose(member);
          }
          return true;
        }
        case "Tab": {
          event.preventDefault();
          const member = options[activeOptionIndex];
          if (member !== undefined) {
            choose(member);
          }
          return true;
        }
        case "Escape": {
          event.preventDefault();
          close();
          return true;
        }
        default:
          return false;
      }
    },
    [activeOptionIndex, choose, close, open, options],
  );

  return {
    open,
    options,
    activeIndex: activeOptionIndex,
    activeOptionId,
    listboxId,
    handleChange,
    handleKeyDown,
    handleBlur,
    syncCaret,
    choose,
    setActiveIndex,
  };
}

export interface MentionSuggestionsProps {
  listboxId: string;
  options: readonly MemberDirectoryEntry[];
  activeIndex: number;
  onActive: (index: number) => void;
  onChoose: (member: MemberDirectoryEntry) => void;
}

/**
 * Accessible suggestion listbox for the composer. Rendered only while open;
 * options show Avatar, display name, and Handle, and keep focus in the textarea
 * by preventing mousedown focus changes.
 */
export function MentionSuggestions({
  listboxId,
  options,
  activeIndex,
  onActive,
  onChoose,
}: MentionSuggestionsProps): React.JSX.Element {
  return (
    <ul
      className="mention-suggestions"
      id={listboxId}
      role="listbox"
      aria-label="Mention suggestions"
    >
      {options.map((member, index) => {
        const optionId = `${listboxId}-option-${member.id}`;
        const active = index === activeIndex;
        return (
          <li
            key={member.id}
            id={optionId}
            role="option"
            aria-selected={active}
            className={`mention-option${active ? " mention-option--active" : ""}`}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => onActive(index)}
            onClick={() => onChoose(member)}
          >
            <UserAvatar avatar={member.avatar} className="mention-option-avatar" />
            <span className="mention-option-copy">
              <span className="mention-option-name">{member.displayName}</span>
              <span className="mention-option-handle">@{member.handle}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
