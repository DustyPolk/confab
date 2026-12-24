import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import type {
  AuthSessionResponse,
  ChannelMention,
  MemberDirectoryEntry,
  MessageAuthor,
} from "../shared/api";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../shared/attachments";
import { extractMentions, requestedChannelMention } from "../shared/mentions";
import type { NewPoll } from "../shared/polls";
import type { ScheduleMessageValues } from "../shared/scheduled-messages";
import { validateMessageComposition } from "../shared/validation";
import { ApiRequestError, actionErrorMessage, scheduleMessage } from "./api";
import { useConnection } from "./connection";
import { AttachmentDraftList, AttachmentPickerButton } from "./AttachmentComposer";
import {
  applyMarkdownFormat,
  continueList,
  insertMentionTrigger,
  type MarkdownFormatAction,
} from "./composer-formatting";
import {
  extractClipboardImageFiles,
  extractDroppedFiles,
  hasDraggedFiles,
} from "./composer-media";
import {
  createConversationSyncEngine,
  type ConversationSyncCallbacks,
  type ConversationSyncEngine,
  type ConversationSyncSnapshot,
  type ConversationSyncTarget,
  type SendMessageCommand,
  type StreamNewerSnapshot,
  type StreamOlderSnapshot,
} from "./conversation-sync";
import { isSamePlace, type DraftPlace } from "./drafts";
import { useDrafts } from "./drafts-context";
import {
  AtSignIcon,
  BoldIcon,
  BulletListIcon,
  CodeBlockIcon,
  CodeIcon,
  ItalicIcon,
  LinkIcon,
  NumberListIcon,
  PaperclipIcon,
  QuoteIcon,
  PollIcon,
  SendIcon,
  StrikethroughIcon,
  TitleIcon,
} from "./Icons";
import { useLaterList } from "./later-list";
import { PollDialog } from "./PollDialog";
import { ReminderDialog } from "./ReminderDialog";
import { reminderText } from "./reminder-times";
import { SCHEDULED_PATH } from "./router";
import { ScheduleButton } from "./scheduled-messages";
import { createClientMessageId } from "../shared/messages";
import { asksBeforeAlerting, type ChannelAudience } from "./channel-alert";
import { ChannelMentionDialog } from "./ChannelMentionDialog";
import { MentionSuggestions, useMentionAutocomplete } from "./MentionAutocomplete";
import type { OpenedConversation } from "./opened-conversations";
import { useOpenedConversations } from "./opened-conversations-context";
import { useWebTransport } from "./realtime";
import { formatShortcut } from "./shortcuts";
import {
  useAttachmentDrafts,
  type AttachmentDraftController,
} from "./use-attachment-drafts";
import { useVoiceRecorder, type VoiceRecorder } from "./use-voice-recorder";
import { VoiceMessageButton, VoiceRecorderBar } from "./VoiceRecorderBar";
import { isTouchPrimary } from "./touch";

function authorOf({ user }: AuthSessionResponse): MessageAuthor {
  return {
    id: user.id,
    handle: user.handle,
    displayName: user.displayName,
    avatar: user.avatar,
  };
}

/** Duration (ms) to highlight an anchored root Message or Thread Reply after jumping to it. */
export const HIGHLIGHT_DURATION_MS = 2800;

export interface UseConversationSyncOptions {
  target: ConversationSyncTarget;
  session: AuthSessionResponse;
  selectedThreadRootId: string | null;
  targetMessageSequence?: number | null;
  callbacks: ConversationSyncCallbacks;
}

export interface ConversationSyncBinding {
  readonly engine: ConversationSyncEngine;
  readonly snapshot: ConversationSyncSnapshot;
  /** The kept Conversation; null for a DM that does not exist yet. */
  readonly conversation: OpenedConversation | null;
}

/**
 * Thin React bridge to a presentation-free `ConversationSyncEngine`: the one kept
 * for an opened Conversation, or a new one for a DM that does not exist yet.
 */
