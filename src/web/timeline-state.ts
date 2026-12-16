/**
 * Pure timeline state helpers shared by `ConversationTimeline` and unit tests.
 *
 * The timeline combines canonical server Messages (ordered by their stable
 * per-Conversation sequence, deduplicated by Message ID) with local optimistic
 * entries keyed by the client idempotency key. A WebSocket `message.created`
 * event, an HTTP send response, a paginated page, and a reconnect re-fetch can
 * all deliver the same Message in any order; these helpers make each arrival
 * idempotent and let a re-fetch repair gaps without dropping optimistic state.
 */
import type { Message, MessageAuthor } from "../shared/api";

export type SentEntry = { kind: "sent"; message: Message };

export type LocalEntry = {
  kind: "local";
  clientMessageId: string;
  body: string;
  author: MessageAuthor;
  createdAt: string;
  state: "pending" | "failed";
  error: string | null;
};

export type TimelineEntry = SentEntry | LocalEntry;

export interface FetchedMessagePage {
  /** Newest-first root Messages as returned by the Messages API. */
  messages: readonly Message[];
  /** Cursor for the next older page, or null. */
  nextCursor: string | null;
}

export interface MergedTimeline {
  entries: TimelineEntry[];
  nextCursor: string | null;
  /** True when a gap forced the loaded sent window to be replaced by the fetched page. */
  replaced: boolean;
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
 */
export function reconcileMessage(
  entries: readonly TimelineEntry[],
  message: Message,
  currentUserId: string,
): TimelineEntry[] {
  const withoutLocal = entries.filter(
    (entry) =>
      !(
        entry.kind === "local" &&
        message.author.id === currentUserId &&
        entry.clientMessageId === message.clientMessageId
      ),
  );
  return normalizeEntries([...withoutLocal, sentEntry(message)]);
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
 * Whether an incoming root Message's sequence skips past the next expected
 * sequence, which means at least one root Message was missed and the
 * Conversation should be re-fetched. Local-only timelines never report a gap.
 */
export function isNewerSequenceGap(
  entries: readonly TimelineEntry[],
  incomingSequence: number,
): boolean {
  const newest = newestSentSequence(entries);
  return newest !== null && incomingSequence > newest + 1;
}

/**
 * Reconciles a freshly fetched newest page into the current timeline (used for
 * initial load and reconnect/gap re-fetch).
 *
 * - Fetched Messages are reconciled over existing entries: canonical copies
 *   replace duplicates by Message ID, and optimistic entries whose send
 *   actually succeeded are replaced by their canonical Message.
 * - When the newly fetched page extends forward but leaves a gap larger than
 *   the page can bridge (no overlap and no adjacent sequence), the loaded sent
 *   window is replaced by the fetched page so the timeline never displays a
 *   hole; optimistic local entries are always preserved.
 * - Otherwise loaded older pages and the existing pagination cursor are kept.
 */
export function mergeFetchedNewestPage(
  entries: readonly TimelineEntry[],
  existingNextCursor: string | null,
  page: FetchedMessagePage,
  currentUserId: string,
): MergedTimeline {
  const fetched = page.messages;
  const existingSent = entries.filter((entry): entry is SentEntry => entry.kind === "sent");

  if (fetched.length === 0) {
    if (existingSent.length === 0) {
      return {
        entries: normalizeEntries(entries.filter((entry) => entry.kind === "local")),
        nextCursor: page.nextCursor,
        replaced: false,
      };
    }
    return { entries: normalizeEntries(entries), nextCursor: existingNextCursor, replaced: false };
  }

  if (existingSent.length === 0) {
    let merged: TimelineEntry[] = entries.filter((entry) => entry.kind === "local");
    for (const message of fetched) {
      merged = reconcileMessage(merged, message, currentUserId);
    }
    return { entries: normalizeEntries(merged), nextCursor: page.nextCursor, replaced: false };
  }

  let existingOldest = Number.POSITIVE_INFINITY;
  let existingNewest = 0;
  for (const entry of existingSent) {
    existingOldest = Math.min(existingOldest, entry.message.sequence);
    existingNewest = Math.max(existingNewest, entry.message.sequence);
  }
  let fetchedOldest = Number.POSITIVE_INFINITY;
  let fetchedNewest = 0;
  for (const message of fetched) {
    fetchedOldest = Math.min(fetchedOldest, message.sequence);
    fetchedNewest = Math.max(fetchedNewest, message.sequence);
  }

  // The two loaded windows connect when their sequence ranges overlap or touch
  // (or when they share a Message ID), regardless of which one is newer.
  const existingIds = new Set(existingSent.map((entry) => entry.message.id));
  const overlaps = fetched.some((message) => existingIds.has(message.id));
  const connected =
    overlaps ||
    Math.max(existingOldest, fetchedOldest) <= Math.min(existingNewest, fetchedNewest) + 1;
  // A forward gap larger than the fetched page can bridge forces a resync of the
  // loaded sent window; never discard newer live entries for an older page.
  const replace = fetchedNewest > existingNewest && !connected;

  let merged: TimelineEntry[] = replace
    ? entries.filter((entry) => entry.kind === "local")
    : [...entries];
  for (const message of fetched) {
    merged = reconcileMessage(merged, message, currentUserId);
  }

  let nextCursor: string | null;
  if (replace) {
    nextCursor = page.nextCursor;
  } else if (existingNextCursor !== null) {
    nextCursor = existingNextCursor;
  } else if (existingOldest < fetchedOldest) {
    // The existing window already reaches older than this page, so the older
    // cursor (null = oldest reached) remains authoritative.
    nextCursor = null;
  } else {
    nextCursor = page.nextCursor;
  }
  return {
    entries: normalizeEntries(merged),
    nextCursor,
    replaced: replace,
  };
}
