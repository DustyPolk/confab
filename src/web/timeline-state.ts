/**
 * Pure timeline state helpers shared by `ConversationTimeline`, `ThreadPanel`,
 * and unit tests.
 *
 * The timeline combines canonical server Messages (ordered by their stable
 * per-Conversation sequence, deduplicated by Message ID) with local optimistic
 * entries keyed by the client idempotency key. The same helpers serve main
 * timelines (root Messages) and Thread panels (Replies): in both cases
 * ordering is by Conversation sequence, and sequences are not contiguous
 * because roots and Replies share the per-Conversation sequence space.
 *
 * Gap detection therefore never compares loaded root or Reply sequences
 * against `+1`. Instead, the caller tracks the Conversation's sequence frontier
 * (from the newest-page response's `latestSequence` and every observed
 * `message.created` sequence, roots and Replies alike). A live event beyond
 * that frontier by more than one means an event was missed, which triggers a
 * resync fetch.
 */
import type { Attachment, Message, MessageAuthor, ThreadSummary } from "../shared/api";
import { laterPoll, type NewPoll } from "../shared/polls";
import { mergeThreadSummaries } from "../shared/threads";

export type SentEntry = { kind: "sent"; message: Message };

export type LocalEntry = {
  kind: "local";
  clientMessageId: string;
  body: string;
  /** Attachments claimed by this optimistic send (empty for text-only Messages). */
  attachments: Attachment[];
  poll?: NewPoll;
  author: MessageAuthor;
  createdAt: string;
  state: "pending" | "failed";
  error: string | null;
};

export type TimelineEntry = SentEntry | LocalEntry;

export interface FetchedMessagePage {
  /** Newest-first Messages (roots or Replies) as returned by the API. */
  messages: readonly Message[];
  /** Cursor for the next older page, or null. */
  nextCursor: string | null;
}

export interface MergedTimeline {
  entries: TimelineEntry[];
  nextCursor: string | null;
  /** True when the loaded sent window was replaced by the fetched page. */
  replaced: boolean;
  /**
   * True when a partial fetched page is older than newer loaded entries and may
   * leave an unfilled gap; the caller should fetch the newest page once more.
   */
  needsRefetch: boolean;
}

export interface MergeFetchedNewestPageOptions {
  /**
   * Gap recovery: a live sequence gap was detected, so the loaded window is
   * known to be stale. A partial newest page replaces loaded entries up to its
   * newest sequence and resets the older cursor rather than displaying a
   * possible hole. Newer live entries are retained.
   */
  resync?: boolean;
}

export function sentEntry(message: Message): SentEntry {
  return { kind: "sent", message };
}

/**
 * Orders sent Messages by their stable Conversation sequence and keeps local
 * (pending or failed) optimistic Messages after them in creation order. Server
 * Messages are deduplicated by Message ID so a replay, event, or retry never
 * duplicates an item; local entries are deduplicated by client idempotency key.
 */
export function normalizeEntries(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const sentById = new Map<string, SentEntry>();
  for (const entry of entries) {
    if (entry.kind === "sent") {
      sentById.set(entry.message.id, entry);
    }
  }
  const orderedSent = [...sentById.values()].sort(
    (left, right) => left.message.sequence - right.message.sequence,
  );
  const localByKey = new Map<string, LocalEntry>();
  for (const entry of entries) {
    if (entry.kind === "local") {
      localByKey.set(entry.clientMessageId, entry);
    }
  }
  return [...orderedSent, ...localByKey.values()];
}

/** Patches one local optimistic entry's state/error; unrelated entries are preserved. */
export function patchLocal(
  entries: readonly TimelineEntry[],
  clientMessageId: string,
  patch: Partial<Pick<LocalEntry, "state" | "error">>,
): TimelineEntry[] {
  return normalizeEntries(
    entries.map((entry) =>
      entry.kind === "local" && entry.clientMessageId === clientMessageId
        ? { ...entry, ...patch }
        : entry,
    ),
  );
}