export function useConversationSync({
  target,
  session,
  selectedThreadRootId,
  targetMessageSequence = null,
  callbacks,
}: UseConversationSyncOptions): ConversationSyncBinding {
  const transport = useWebTransport();
  const targetKind = target.kind;
  const recipients = target.kind === "new_dm" ? target.recipients : null;
  const targetId = target.kind === "conversation" ? target.conversationId : "";

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const recipientsRef = useRef(recipients);
  recipientsRef.current = recipients;
  const anchorRef = useRef(targetMessageSequence);
  anchorRef.current = targetMessageSequence;
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const opened = useOpenedConversations();
  const conversation = targetKind === "conversation" ? opened.get(targetId) : null;
  const newDmEngine = useMemo(
    () =>
      targetKind === "new_dm" && recipientsRef.current !== null
        ? createConversationSyncEngine({
            target: { kind: "new_dm", recipients: recipientsRef.current },
            currentUser: authorOf(sessionRef.current),
            transport,
            callbacks: callbacksRef.current,
            deferConnect: true,
          })
        : null,
    [transport, targetKind, targetId],
  );
  const engine = (conversation?.timeline(authorOf(session), targetMessageSequence) ??
    newDmEngine) as ConversationSyncEngine;

  const lastEngineRef = useRef<ConversationSyncEngine | null>(null);
  const lastTargetSequenceRef = useRef<number | null>(targetMessageSequence);

  useEffect(() => {
    engine.setCallbacks(callbacks);
  }, [engine, callbacks]);

  useEffect(() => {
    engine.setCurrentUser(authorOf(session));
  }, [engine, session]);

  useEffect(() => {
    if (recipients !== null) {
      engine.setRecipients(recipients);
    }
  }, [engine, recipients]);

  useEffect(() => {
    if (selectedThreadRootId !== null) {
      engine.openThread(selectedThreadRootId);
    } else {
      engine.closeThread();
    }
  }, [engine, selectedThreadRootId]);

  useEffect(() => {
    if (conversation === null) {
      engine.connect();
      return () => engine.dispose();
    }
    conversation.showTimeline(anchorRef.current);
    return () => conversation.leaveTimeline();
  }, [conversation, engine]);

  useEffect(() => {
    if (lastEngineRef.current !== engine) {
      lastEngineRef.current = engine;
      lastTargetSequenceRef.current = targetMessageSequence;
      return;
    }
    const prevSequence = lastTargetSequenceRef.current;
    lastTargetSequenceRef.current = targetMessageSequence;
    if (targetMessageSequence !== null && targetMessageSequence !== prevSequence) {
      void engine.jumpToSequence(targetMessageSequence);
    } else if (
      targetMessageSequence === null &&
      prevSequence !== null &&
      engine.getSnapshot().timeline.hasNewer
    ) {
      void engine.jumpToLatest();
    }
  }, [engine, targetMessageSequence]);

  const snapshot = useSyncExternalStore(
    engine.subscribe,
    engine.getSnapshot,
    engine.getSnapshot,
  );

  return { engine, snapshot, conversation };
}

export interface UseMessageComposerOptions {
  resetKey: string;
  /** Where unsent text is kept; null for a composer that keeps none. */
  draftPlace: DraftPlace | null;
  sending: boolean;
  disabled: boolean;
  mentionCandidates: readonly MemberDirectoryEntry[];
  mentionListboxId: string;
  /** The Channel that `@channel` and `@here` alert; null where they do nothing. */
  channelAudience?: ChannelAudience | null;
  onUnauthorized: () => void;
  onSend: (input: SendMessageCommand) => Promise<void>;
}

const SCHEDULE_FAILED = "Could not schedule the message. Please try again.";
const SCHEDULED_BEFORE =
  "This message was scheduled by an earlier try, and has been sent or changed since. Scheduling it again makes a second one.";
/**
 * The last one of each composer that got no yes. The server may have it all the same, so trying it again, also
 * for another time or after coming back to the Conversation, must name the same one. Once the composer was
 * empty, the same text is a new Message.
 */
const unscheduled = new Map<string, ScheduleMessageValues>();
const composerKey = ({ conversationId, threadRootId }: DraftPlace): string => threadRootId ?? conversationId;

