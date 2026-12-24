/**
 * The Drafts of this tab: text that was written in a composer but not sent. This is the only
 * owner of them in memory. It starts with those from the Device copy, and hands each one over
 * to be saved there after a pause in typing.
 */
import type { ScheduleMessageValues } from "../shared/scheduled-messages";
import type { SavedDraft } from "./saved-copy";

/** How long typing has to pause before it is saved, so that no keystroke waits for storage. */
const SAVE_DELAY_MS = 500;

/** The composer that a Draft was written in. */
export interface DraftPlace {
  readonly conversationId: string;
  /** Null for the composer of the Conversation itself. */
  readonly threadRootId: string | null;
}

export const isSamePlace = (left: DraftPlace | null, right: DraftPlace | null): boolean =>
  left?.conversationId === right?.conversationId && left?.threadRootId === right?.threadRootId;

export interface Drafts {
  /** The text at this place, or "" when there is none. */
  get(place: DraftPlace): string;
  /** Text without a visible character removes the Draft. */
  set(place: DraftPlace, body: string): void;
  /** What was written there is on its way. A composer that is open there shows no text any more. */
  clearSent(place: DraftPlace, body: string): void;
  /**
   * The try to schedule the Draft that got no yes. The server may have it all the same, so trying it again, also
   * for another time, must name the same one. It goes when the Draft does: the same text written again is a new Message.
   */
  unansweredTry(place: DraftPlace): ScheduleMessageValues | undefined;
  startTry(place: DraftPlace, values: ScheduleMessageValues): void;
  /** Does nothing when another try was started there since. */
  endTry(place: DraftPlace, values: ScheduleMessageValues): void;
  /** Whether the Conversation's own composer has a Draft. Those of its Threads don't count. */
  has(conversationId: string): boolean;
  /** Tells when what `has` answers changed, and with the Draft when another tab changed one. */
  subscribe(listener: (taken: SavedDraft | null) => void): () => void;
  /** Another tab saved this Draft, or removed it when it has no text. */
  take(draft: SavedDraft): void;
  /** Saving may begin: the server said who is signed in. */
  startSaving(): void;
  /** Whether something typed is only in memory. */
  hasUnsaved(): boolean;
  /** Saves now what still waits to be saved. */
  save(): void;
  /** The Member lost access to the Conversation. */
  drop(conversationId: string): void;
  /** Drops every Conversation that is not in the Member's list any more. */
  keepOnly(conversationIds: ReadonlySet<string>): void;
}

export function createDrafts(options: {
  saved?: readonly SavedDraft[];
  onSave: (draft: SavedDraft) => void;
}): Drafts {
  const drafts = new Map<string, SavedDraft>();
  const unsaved = new Map<string, SavedDraft>();
  const tries = new Map<string, ScheduleMessageValues>();
  const listeners = new Set<(taken: SavedDraft | null) => void>();
  let canSave = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const keyOf = ({ conversationId, threadRootId }: DraftPlace): string =>
    `${conversationId}/${threadRootId ?? ""}`;
  for (const draft of options.saved ?? []) {
    drafts.set(keyOf(draft), draft);
  }

  function notify(taken: SavedDraft | null = null): void {
    for (const listener of [...listeners]) {
      listener(taken);
    }
  }

  function stopTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function save(): void {
    stopTimer();
    if (!canSave) {
      return;
    }
    const waiting = [...unsaved.values()];
    unsaved.clear();
    waiting.forEach(options.onSave);
  }

  /** Without saving that: whoever ends access also wipes the Device copy. */
  function dropWhere(isDropped: (conversationId: string) => boolean): void {
    let changed = false;
    for (const held of [drafts, unsaved]) {
      for (const [key, { conversationId }] of held) {
        if (isDropped(conversationId)) {
          held.delete(key);
          tries.delete(key);
          changed = true;
        }
      }
    }
    if (changed) {
      notify();
    }
  }

  function set({ conversationId, threadRootId }: DraftPlace, body: string): void {
    const draft = { conversationId, threadRootId, body: body.trim().length === 0 ? "" : body };
    const key = keyOf(draft);
    const before = drafts.get(key)?.body ?? "";
    if (draft.body === before) {
      return;
    }
    unsaved.set(key, draft);
    if (draft.body === "") {
      drafts.delete(key);
      tries.delete(key);
      // At once: a sent Message must not come back as a Draft.
      save();
    } else {
      drafts.set(key, draft);
      stopTimer();
      timer = setTimeout(save, SAVE_DELAY_MS);
    }
    if (threadRootId === null && (before === "") !== (draft.body === "")) {
      notify();
    }
  }

  return {
    get: (place) => drafts.get(keyOf(place))?.body ?? "",
    set,
    clearSent(place, body) {
      // Other text was written since then, and stays.
      if (drafts.get(keyOf(place))?.body === body) {
        set(place, "");
        notify({ ...place, body: "" });
      }
    },
    unansweredTry: (place) => tries.get(keyOf(place)),
    startTry: (place, values) => void tries.set(keyOf(place), values),
    endTry(place, values) {
      if (tries.get(keyOf(place)) === values) {
        tries.delete(keyOf(place));
      }
    },
    has: (conversationId) => drafts.has(keyOf({ conversationId, threadRootId: null })),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    take(draft) {
      const key = keyOf(draft);
      if (unsaved.has(key)) {
        // Something newer was typed here.
        return;
      }
      if (draft.body === "") {
        drafts.delete(key);
        tries.delete(key);
      } else {
        drafts.set(key, draft);
      }
      notify(draft);
    },
    startSaving() {
      canSave = true;
      save();
    },
    hasUnsaved: () => unsaved.size > 0,
    save,
    drop: (conversationId) => dropWhere((id) => id === conversationId),
    keepOnly: (conversationIds) => dropWhere((id) => !conversationIds.has(id)),
  };
}