/**
 * Reconciles one canonical Message into the timeline. The optimistic local
 * entry for the acting User's matching client idempotency key is replaced by
 * the canonical Message; Messages are deduplicated by Message ID so an HTTP
 * response and a WebSocket event for the same send never duplicate. Another
 * author's Message can never remove this User's optimistic entry, even if their
 * client keys happen to collide.
 *
 * Content is merged conservatively: a Tombstone is terminal (a stale fetch or
 * late event can never resurrect a deleted Message), and an edit with an older
 * `editedAt` never overwrites a newer edit already in state. Root Thread
 * metadata is merged by its monotonic `version`, so a stale snapshot can never
 * regress live reply counts or last-reply metadata even though deleting a
 * Reply lowers the count. Replies carry `thread: null`.
 *
 * Reaction summaries are merged independently by their monotonic
 * `reactionsVersion`: the higher revision wins (incoming wins ties), so a
 * late `reaction.updated` event or an in-flight fetch page never regresses a
 * newer summary, while the freshest edit and Thread metadata still compose
 * with the newest Reaction state. Structured Mentions travel with the chosen
 * content snapshot (body, `mentions`, and `channelMention` are reconciled together by edits), so a
 * stale body snapshot can never bring back removed Mentions, and a Tombstone is
 * terminal and always exposes `reactions: []` and `mentions: []`; a live
 * snapshot can never reintroduce either on it.
 */
export function reconcileMessage(
  entries: readonly TimelineEntry[],
  message: Message,
  currentUserId: string,
): TimelineEntry[] {
  let canonical = message;
  const existing = entries.find(
    (entry): entry is SentEntry =>
      entry.kind === "sent" && entry.message.id === message.id,
  );
  if (existing !== undefined) {
    canonical = chooseMessageSnapshot(existing.message, message);
    if (canonical.rootMessageId === null) {
      const mergedThread = mergeThreadSummaries(existing.message.thread, message.thread);
      if (mergedThread !== canonical.thread) {
        canonical = { ...canonical, thread: mergedThread };
      }
    }
  }
  const withoutLocal = entries.filter(
    (entry) =>
      !(
        entry.kind === "local" &&
        canonical.author.id === currentUserId &&
        entry.clientMessageId === canonical.clientMessageId
      ),
  );
  const withoutExisting = withoutLocal.filter(
    (entry) => !(entry.kind === "sent" && entry.message.id === canonical.id),
  );
  return normalizeEntries([...withoutExisting, sentEntry(canonical)]);
}

/**
 * Chooses the fresher content snapshot between an already-loaded Message and an
 * incoming canonical one. Deletion is terminal, and within live Messages a
 * later `editedAt` wins over an unedited or earlier-edited snapshot, so a
 * stale fetch page or a late event cannot resurrect a Tombstone or undo a
 * newer edit. Thread metadata is merged separately by version. Reaction
 * summaries are layered on top by their own `reactionsVersion` so content
 * freshness and Reaction freshness can come from different snapshots.
 */
function chooseMessageSnapshot(existing: Message, incoming: Message): Message {
  const base = chooseContentSnapshot(existing, incoming);
  if (base.deletedAt !== null) {
    // A Tombstone always exposes an empty Reaction summary and no Mentions; its
    // revision is preserved on the Tombstone snapshot and no live snapshot can
    // add to it.
    const reactionsOk = base.reactions.length === 0;
    const mentionsOk = base.mentions.length === 0;
    if (reactionsOk && mentionsOk) {
      return base;
    }
    return {
      ...base,
      reactions: reactionsOk ? base.reactions : [],
      mentions: mentionsOk ? base.mentions : [],
    };
  }
  // Both snapshots are live: the higher revision of the Reactions, of the
  // Link preview, and of the Poll is authoritative (incoming wins ties, keeping replayed events
  // idempotent).
  const { reactions, reactionsVersion } =
    existing.reactionsVersion > incoming.reactionsVersion ? existing : incoming;
  const { linkPreview, linkPreviewVersion } =
    existing.linkPreviewVersion > incoming.linkPreviewVersion ? existing : incoming;
  const poll = laterPoll(existing.poll, incoming.poll);
  return {
    ...base,
    reactions,
    reactionsVersion,
    linkPreview,
    linkPreviewVersion,
    ...(poll === undefined ? {} : { poll }),
  };
}