export interface MessageStreamComposerController {
  draft: string;
  /** Whether the text is kept when the composer goes away. */
  keepsDraft: boolean;
  bodyError: string | null;
  sending: boolean;
  composerDisabled: boolean;
  sendDisabled: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  attachmentDrafts: AttachmentDraftController;
  voiceRecorder: VoiceRecorder;
  mention: ReturnType<typeof useMentionAutocomplete>;
  submit: () => void;
  /** Sends the text at that time instead. Null where nothing can be scheduled. */
  schedule: ((at: Date) => void) | null;
  /** Whether the dialog that asks for a time to schedule at is open. */
  pickingTime: boolean;
  setPickingTime: (picking: boolean) => void;
  /** Null where there can be no Poll: in a Thread, and before the first direct message. */
  poll: {
    open: boolean;
    setOpen: (open: boolean) => void;
    audience: ChannelAudience | null;
    send: (question: string, poll: NewPoll) => void;
  } | null;
  /** The Channel-wide Mention that waits for a yes before the Message is sent. */
  channelAlert: { mention: ChannelMention; audience: ChannelAudience; scheduled: boolean } | null;
  confirmChannelAlert: () => void;
  cancelChannelAlert: () => void;
  applyFormat: (action: MarkdownFormatAction) => void;
  insertMention: () => void;
  handleChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  handlePaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
}

/**
 * Presentation-focused Message/Reply composer hook owning textarea draft,
 * Markdown formatting shortcuts, Attachment draft uploads, and `@handle`
 * autocomplete without mixing in network synchronization logic.
 */
