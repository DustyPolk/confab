import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";

import type { AuthSessionResponse, CustomEmoji, MemberDirectoryEntry } from "../shared/api";
import { customEmojiImagePath, customEmojiText } from "../shared/custom-emoji";
import { EmojiPicture, useCustomEmojiSet } from "./custom-emoji";
import { findCustomEmoji } from "./custom-emoji-state";
import { UsersIcon } from "./Icons";
import { UserAvatar } from "./UserAvatar";
import {
  applyMentionSelection,
  filterChannelMentionWords,
  filterMentionCandidates,
  findEmojiQuery,
  findMentionQuery,
  replaceQuery,
  type MentionQuery,
} from "../shared/mentions";
import { useOpenedConversations } from "./opened-conversations-context";
import { useUserIdentity } from "./user-identity";
import { AuthorBadge } from "./AuthorBadge";

/** Where the composer's eligible Mention recipients come from. */
export type MentionCandidatesKind = "channel" | "dm" | "new_dm" | "none";

export interface UseMentionCandidatesParams {
  kind: MentionCandidatesKind;
  /** The open Channel's member list for `channel`, or null while it is not known. */
  channelMembers?: readonly MemberDirectoryEntry[] | null;
  /** Everyone else in a `dm` or `new_dm`; only they and self are eligible. */
  otherPeople?: readonly MemberDirectoryEntry[];
  session: AuthSessionResponse;
}

const NO_MEMBERS: readonly MemberDirectoryEntry[] = [];

function selfEntry(session: AuthSessionResponse): MemberDirectoryEntry {
  return {
    id: session.user.id,
    handle: session.user.handle,
    displayName: session.user.displayName,
    avatar: session.user.avatar,
  };
}

/**
 * The active Members who have access to the active Conversation, for Handle
 * autocomplete: the open Channel's member list for Channels, the active
 * participants for DMs, and the chosen people plus self for a new DM. Non-members,
 * Members deactivated when the list was loaded, and inactive neighbors are never candidates. A failed
 * directory request leaves autocomplete empty instead of interrupting the
 * composer; a 401 still signs the tab out.
 */
export function useMentionCandidates(params: UseMentionCandidatesParams): MemberDirectoryEntry[] {
  const {
    kind,
    channelMembers = null,
    otherPeople = NO_MEMBERS,
    session,
  } = params;
  const { resolveUser } = useUserIdentity();
  const { directory } = useOpenedConversations();
  const isDm = kind === "dm";
  useEffect(() => {
    if (isDm) {
      directory.resume();
      return () => directory.pause();
    }
    return undefined;
  }, [directory, isDm]);
  const { value: activeMembers } = useSyncExternalStore(
    directory.subscribe,
    directory.getSnapshot,
  );

  // Someone who joined after the directory was loaded is not in it yet.
  const otherIds = isDm ? otherPeople.map(({ id }) => id).join(",") : "";
  useEffect(() => {
    const loaded = directory.getSnapshot().value;
    if (
      otherIds !== "" &&
      loaded !== null &&
      otherIds.split(",").some((id) => !loaded.some((member) => member.id === id))
    ) {
      directory.refresh();
    }
  }, [directory, otherIds]);

  const self = session.user;
  return useMemo(() => {
    let eligible: readonly MemberDirectoryEntry[] = NO_MEMBERS;
    if (kind === "channel") {
      eligible = channelMembers ?? NO_MEMBERS;
    } else if (kind === "dm") {
      eligible = (activeMembers ?? NO_MEMBERS).filter(
        ({ id }) => id === self.id || otherIds.split(",").includes(id),
      );
    } else if (kind === "new_dm") {
      eligible = [...otherPeople, selfEntry(session)];
    }
    return eligible.map(resolveUser);
  }, [kind, channelMembers, activeMembers, otherIds, otherPeople, self.id, session, resolveUser]);
}

export interface UseMentionAutocompleteParams {
  /** DOM id of the suggestion listbox. */
  listboxId: string;
  /** Current plain-text composer value. */
  value: string;
  /** Eligible Members for this Conversation. */
  candidates: readonly MemberDirectoryEntry[];
  /** Whether a Message from this composer can mention a whole Channel. */
  channelMentions: boolean;
  disabled?: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Applies a plain-text replacement to the composer draft. */
  onChange: (value: string) => void;
}

/** One suggestion: a Member, a word that mentions the whole Channel, or a Custom emoji. */
export type MentionOption =
  | { readonly kind: "member"; readonly id: string; readonly handle: string; readonly member: MemberDirectoryEntry }
  | { readonly kind: "channel"; readonly id: string; readonly handle: string }
  | { readonly kind: "emoji"; readonly id: string; readonly handle: string; readonly emoji: CustomEmoji };

/** More would not help anyone who can type another letter. */
const EMOJI_SUGGESTIONS_MAX = 20;

/** What is being typed at the caret, with the sign that starts it. */
interface Trigger extends MentionQuery {
  readonly sign: "@" | ":";
}

function findTrigger(text: string, caret: number): Trigger | null {
  const person = findMentionQuery(text, caret);
  if (person !== null) {
    return { ...person, sign: "@" };
  }
  const emoji = findEmojiQuery(text, caret);
  return emoji === null ? null : { ...emoji, sign: ":" };
}

export interface MentionAutocompleteController {
  open: boolean;
  options: MentionOption[];
  activeIndex: number;
  activeOptionId: string | undefined;
  listboxId: string;
  handleChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  handleBlur: () => void;
  syncCaret: () => void;
  choose: (option: MentionOption) => void;
  setActiveIndex: (index: number) => void;
}