function chooseContentSnapshot(existing: Message, incoming: Message): Message {
  const existingDeleted = existing.deletedAt !== null;
  const incomingDeleted = incoming.deletedAt !== null;
  if (existingDeleted && !incomingDeleted) {
    return existing;
  }
  if (incomingDeleted) {
    return incoming;
  }
  if (existing.editedAt !== null) {
    if (incoming.editedAt === null) {
      return existing;
    }
    const existingEditedMs = Date.parse(existing.editedAt);
    const incomingEditedMs = Date.parse(incoming.editedAt);
    if (
      Number.isFinite(existingEditedMs) &&
      Number.isFinite(incomingEditedMs) &&
      existingEditedMs > incomingEditedMs
    ) {
      return existing;
    }
  }
  return incoming;
}

/**
 * Reconciles one canonical Message snapshot against a single known Message
 * (or null), returning the freshest content with version-merged Thread
 * metadata. Used by `ThreadPanel` for the panel's root when a fetch, live
 * update, or local edit/delete response arrives in any order.
 */
export function reconcileMessageSnapshot(
  current: Message | null,
  incoming: Message,
  currentUserId: string,
): Message {
  if (current === null) {
    return incoming;
  }
  const reconciled = reconcileMessage([sentEntry(current)], incoming, currentUserId);
  const first = reconciled[0];
  return first !== undefined && first.kind === "sent" ? first.message : incoming;
}

/**
 * Applies authoritative Thread metadata (from a Reply send response, a live
 * Reply event's `rootThread`, or an authoritative Thread read) to the matching
 * loaded root Message. Merging is ordered by Thread `version`, so duplicate or
 * stale updates are harmless and a Reply deletion can lower the count. Returns
 * the entries unchanged when no loaded root matched.
 */
export function applyRootThreadUpdate(
  entries: TimelineEntry[],
  rootMessageId: string,
  summary: ThreadSummary,
): { entries: TimelineEntry[]; matched: boolean } {
  let matched = false;
  let changed = false;
  const next = entries.map((entry) => {
    if (
      entry.kind !== "sent" ||
      entry.message.rootMessageId !== null ||
      entry.message.id !== rootMessageId
    ) {
      return entry;
    }
    matched = true;
    const merged = mergeThreadSummaries(entry.message.thread, summary);
    if (merged === entry.message.thread) {
      return entry;
    }
    changed = true;
    return sentEntry({ ...entry.message, thread: merged });
  });
  return { entries: changed ? normalizeEntries(next) : entries, matched };
}

/** Highest sequence among sent entries, or null when no server Message is loaded. */
export function newestSentSequence(entries: readonly TimelineEntry[]): number | null {
  let newest: number | null = null;
  for (const entry of entries) {
    if (entry.kind === "sent" && (newest === null || entry.message.sequence > newest)) {
      newest = entry.message.sequence;
    }
  }
  return newest;
}

/**
 * Advances the observed Conversation sequence frontier (highest sequence seen
 * from a newest-page response or any live event, roots and Replies included).
 */
export function trackObservedSequence(
  current: number | null,
  observed: number | null | undefined,
): number | null {
  if (observed === null || observed === undefined || !Number.isFinite(observed) || observed < 0) {
    return current;
  }
  if (current === null) {
    return observed;
  }
  return Math.max(current, observed);
}

/**
 * Whether an incoming event's Conversation sequence skips past the next
 * expected sequence. `observedSequence` must be the Conversation frontier
 * (latestSequence from a newest-page snapshot plus every observed event
 * sequence, including Replies). Root and Reply sequences are not contiguous on
 * their own; comparing them to `+1` would falsely report gaps, so callers must
 * never pass a root-only or reply-only frontier here.
 */
export function isNewerSequenceGap(
  observedSequence: number | null,
  incomingSequence: number,
): boolean {
  return observedSequence !== null && incomingSequence > observedSequence + 1;
}

function oldestNewestSequences(entries: readonly SentEntry[]): { oldest: number; newest: number } {
  let oldest = Number.POSITIVE_INFINITY;
  let newest = 0;
  for (const entry of entries) {
    oldest = Math.min(oldest, entry.message.sequence);
    newest = Math.max(newest, entry.message.sequence);
  }
  return { oldest, newest };
}

function minMaxSequences(messages: readonly Message[]): { oldest: number; newest: number } {
  let oldest = Number.POSITIVE_INFINITY;
  let newest = 0;
  for (const message of messages) {
    oldest = Math.min(oldest, message.sequence);
    newest = Math.max(newest, message.sequence);
  }
  return { oldest, newest };
}