export function useMessageComposer({
  resetKey,
  draftPlace,
  sending,
  disabled,
  mentionCandidates,
  mentionListboxId,
  channelAudience = null,
  onUnauthorized,
  onSend,
}: UseMessageComposerOptions): MessageStreamComposerController {
  const drafts = useDrafts();
  const draftPlaceRef = useRef(draftPlace);
  draftPlaceRef.current = draftPlace;
  const savedDraft = (): string => (draftPlace === null ? "" : drafts.get(draftPlace));
  const [draft, showDraft] = useState(savedDraft);
  const setDraft = useCallback(
    (next: string): void => {
      showDraft(next);
      if (draftPlaceRef.current !== null) {
        drafts.set(draftPlaceRef.current, next);
        if (next.trim() === "") {
          unscheduled.delete(composerKey(draftPlaceRef.current));
        }
      }
    },
    [drafts],
  );
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ mention: ChannelMention; at: Date | null } | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [pickingTime, setPickingTime] = useState(false);
  const [pollOpen, setPollOpen] = useState(false);
  const later = useLaterList();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** Whether a send from this composer still has to give the focus back. */
  const returnFocusRef = useRef(false);

  const attachmentDrafts = useAttachmentDrafts({
    resetKey,
    onUnauthorized,
  });
  const voiceRecorder = useVoiceRecorder(resetKey, attachmentDrafts.addVoiceMessage);
  const { keepPlaceForVoice } = attachmentDrafts;
  const isRecording = voiceRecorder.state.status !== "idle";
  useEffect(() => keepPlaceForVoice(isRecording), [keepPlaceForVoice, isRecording]);

  useEffect(() => {
    showDraft(savedDraft());
    setBodyError(null);
    setAsked(null);
    setPickingTime(false);
    setPollOpen(false);
    returnFocusRef.current = false;
    // Leaving the composer is a pause in typing too.
    return () => drafts.save();
  }, [drafts, resetKey]);
  // The question is about the text it was asked for. Other text needs its own.
  useEffect(() => setAsked(null), [draft]);
  // The Draft was sent, or changed, in another tab.
  useEffect(
    () =>
      drafts.subscribe((taken) => {
        const place = draftPlaceRef.current;
        if (
          taken !== null &&
          taken.conversationId === place?.conversationId &&
          taken.threadRootId === place.threadRootId
        ) {
          showDraft(taken.body);
          if (taken.body === "") {
            unscheduled.delete(composerKey(place));
          }
        }
      }),
    [drafts],
  );

  // The browser takes focus from the text box while it is disabled for sending, and never
  // gives it back. Somebody who focused something else in the meantime stays there, and a
  // phone's keyboard is left as it was.
  useEffect(() => {
    if (sending || scheduling || !returnFocusRef.current) {
      return;
    }
    returnFocusRef.current = false;
    if (!isTouchPrimary() && (document.activeElement === null || document.activeElement === document.body)) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [sending, scheduling]);

  const composerDisabled = sending || scheduling || disabled;
  // Without the server, a Message can be written but not sent.
  const { serverReached } = useConnection();
  const sendDisabled = composerDisabled || !serverReached || attachmentDrafts.uploading || attachmentDrafts.hasFailed ||
    isRecording;

  const handleSchedule = useCallback(
    async (place: DraftPlace, text: string, body: string, at: Date): Promise<void> => {
      const { conversationId, threadRootId: rootMessageId } = place;
      const sendAt = at.toISOString();
      const key = composerKey(place);
      const tried = unscheduled.get(key);
      const input: ScheduleMessageValues =
        tried?.body === body
          ? { ...tried, sendAt }
          : { conversationId, rootMessageId, body, sendAt, clientMessageId: createClientMessageId() };
      unscheduled.set(key, input);
      const forget = (): void => {
        // They may have come back and scheduled something else in the meantime.
        if (unscheduled.get(key) === input) {
          unscheduled.delete(key);
        }
      };
      returnFocusRef.current = true;
      setScheduling(true);
      try {
        await scheduleMessage(input);
        forget();
        // Kept until here: a Message that can't be scheduled must not be lost.
        drafts.clearSent(place, text);
        later?.announce({
          text: `Scheduled for ${reminderText(sendAt)}.`,
          failed: false,
          path: SCHEDULED_PATH,
        });
      } catch (caught) {
        if (caught instanceof ApiRequestError && caught.status === 401) {
          onUnauthorized();
          return;
        }
        const wasScheduled = caught instanceof ApiRequestError && caught.code === "client_message_id_conflict";
        if (wasScheduled) {
          forget();
        }
        const problem = wasScheduled ? SCHEDULED_BEFORE : actionErrorMessage(caught, SCHEDULE_FAILED);
        if (textareaRef.current !== null && isSamePlace(draftPlaceRef.current, place)) {
          setBodyError(problem);
        } else {
          // They went elsewhere, and must not believe that it will be sent.
          later?.announce({ text: `Your message was not scheduled. ${problem}`, failed: true });
        }
      } finally {
        setScheduling(false);
      }
    },
    [drafts, later, onUnauthorized],
  );

  /** Sends now, or at `at`. */
  const handleSend = useCallback(async (at: Date | null, confirmed = false): Promise<void> => {
    setAsked(null);
    if (sendDisabled) {
      if (at !== null) {
        setBodyError(SCHEDULE_FAILED);
      }
      return;
    }
    const uploadedAttachments = attachmentDrafts.attachments.flatMap((item) =>
      item.state === "uploaded" && item.attachment !== null ? [item.attachment] : [],
    );
    const validation = validateMessageComposition(draft, uploadedAttachments.length);
    if (!validation.ok) {
      setBodyError(validation.message);
      textareaRef.current?.focus();
      return;
    }
    setBodyError(null);
    if (!confirmed && channelAudience !== null && asksBeforeAlerting(channelAudience)) {
      const channelMention = requestedChannelMention(extractMentions(validation.value));
      if (channelMention !== null) {
        setAsked({ mention: channelMention, at });
        return;
      }
    }
    if (at !== null) {
      if (draftPlaceRef.current !== null) {
        await handleSchedule(draftPlaceRef.current, draft, validation.value, at);
      }
      return;
    }
    setDraft("");
    attachmentDrafts.clear();
    returnFocusRef.current = true;
    await onSend({ body: validation.value, attachments: uploadedAttachments });
  }, [sendDisabled, attachmentDrafts, draft, setDraft, onSend, channelAudience, handleSchedule]);

  const mention = useMentionAutocomplete({
    listboxId: mentionListboxId,
    value: draft,
    candidates: mentionCandidates,
    channelMentions: channelAudience !== null,
    disabled: composerDisabled,
    textareaRef,
    onChange: (next) => {
      setDraft(next);
      if (bodyError !== null) {
        setBodyError(null);
      }
    },
  });

  const applyComposerEdit = useCallback(
    (edit: { value: string; selectionStart: number; selectionEnd: number }): void => {
      // The text has to be in the box before the caret is placed. Placing it a frame later would
      // move the caret under somebody who is already typing.
      flushSync(() => {
        setDraft(edit.value);
        if (bodyError !== null) {
          setBodyError(null);
        }
      });
      const textarea = textareaRef.current;
      if (textarea === null) {
        return;
      }
      textarea.focus();
      textarea.setSelectionRange(edit.selectionStart, edit.selectionEnd);
      mention.syncCaret();
    },
    [bodyError, mention, setDraft],
  );

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>): void => {
      const textarea = event.target;
      // After the browser put the new line in, because a phone's keyboard may still correct
      // the word before it when the key goes down.
      if ((event.nativeEvent as InputEvent).inputType === "insertLineBreak") {
        const edit = continueList(textarea.value, textarea.selectionStart);
        if (edit !== null) {
          textarea.value = edit.value;
          textarea.setSelectionRange(edit.selectionStart, edit.selectionEnd);
        }
      }
      mention.handleChange(event);
    },
    [mention],
  );

  const applyFormat = useCallback(
    (action: MarkdownFormatAction): void => {
      if (composerDisabled) {
        return;
      }
      const textarea = textareaRef.current;
      const start = textarea?.selectionStart ?? draft.length;
      const end = textarea?.selectionEnd ?? draft.length;
      applyComposerEdit(applyMarkdownFormat(draft, start, end, action));
    },
    [applyComposerEdit, composerDisabled, draft],
  );

  const insertMention = useCallback((): void => {
    if (composerDisabled) {
      return;
    }
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? draft.length;
    const end = textarea?.selectionEnd ?? draft.length;
    applyComposerEdit(insertMentionTrigger(draft, start, end));
  }, [applyComposerEdit, composerDisabled, draft]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): void => {
      if (mention.handleKeyDown(event)) {
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey && !event.nativeEvent.isComposing) {
        const key = event.key.toLowerCase();
        if (key === "b" && !event.shiftKey) {
          event.preventDefault();
          applyFormat("bold");
          return;
        }
        if (key === "i" && !event.shiftKey) {
          event.preventDefault();
          applyFormat("italic");
          return;
        }
        if (key === "x" && event.shiftKey) {
          event.preventDefault();
          applyFormat("strike");
          return;
        }
        if (key === "e" && !event.shiftKey) {
          event.preventDefault();
          applyFormat("inline-code");
          return;
        }
        if ((key === "9" || key === "(") && event.shiftKey) {
          event.preventDefault();
          applyFormat("blockquote");
          return;
        }
      }
      if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
        return;
      }
      // An on-screen keyboard has no Shift+Enter, so there Enter starts a new line and Send sends.
      if (isTouchPrimary() && !mod) {
        return;
      }
      event.preventDefault();
      void handleSend(null);
    },
    [mention, applyFormat, handleSend],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>): void => {
      if (composerDisabled) {
        return;
      }
      const pastedImages = extractClipboardImageFiles(event.clipboardData);
      if (pastedImages.length === 0) {
        return;
      }
      event.preventDefault();
      attachmentDrafts.addFiles(pastedImages);
    },
    [attachmentDrafts, composerDisabled],
  );

  const submit = useCallback((): void => {
    void handleSend(null);
  }, [handleSend]);
  const schedule = useCallback((at: Date): void => {
    void handleSend(at);
  }, [handleSend]);

  const sendPoll = useCallback((question: string, poll: NewPoll): void => {
    // Other text stays: the Member replaced it in the dialog, or wrote it in another tab since.
    if (question.includes(draft.trim())) {
      setDraft("");
    }
    returnFocusRef.current = true;
    void onSend({ body: question, poll });
  }, [draft, setDraft, onSend]);

  const confirmChannelAlert = useCallback((): void => {
    void handleSend(asked?.at ?? null, true);
  }, [handleSend, asked]);
  const cancelChannelAlert = useCallback((): void => setAsked(null), []);

  return {
    draft,
    keepsDraft: draftPlace !== null,
    bodyError,
    sending,
    composerDisabled,
    sendDisabled,
    textareaRef,
    attachmentDrafts,
    voiceRecorder,
    mention,
    submit,
    schedule: draftPlace === null ? null : schedule,
    pickingTime,
    setPickingTime,
    poll:
      draftPlace === null || draftPlace.threadRootId !== null
        ? null
        : { open: pollOpen, setOpen: setPollOpen, audience: channelAudience, send: sendPoll },
    channelAlert:
      asked === null || channelAudience === null
        ? null
        : { mention: asked.mention, audience: channelAudience, scheduled: asked.at !== null },
    confirmChannelAlert,
    cancelChannelAlert,
    applyFormat,
    insertMention,
    handleChange,
    handleKeyDown,
    handlePaste,
  };
}

