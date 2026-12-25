/**
 * How far the Member has read one open Conversation or Thread, and whether this tab may mark more
 * of it read by itself.
 *
 * After the Member marks a Message unread, here or in another tab, the view is held: nothing in it
 * is marked read until they open it again or send something there. The server decides the order of
 * changes by a revision (`src/shared/read-state.ts`); this module only follows it.
 */
export interface Reading {
  /** The newest revision that the server told; null until it told one. */
  readonly revision: number | null;
  readonly readSequence: number | null;
  readonly held: boolean;
  /** The Member opened it, and the server has not confirmed anything as read since. */
  readonly opening: boolean;
  /** Marking a Message unread is on its way to the server. */
  readonly marking: boolean;
  /** The "New" line goes above the first Message after this sequence; null for no line. */
  readonly newAfter: number | null;
  /** Changes whenever marking as read has to start again from `readSequence`. */
  readonly visit: number;
}

/** What a read state of the server says about one place. */
export interface HeardReadState {
  readonly readRevision: number;
  readonly readSequence: number;
  readonly markedUnread: boolean;
}

export const NOTHING_READ: Reading = {
  revision: null,
  readSequence: null,
  held: false,
  opening: true,
  marking: false,
  newAfter: null,
  visit: 0,
};

/** Whether what is on screen may be marked read by itself. Not before a marking is answered, or it would undo it. */
export function mayMarkRead(reading: Reading): boolean {
  return !reading.held && !reading.marking;
}

/** The Member opened it, first or again. The line stays for this visit when something was marked. */
export function openAgain(reading: Reading): Reading {
  if (!reading.held && reading.newAfter === null) {
    return reading.opening ? reading : { ...reading, opening: true };
  }
  return {
    ...reading,
    held: false,
    opening: true,
    newAfter: reading.held ? reading.newAfter : null,
    visit: reading.visit + 1,
  };
}

/** The Member chose a Message to be unread from. The server has yet to confirm it. */
export function markUnreadFrom(reading: Reading, sequence: number): Reading {
  return {
    ...reading,
    readSequence: sequence - 1,
    held: true,
    opening: false,
    marking: true,
    newAfter: sequence - 1,
    visit: reading.visit + 1,
  };
}

/** The Member sent something, so they have seen what is there. */
export function sentSomething(reading: Reading): Reading {
  return reading.held || reading.newAfter !== null
    ? { ...reading, held: false, opening: true, newAfter: null, visit: reading.visit + 1 }
    : reading;
}

/**
 * Follows a read state of the server. `onOpening` says that it came with the content that the
 * Member just opened, so what was marked unread before is being read now.
 */
export function hear(
  reading: Reading,
  { readRevision, readSequence, markedUnread }: HeardReadState,
  onOpening = false,
): Reading {
  if (reading.revision !== null && readRevision < reading.revision) {
    return reading;
  }
  if (readRevision === reading.revision) {
    return reading.held || reading.readSequence === readSequence
      ? reading
      : { ...reading, readSequence };
  }
  const next = { ...reading, revision: readRevision };
  if (markedUnread) {
    if (reading.marking && reading.opening) {
      // The answer to this tab's own marking, and the Member opened it again before that came.
      return { ...next, readSequence };
    }
    return onOpening && reading.opening
      ? { ...next, readSequence, newAfter: readSequence }
      : {
          ...next,
          readSequence,
          held: true,
          opening: false,
          newAfter: readSequence,
          visit: reading.visit + 1,
        };
  }
  if (reading.marking) {
    // From just before the marking, whose own answer is still to come.
    return next;
  }
  return reading.held
    ? { ...next, readSequence, held: false, newAfter: null, visit: reading.visit + 1 }
    : { ...next, readSequence };
}

/**
 * Marks as read up to `sequence`, and follows the answers. The server refuses when something was
 * marked unread that this tab had not heard of. That ends it, unless the Member opened the place
 * after that: then it is asked once more, now with the revision from the refusal.
 */
export async function readUpTo<State extends HeardReadState>(
  sequence: number,
  options: {
    get: () => Reading;
    set: (reading: Reading) => void;
    ask: (seenRevision: number | null) => Promise<State>;
  },
): Promise<State> {
  const { get, set, ask } = options;
  const { visit } = get();
  const first = await ask(get().revision);
  const mayAskAgain =
    get().visit === visit && !get().held && (get().opening || !first.markedUnread);
  if (first.readSequence >= sequence || !mayAskAgain) {
    set(confirm(hear(get(), first), visit));
    return first;
  }
  set(hear(get(), first, true));
  const second = await ask(get().revision);
  set(confirm(hear(get(), second), visit));
  return second;
}

function confirm(reading: Reading, visit: number): Reading {
  return reading.visit === visit && reading.opening ? { ...reading, opening: false } : reading;
}
