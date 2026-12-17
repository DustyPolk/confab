/**
 * Pure read-state and unread arithmetic shared by the Worker, the web client,
 * and unit tests.
 *
 * Unread state is always derived from sequences, read positions, authorship,
 * and Tombstone state — never stored as mutable counters. The Worker applies
 * the same rules in SQL over the Workspace DO database; these helpers are the
 * executable specification used by the client and covered by unit tests with
 * explicit sequence, author, and Tombstone inputs.
 *
 * Rules:
 * - Conversation unread counts root Messages with a sequence after the
 *   Member's Conversation read position, excluding the Member's own Messages
 *   and Tombstones. Replies never count toward Conversation unread.
 * - Thread unread counts Replies of one root with a sequence after the
 *   participant's Thread read position, excluding the participant's own
 *   Replies and Tombstones. Only Thread participants have Thread unread; a
 *   non-participant has no read position and no unread count.
 * - Marking read advances monotonically (never backward) and is capped at the
 *   newest Message sequence; an older or equal submission is a safe no-op.
 */

/** Sequence, author, root relation, and Tombstone state needed to count unread. */
export interface ReadableMessage {
  sequence: number;
  authorId: string;
  /** Root Message ID for a Reply; null for a root Message. */
  rootMessageId: string | null;
  /** ISO deletion instant for a Tombstone; null for a live Message. */
  deletedAt: string | null;
}

function normalizeSequence(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : 0;
}

/**
 * Counts unread root Messages for one viewer: root Messages with a sequence
 * strictly after `readSequence`, authored by someone else, and not Tombstoned.
 * Replies never contribute to Conversation unread.
 */
export function countUnreadConversationMessages(
  messages: readonly ReadableMessage[],
  input: { viewerUserId: string; readSequence: number | null | undefined },
): number {
  const readSequence = normalizeSequence(input.readSequence);
  let count = 0;
  for (const message of messages) {
    if (
      message.rootMessageId === null &&
      message.deletedAt === null &&
      message.authorId !== input.viewerUserId &&
      message.sequence > readSequence
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Counts unread Replies of one Thread root for one viewer: Replies with that
 * root, a sequence strictly after `readSequence`, authored by someone else,
 * and not Tombstoned. Callers pass the participant's Thread read position;
 * non-participants have no Thread unread count.
 */
export function countUnreadThreadReplies(
  messages: readonly ReadableMessage[],
  input: {
    viewerUserId: string;
    rootMessageId: string;
    readSequence: number | null | undefined;
  },
): number {
  const readSequence = normalizeSequence(input.readSequence);
  let count = 0;
  for (const message of messages) {
    if (
      message.rootMessageId === input.rootMessageId &&
      message.deletedAt === null &&
      message.authorId !== input.viewerUserId &&
      message.sequence > readSequence
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * One direct Mention as needed to derive read/unread state. Unlike Conversation
 * and Thread unread counts, Mention unread derivation never excludes the
 * acting Member's own Messages: a direct Mention is unread purely by position.
 * Tombstoned Messages never carry Mentions and are always read.
 */
export interface MentionReadableMessage {
  messageId: string;
  sequence: number;
  /** Root Message ID for a Reply; null for a root Message. */
  rootMessageId: string | null;
  /** ISO deletion instant for a Tombstone; null for a live Message. */
  deletedAt: string | null;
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

export interface ConversationMentionUnreadInput {
  conversationReadSequence: number | null | undefined;
  /**
   * Thread read positions keyed by root Message ID. Root IDs that are absent
   * have no participation row (counted as position 0).
   */
  threadReadSequences: Readonly<Record<string, number | null | undefined>>;
}

/**
 * Counts unread Conversation Mentions for one Member: root Mentions after the
 * Conversation read position plus Reply Mentions after the matching Thread read
 * position. Tombstoned Messages never count. This is the executable
 * specification the Worker's derived Conversation read state mirrors.
 */
export function countUnreadConversationMentionsForViewer(
  mentions: readonly MentionReadableMessage[],
  input: ConversationMentionUnreadInput,
): number {
  let count = 0;
  for (const mention of mentions) {
    if (
      isMentionUnread({
        sequence: mention.sequence,
        rootMessageId: mention.rootMessageId,
        deletedAt: mention.deletedAt,
        conversationReadSequence: input.conversationReadSequence,
        threadReadSequence:
          mention.rootMessageId === null
            ? null
            : input.threadReadSequences[mention.rootMessageId],
      })
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Counts unread Reply Mentions in one Thread for a participating Member:
 * Reply Mentions of that root after the Thread read position. Root Mentions
 * belong to the Conversation, not the Thread, so they never count here.
 */
export function countUnreadThreadMentionsForViewer(
  mentions: readonly MentionReadableMessage[],
  input: {
    rootMessageId: string;
    threadReadSequence: number | null | undefined;
  },
): number {
  let count = 0;
  for (const mention of mentions) {
    if (mention.rootMessageId !== input.rootMessageId) {
      continue;
    }
    if (
      isMentionUnread({
        sequence: mention.sequence,
        rootMessageId: mention.rootMessageId,
        deletedAt: mention.deletedAt,
        conversationReadSequence: 0,
        threadReadSequence: input.threadReadSequence,
      })
    ) {
      count += 1;
    }
  }
  return count;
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

/** Read position for a Member who authored a Thread root: the root's sequence. */
export function initialRootParticipantReadSequence(rootSequence: number): number {
  return normalizeSequence(rootSequence);
}

/** Read position for a Member who authored a Reply: their own Reply's sequence. */
export function initialReplyParticipantReadSequence(replySequence: number): number {
  return normalizeSequence(replySequence);
}

/**
 * Read position for a Member made a participant by a mention (ticket 17): the
 * sequence immediately before the mentioning Message, so the mentioning
 * Message and later Replies count as unread. Never below zero.
 */
export function mentionParticipantReadSequence(mentioningSequence: number): number {
  return Math.max(0, normalizeSequence(mentioningSequence) - 1);
}

/** Ordering fields carried by Conversation and Thread read states. */
export interface ReadStateOrder {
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
 * position or unread count. States are ordered by the Thread/Conversation
 * newest sequence and then by the read position; ties accept the incoming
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

/** "0 unread messages", "1 unread message", "2 unread messages" — sidebar accessibility labels. */
export function formatUnreadMessageCount(count: number): string {
  const value = normalizeUnreadCount(count);
  return value === 1 ? "1 unread message" : `${value} unread messages`;
}

/** "0 unread mentions", "1 unread mention", "2 unread mentions" — mention-badge labels. */
export function formatUnreadMentionCount(count: number): string {
  const value = normalizeUnreadCount(count);
  return value === 1 ? "1 unread mention" : `${value} unread mentions`;
}

/** Compact sidebar badge text: "1".."99", or "99+" above 99. */
export function formatUnreadBadgeCount(count: number): string {
  const value = normalizeUnreadCount(count);
  return value > 99 ? "99+" : String(value);
}