function reconcileAll(
  base: readonly TimelineEntry[],
  fetched: readonly Message[],
  currentUserId: string,
): TimelineEntry[] {
  let merged: TimelineEntry[] = [...base];
  for (const message of fetched) {
    merged = reconcileMessage(merged, message, currentUserId);
  }
  return normalizeEntries(merged);
}

/**
 * Reconciles a freshly fetched newest page into the current timeline (used for
 * initial load, reconnect, gap resync, and Thread Reply pages).
 *
 * - A newest page is a prefix of the timeline: it contains every item with a
 *   sequence at or above its oldest item `fetchedOldest` (or every item when
 *   `nextCursor` is null). Items older than `fetchedOldest` are reachable
 *   through `nextCursor`.
 * - If the fetched page is partial and starts strictly beyond the loaded window
 *   (more than one sequence after `existingNewest`, or under `resync`), the
 *   loaded window is replaced by the fetched page so no hole is displayed; local
 *   optimistic entries are always preserved.
 * - Under `resync`, live entries newer than the fetched snapshot are retained
 *   and `needsRefetch` asks for one follow-up newest-page fetch.
 * - Otherwise fetched items merge into the loaded window. The older cursor is
 *   kept when the loaded window already reaches older than the fetched page,
 *   and a complete (`nextCursor === null`) page resets it to null.
 * - A stale partial page older than newer loaded entries that does not reach
 *   them sets `needsRefetch` so the caller can recover the gap.
 */
export function mergeFetchedNewestPage(
  entries: readonly TimelineEntry[],
  existingNextCursor: string | null,
  page: FetchedMessagePage,
  currentUserId: string,
  options: MergeFetchedNewestPageOptions = {},
): MergedTimeline {
  const fetched = page.messages;
  const existingSent = entries.filter((entry): entry is SentEntry => entry.kind === "sent");
  const localEntries = entries.filter((entry): entry is LocalEntry => entry.kind === "local");

  if (fetched.length === 0) {
    if (existingSent.length === 0) {
      return {
        entries: normalizeEntries(localEntries),
        nextCursor: page.nextCursor,
        replaced: false,
        needsRefetch: false,
      };
    }
    return {
      entries: normalizeEntries(entries),
      nextCursor: existingNextCursor,
      replaced: false,
      needsRefetch: false,
    };
  }

  if (existingSent.length === 0) {
    return {
      entries: reconcileAll(localEntries, fetched, currentUserId),
      nextCursor: page.nextCursor,
      replaced: false,
      needsRefetch: false,
    };
  }

  const existing = oldestNewestSequences(existingSent);
  const fetchedBounds = minMaxSequences(fetched);
  const pageIsPartial = page.nextCursor !== null;

  // Gap recovery: replace the stale loaded window with the partial newest page,
  // retaining any live entries newer than the fetched snapshot.
  if (options.resync === true && pageIsPartial) {
    const liveNewer = existingSent.filter(
      (entry) => entry.message.sequence > fetchedBounds.newest,
    );
    const droppedStale = existingSent.some(
      (entry) => entry.message.sequence <= fetchedBounds.newest,
    );
    return {
      entries: reconcileAll([...localEntries, ...liveNewer], fetched, currentUserId),
      nextCursor: page.nextCursor,
      replaced: droppedStale,
      needsRefetch: liveNewer.length > 0,
    };
  }

  // The fetched prefix starts beyond the loaded window and older items remain,
  // so items may exist between the two windows: replace rather than show a hole.
  const possibleGapBetweenWindows = fetchedBounds.oldest > existing.newest + 1;
  const replace =
    fetchedBounds.newest > existing.newest && pageIsPartial && possibleGapBetweenWindows;
  if (replace) {
    return {
      entries: reconcileAll(localEntries, fetched, currentUserId),
      nextCursor: page.nextCursor,
      replaced: true,
      needsRefetch: false,
    };
  }

  let nextCursor: string | null;
  if (!pageIsPartial) {
    nextCursor = null;
  } else if (existing.oldest < fetchedBounds.oldest) {
    nextCursor = existingNextCursor;
  } else {
    nextCursor = page.nextCursor;
  }
  const needsRefetch =
    pageIsPartial &&
    fetchedBounds.newest < existing.newest &&
    existing.oldest > fetchedBounds.newest + 1;

  return {
    entries: reconcileAll(entries, fetched, currentUserId),
    nextCursor,
    replaced: false,
    needsRefetch,
  };
}