export interface MessageStreamOlderPaginationProps {
  older: StreamOlderSnapshot;
  onLoad: () => void;
  noun: "messages" | "replies";
}

/** Shared older-history pagination control for Conversation timelines and Thread panels. */
export function MessageStreamOlderPagination({
  older,
  onLoad,
  noun,
}: MessageStreamOlderPaginationProps): React.JSX.Element | null {
  const { serverReached } = useConnection();
  if (!older.hasMore && !older.loading && older.error === null) {
    return null;
  }
  return (
    <div className="timeline-older" inert={!serverReached}>
      {older.error !== null ? (
        <>
          <div className="alert alert--error" role="alert">
            {older.error}
          </div>
          <button
            className="button button--ghost"
            type="button"
            disabled={older.loading}
            onClick={onLoad}
          >
            {older.loading ? `Loading older ${noun}…` : "Try again"}
          </button>
        </>
      ) : older.loading ? (
        <p className="muted" role="status">
          Loading older {noun}…
        </p>
      ) : (
        <button className="button button--ghost" type="button" onClick={onLoad}>
          Load older {noun}
        </button>
      )}
    </div>
  );
}

export interface MessageStreamNewerPaginationProps {
  newer: StreamNewerSnapshot;
  onLoad: () => void;
}

/** Newer-history pagination control rendered below an anchored Conversation window. */
export function MessageStreamNewerPagination({
  newer,
  onLoad,
}: MessageStreamNewerPaginationProps): React.JSX.Element | null {
  const { serverReached } = useConnection();
  if (!newer.hasMore && !newer.loading && newer.error === null) {
    return null;
  }
  return (
    <div className="timeline-newer" inert={!serverReached} data-testid="timeline-newer">
      {newer.error !== null ? (
        <>
          <div className="alert alert--error" role="alert">
            {newer.error}
          </div>
          <button
            className="button button--ghost"
            type="button"
            disabled={newer.loading}
            onClick={onLoad}
          >
            {newer.loading ? "Loading newer messages…" : "Try again"}
          </button>
        </>
      ) : newer.loading ? (
        <p className="muted" role="status">
          Loading newer messages…
        </p>
      ) : (
        <button
          className="button button--ghost"
          type="button"
          data-testid="load-newer-messages"
          onClick={onLoad}
        >
          Load newer messages
        </button>
      )}
    </div>
  );
}

