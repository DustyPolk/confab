/**
 * Pure read-state helpers shared by the Worker, the web client, and unit tests.
 *
 * Unread counts are derived directly in SQL over the Workspace DO database
 * (`src/worker/domain/read-state.ts`). This module holds only the shared
 * pure rules and formatting helpers used by both the Worker and the web client:
 * - direct Mention unread evaluation (`isMentionUnread`),
 * - monotonic, capped read-position advance (`resolveReadAdvance`),
 * - mention-created Thread participant initial position (`mentionParticipantReadSequence`),
 * - client read-state ordering (`isNewerReadState`),
 * - whether a "mark read" request is out of date (`isStaleRead`), and
 * - unread label and badge formatting.
 */

function normalizeSequence(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : 0;
}

export interface MentionReadContext {
  sequence: number;
  /** Root Message ID for a Reply; null for a root Message. */
  rootMessageId: string | null;
  /** ISO deletion instant for a Tombstone; null for a live Message. */
  deletedAt: string | null;
  /** The Member's Conversation read position (used for root Mentions). */
  conversationReadSequence: number | null | undefined;
  /**
   * The Member's Thread read position for the Mention's root (used for Reply
   * Mentions), or null when no participation row exists.
   */
  threadReadSequence: number | null | undefined;
}

/**
 * Whether one direct Mention is unread: a root Mention's Message is after the
 * Member's Conversation read position; a Reply Mention's Message is after the
 * Member's Thread read position for that root. Reading the Conversation clears
 * root Mentions only, and reading the Thread clears Reply Mentions only. A
 * missing position counts as zero, so a Mention whose participation row is
 * absent stays unread rather than silently disappearing.
 */
export function isMentionUnread(context: MentionReadContext): boolean {
  if (context.deletedAt !== null) {
    return false;
  }
  const sequence = normalizeSequence(context.sequence);
  if (context.rootMessageId === null) {
    return sequence > normalizeSequence(context.conversationReadSequence);
  }
  return sequence > normalizeSequence(context.threadReadSequence);
}

export interface ResolveReadAdvanceInput {
  /** Current stored read position, or null/undefined when no position exists yet. */
  current: number | null | undefined;
  /** Submitted sequence, or null/undefined to advance to the newest Message. */
  requested: number | null | undefined;
  /** Newest Message sequence in the Conversation or Thread. */
  latest: number;
}

export interface ReadAdvance {
  /** Monotonic, capped position to store. */
  sequence: number;
  /** True only when the stored position actually advances. */
  changed: boolean;
}

/**
 * Resolves a read-position advance: the requested sequence (or the newest
 * sequence when omitted) is capped at `latest`, never moves `current`
 * backward, and reports whether the position changed. A missing position is
 * zero, so advancing to zero is a no-op and creates no state.
 */
export function resolveReadAdvance(input: ResolveReadAdvanceInput): ReadAdvance {
  const latest = normalizeSequence(input.latest);
  const current = Math.min(normalizeSequence(input.current), latest);
  const requested =
    input.requested === null || input.requested === undefined
      ? latest
      : Math.min(normalizeSequence(input.requested), latest);
  const sequence = Math.max(current, requested);
  return { sequence, changed: sequence > current };
}

/**
 * Read position for a Member made a participant by a mention: the sequence
 * immediately before the mentioning Message, so the mentioning Message and
 * later Replies count as unread. Never below zero.
 */
export function mentionParticipantReadSequence(mentioningSequence: number): number {
  return Math.max(0, normalizeSequence(mentioningSequence) - 1);
}

/**
 * Whether a "mark read" request was sent by a tab that did not yet know that the
 * Member marked something unread. Such a request changes nothing. A tab that never
 * says which revision it saw counts as one that saw none.
 */
export function isStaleRead(input: { seenRevision: number | null; unreadRevision: number }): boolean {
  return normalizeSequence(input.seenRevision) < input.unreadRevision;
}

/** Ordering fields carried by Conversation and Thread read states. */
export interface ReadStateOrder {
  readRevision: number;
  readSequence: number | null;
  latestSequence: number;
}

function compareReadSequences(left: number | null, right: number | null): number {
  const leftValue = left ?? -1;
  const rightValue = right ?? -1;
  return leftValue === rightValue ? 0 : leftValue < rightValue ? -1 : 1;
}

/**
 * Whether an incoming read state is at least as new as the one already held,
 * so a stale event or in-flight fetch snapshot never regresses a newer read
 * position or unread count. States are ordered by the revision of the read
 * position, which grows with every change in either direction, then by the
 * Thread/Conversation newest sequence, then by the read position; ties accept the incoming
 * state so replayed events and idempotent responses stay harmless. A missing
 * position (`null`, non-participant) sorts below any stored position.
 */
export function isNewerReadState(
  current: ReadStateOrder | null | undefined,
  incoming: ReadStateOrder,
): boolean {
  if (current === null || current === undefined) {
    return true;
  }
  if (incoming.readRevision !== current.readRevision) {
    return incoming.readRevision > current.readRevision;
  }
  if (incoming.latestSequence !== current.latestSequence) {
    return incoming.latestSequence > current.latestSequence;
  }
  return compareReadSequences(incoming.readSequence, current.readSequence) >= 0;
}

function normalizeUnreadCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) {
    return 0;
  }
  return Math.floor(count);
}

/** "0 unread replies", "1 unread reply", "2 unread replies" — Thread-root indicators. */
export function formatUnreadReplyCount(count: number): string {
  const value = normalizeUnreadCount(count);
  return value === 1 ? "1 unread reply" : `${value} unread replies`;
}

/**
 * Conversation unread counts (`unreadCount`) stop at this value. A count below
 * it is exact; a count equal to it means "this many or more", so the Worker
 * never walks a far-behind Member's whole backlog to recount it.
 */
export const UNREAD_COUNT_CAP = 100;

/** The most Threads that `ConversationSummary.unreadThreads` names. */
export const UNREAD_THREADS_CAP = UNREAD_COUNT_CAP;

/** "0 unread messages", "1 unread message", "2 unread messages", "99+ unread messages" — sidebar accessibility labels. */
export function formatUnreadMessageCount(count: number): string {
  const value = normalizeUnreadCount(count);
  if (value === 1) {
    return "1 unread message";
  }
  return `${formatUnreadBadgeCount(value)} unread messages`;
}

/** "0 unread mentions", "1 unread mention", "2 unread mentions" — mention-badge labels. */
export function formatUnreadMentionCount(count: number): string {
  const value = normalizeUnreadCount(count);
  return value === 1 ? "1 unread mention" : `${value} unread mentions`;
}

/**
 * Compact badge text: "1".."99", or "99+" at `UNREAD_COUNT_CAP` and above. A
 * capped Conversation count, and any sum that includes one, is at least the
 * cap, so it always renders "99+".
 */
export function formatUnreadBadgeCount(count: number): string {
  const value = normalizeUnreadCount(count);
  return value >= UNREAD_COUNT_CAP ? `${UNREAD_COUNT_CAP - 1}+` : String(value);
}