/**
 * Autocomplete of Handles, and of Custom emoji after `:` and two letters, for one
 * plain-text composer. It watches the `@`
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
    channelMentions,
    disabled = false,
    textareaRef,
    onChange,
  } = params;
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const customEmoji = useCustomEmojiSet();
  /** The option picked with the arrow keys or the pointer, or null for the default one. */
  const [pickedIndex, setPickedIndex] = useState<number | null>(null);
  const [pendingCaret, setPendingCaret] = useState<number | null>(null);
  /**
   * A token explicitly dismissed with Escape. Selection events can fire on
   * keyup without the caret actually moving, so caret sync keeps this token
   * closed until the user edits it or moves on.
   */
  const dismissedRef = useRef<MentionQuery | null>(null);

  const options = useMemo((): MentionOption[] => {
    if (trigger === null) {
      return [];
    }
    if (trigger.sign === ":") {
      return findCustomEmoji(customEmoji, trigger.query)
        .slice(0, EMOJI_SUGGESTIONS_MAX)
        .map((emoji): MentionOption => ({ kind: "emoji", id: emoji.id, handle: emoji.name, emoji }));
    }
    const words = channelMentions ? filterChannelMentionWords(trigger.query) : [];
    return [
      ...words.map((word): MentionOption => ({ kind: "channel", id: word, handle: word })),
      ...filterMentionCandidates(candidates, trigger.query).map(
        (member): MentionOption => ({ kind: "member", id: member.id, handle: member.handle, member }),
      ),
    ];
  }, [candidates, channelMentions, customEmoji, trigger]);
  // Alerting a whole Channel has to be meant: a person comes first unless the word is complete.
  const defaultIndex = useMemo(() => {
    const complete = options.findIndex(({ handle }) => handle === trigger?.query.toLowerCase());
    return Math.max(0, complete >= 0 ? complete : options.findIndex(({ kind }) => kind === "member"));
  }, [options, trigger]);
  const activeIndex = pickedIndex ?? defaultIndex;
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
    if (trigger.end > value.length || token !== `${trigger.sign}${trigger.query}`) {
      setTrigger(null);
      setPickedIndex(null);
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
    const next = findTrigger(textarea.value, caret);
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
      setTrigger(findTrigger(next, caret));
      setPickedIndex(null);
    },
    [onChange],
  );

  const close = useCallback(() => {
    dismissedRef.current = trigger;
    setTrigger(null);
    setPickedIndex(null);
  }, [trigger]);

  const handleBlur = useCallback(() => {
    dismissedRef.current = null;
    setTrigger(null);
    setPickedIndex(null);
  }, []);

  const choose = useCallback(
    (option: MentionOption) => {
      if (trigger === null) {
        return;
      }
      const insertion =
        option.kind === "emoji"
          ? replaceQuery(value, trigger, customEmojiText(option.handle))
          : applyMentionSelection(value, trigger, option);
      dismissedRef.current = null;
      setTrigger(null);
      setPickedIndex(null);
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
          setPickedIndex((activeOptionIndex + 1) % options.length);
          return true;
        }
        case "ArrowUp": {
          event.preventDefault();
          setPickedIndex((activeOptionIndex - 1 + options.length) % options.length);
          return true;
        }
        case "Enter": {
          if (event.shiftKey) {
            return false;
          }
          event.preventDefault();
          const option = options[activeOptionIndex];
          if (option !== undefined) {
            choose(option);
          }
          return true;
        }
        case "Tab": {
          event.preventDefault();
          const option = options[activeOptionIndex];
          if (option !== undefined) {
            choose(option);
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
    setActiveIndex: setPickedIndex,
  };
}

export interface MentionSuggestionsProps {
  listboxId: string;
  options: readonly MentionOption[];
  activeIndex: number;
  onActive: (index: number) => void;
  onChoose: (option: MentionOption) => void;
}

/**
 * Accessible suggestion listbox for the composer. Rendered only while open;
 * a Member's option shows Avatar, display name, and Handle, and options keep focus in the textarea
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
      aria-label={options[0]?.kind === "emoji" ? "Emoji suggestions" : "Mention suggestions"}
    >
      {options.map((option, index) => {
        const optionId = `${listboxId}-option-${option.id}`;
        const active = index === activeIndex;
        return (
          <li
            key={option.id}
            id={optionId}
            role="option"
            aria-selected={active}
            className={`mention-option${active ? " mention-option--active" : ""}`}
            onMouseDown={(event) => event.preventDefault()}
            // Not on enter, which also happens when the list opens under a mouse that rests there.
            onMouseMove={() => onActive(index)}
            onClick={() => onChoose(option)}
          >
            {option.kind === "member" ? (
              <>
                <UserAvatar avatar={option.member.avatar} className="mention-option-avatar" />
                <span className="mention-option-copy">
                  <span className="mention-option-name">
                    {option.member.displayName} <AuthorBadge authorId={option.id} />
                  </span>
                  <span className="mention-option-handle">@{option.handle}</span>
                </span>
              </>
            ) : option.kind === "emoji" ? (
              <>
                <EmojiPicture src={customEmojiImagePath(option.id)} text="?" />
                <span className="mention-option-copy">
                  <span className="mention-option-name">{customEmojiText(option.handle)}</span>
                </span>
              </>
            ) : (
              <>
                <span className="mention-option-avatar mention-option-icon" aria-hidden="true">
                  <UsersIcon size={16} />
                </span>
                <span className="mention-option-copy">
                  <span className="mention-option-name">@{option.handle}</span>
                  <span className="mention-option-handle">
                    {option.handle === "here" ? "Alert everyone who is online" : "Alert everyone in this channel"}
                  </span>
                </span>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