export interface MessageStreamComposerProps {
  controller: MessageStreamComposerController;
  className?: string;
  inputId: string;
  attachmentsInputId: string;
  errorId: string;
  hintId: string;
  ariaLabel: string;
  placeholder: string;
  submitLabel: string;
}

/**
 * Slack-style Message/Reply composer with 1:1 Markdown formatting toolbar,
 * auto-growing textarea, floating `@handle` popover above the box, Attachment
 * drafts, and Slack-green Send button.
 */
export function MessageStreamComposer({
  controller,
  className = "message-composer",
  inputId,
  attachmentsInputId,
  errorId,
  hintId,
  ariaLabel,
  placeholder,
  submitLabel,
}: MessageStreamComposerProps): React.JSX.Element {
  const {
    draft,
    keepsDraft,
    bodyError,
    sending,
    composerDisabled,
    sendDisabled,
    textareaRef,
    attachmentDrafts,
    voiceRecorder,
    mention,
    submit,
    schedule,
    pickingTime,
    setPickingTime,
    poll,
    channelAlert,
    confirmChannelAlert,
    cancelChannelAlert,
    applyFormat,
    insertMention,
    handleChange,
    handleKeyDown,
    handlePaste,
  } = controller;
  const { serverReached } = useConnection();

  /** Phones show the formatting buttons only when asked, so the composer keeps one height. */
  const [formatting, setFormatting] = useState(false);
  const [isDragActive, setIsDragActive] = useState(false);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (composerDisabled) {
      dragDepthRef.current = 0;
      setIsDragActive(false);
    }
  }, [composerDisabled]);

  const handleDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (composerDisabled || !hasDraggedFiles(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      dragDepthRef.current += 1;
      setIsDragActive(true);
    },
    [composerDisabled],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (composerDisabled || !hasDraggedFiles(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setIsDragActive(true);
    },
    [composerDisabled],
  );

  const handleDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (dragDepthRef.current <= 0) {
        return;
      }
      event.preventDefault();
      dragDepthRef.current -= 1;
      if (dragDepthRef.current === 0) {
        setIsDragActive(false);
      }
    },
    [],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!hasDraggedFiles(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      dragDepthRef.current = 0;
      setIsDragActive(false);
      if (composerDisabled) {
        return;
      }
      const droppedFiles = extractDroppedFiles(event.dataTransfer);
      if (droppedFiles.length > 0) {
        attachmentDrafts.addFiles(droppedFiles);
      }
    },
    [attachmentDrafts, composerDisabled],
  );

  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea === null) {
      return;
    }
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
  }, [draft, textareaRef]);

  return (
    <div
      className="composer-dock"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {channelAlert !== null ? (
        <ChannelMentionDialog
          {...channelAlert}
          onConfirm={confirmChannelAlert}
          onCancel={cancelChannelAlert}
        />
      ) : null}
      {pickingTime && schedule !== null ? (
        <ReminderDialog
          current={null}
          title="Schedule message"
          submitLabel="Schedule"
          onChoose={schedule}
          onClose={() => setPickingTime(false)}
        />
      ) : null}
      {poll?.open ? (
        <PollDialog
          question={draft.trim()}
          audience={poll.audience}
          disabled={composerDisabled || !serverReached}
          onSend={poll.send}
          onClose={() => poll.setOpen(false)}
        />
      ) : null}
      <form
        className={className}
        noValidate
        aria-busy={sending || attachmentDrafts.uploading}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {mention.open ? (
          <MentionSuggestions
            listboxId={mention.listboxId}
            options={mention.options}
            activeIndex={mention.activeIndex}
            onActive={mention.setActiveIndex}
            onChoose={mention.choose}
          />
        ) : null}

        {bodyError !== null ? (
          <p className="field-error" id={errorId} role="alert">
            {bodyError}
          </p>
        ) : null}

        <div
          className={`slack-composer-box${isDragActive ? " slack-composer-box--drag-active" : ""}${formatting ? " slack-composer-box--formatting" : ""}`}
        >
          {isDragActive ? (
            <div
              className="composer-drop-overlay"
              data-testid="composer-drop-overlay"
              role="status"
            >
              <span className="composer-drop-overlay-pill">
                <PaperclipIcon size={16} />
                <span>Drop files to attach</span>
              </span>
            </div>
          ) : null}
          <div className="composer-toolbar" role="toolbar" aria-label="Formatting">
            <button
              type="button"
              className="composer-tool-btn"
              title={`Bold (${formatShortcut(["mod"], "B")})`}
              aria-label="Bold"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("bold")}
            >
              <BoldIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title={`Italic (${formatShortcut(["mod"], "I")})`}
              aria-label="Italic"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("italic")}
            >
              <ItalicIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title={`Strikethrough (${formatShortcut(["mod", "shift"], "X")})`}
              aria-label="Strikethrough"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("strike")}
            >
              <StrikethroughIcon size={15} />
            </button>
            <span className="composer-toolbar-sep" aria-hidden="true" />
            <button
              type="button"
              className="composer-tool-btn"
              title="Link"
              aria-label="Link"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("link")}
            >
              <LinkIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title={`Blockquote (${formatShortcut(["mod", "shift"], "9")})`}
              aria-label="Blockquote"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("blockquote")}
            >
              <QuoteIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title="Bullet list"
              aria-label="Bullet list"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("bullet-list")}
            >
              <BulletListIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title="Numbered list"
              aria-label="Numbered list"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("number-list")}
            >
              <NumberListIcon size={15} />
            </button>
            <span className="composer-toolbar-sep" aria-hidden="true" />
            <button
              type="button"
              className="composer-tool-btn"
              title={`Inline code (${formatShortcut(["mod"], "E")})`}
              aria-label="Inline code"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("inline-code")}
            >
              <CodeIcon size={15} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title="Code block"
              aria-label="Code block"
              disabled={composerDisabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat("code-block")}
            >
              <CodeBlockIcon size={15} />
            </button>
          </div>

          <textarea
            ref={textareaRef}
            id={inputId}
            name="body"
            className="composer-textarea"
            data-keeps-draft={keepsDraft ? "" : undefined}
            aria-label={ariaLabel}
            placeholder={placeholder}
            value={draft}
            rows={1}
            role="combobox"
            aria-expanded={mention.open}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-controls={mention.open ? mention.listboxId : undefined}
            aria-activedescendant={mention.activeOptionId}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onBlur={mention.handleBlur}
            onSelect={mention.syncCaret}
            onClick={mention.syncCaret}
            disabled={composerDisabled}
            aria-invalid={bodyError !== null ? true : undefined}
            aria-describedby={bodyError !== null ? `${errorId} ${hintId}` : hintId}
          />

          <AttachmentDraftList controller={attachmentDrafts} disabled={composerDisabled} />

          <VoiceRecorderBar recorder={voiceRecorder} textareaRef={textareaRef} />

          <div className="composer-footer">
            <div className="composer-footer-left">
              <AttachmentPickerButton
                controller={attachmentDrafts}
                inputId={attachmentsInputId}
                disabled={composerDisabled || !serverReached}
              />
              <VoiceMessageButton
                recorder={voiceRecorder}
                disabled={
                  composerDisabled ||
                  !serverReached ||
                  attachmentDrafts.attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE
                }
              />
              <button
                type="button"
                className="composer-tool-btn composer-format-toggle"
                aria-label="Formatting"
                aria-pressed={formatting}
                disabled={composerDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setFormatting((shown) => !shown)}
              >
                <TitleIcon size={19} />
              </button>
              <button
                type="button"
                className="composer-tool-btn composer-mention-btn"
                title="Mention someone (@)"
                aria-label="Mention someone"
                disabled={composerDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={insertMention}
              >
                <AtSignIcon size={16} />
              </button>
              {poll !== null ? (
                <button
                  type="button"
                  className="composer-tool-btn composer-poll-btn"
                  aria-label="Create poll"
                  title="Create poll"
                  disabled={composerDisabled || !serverReached}
                  onClick={() => poll.setOpen(true)}
                >
                  <PollIcon size={16} />
                </button>
              ) : null}
              {schedule !== null ? (
                <ScheduleButton
                  disabled={
                    sendDisabled ||
                    draft.trim() === "" ||
                    attachmentDrafts.attachments.length > 0
                  }
                  title={
                    attachmentDrafts.attachments.length > 0
                      ? "Files can’t be scheduled"
                      : "Schedule message"
                  }
                  onSchedule={schedule}
                  onPickTime={() => setPickingTime(true)}
                />
              ) : null}
            </div>
            <button
              className="composer-send-btn"
              type="submit"
              disabled={sendDisabled}
              aria-label={
                sending ? "Sending…" : attachmentDrafts.uploading ? "Uploading…" : submitLabel
              }
              title={submitLabel}
            >
              <SendIcon size={14} />
              <span>
                {sending ? "Sending…" : attachmentDrafts.uploading ? "Uploading…" : submitLabel}
              </span>
            </button>
          </div>
        </div>

        <p className="composer-hint-line" id={hintId}>
          Enter to send · Shift+Enter for new line
        </p>
      </form>
    </div>
  );
}
