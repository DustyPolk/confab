/**
 * Pure Thread helpers shared by the Worker, the web client, and unit tests.
 *
 * A Thread is one root Message together with its single-level Replies. Root
 * Messages carry a derived `ThreadSummary` (`replyCount`, `lastReplyAt`,
 * `lastReplyAuthor`); Replies carry `thread: null`. Because Replies consume the
 * shared per-Conversation sequence, reply and root sequences are not
 * contiguous, and Thread metadata is the authoritative way to render counts
 * and last-reply context.
 */
import type { MessageAuthor, ThreadSummary } from "./api";

/** The Thread summary of a root Message that has no Replies yet. */
export function emptyThreadSummary(): ThreadSummary {
  return { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Narrows an unknown value to a MessageAuthor reference (never email-bearing). */
export function isMessageAuthorReference(value: unknown): value is MessageAuthor {
  if (!isRecord(value) || !isRecord(value.avatar)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.handle === "string" &&
    typeof value.displayName === "string" &&
    typeof value.avatar.initials === "string" &&
    typeof value.avatar.color === "string"
  );
}

/**
 * Validates a Thread summary shape used on root Messages and realtime
 * payloads. A zero reply count must carry no last-reply metadata, while a
 * positive count must carry both the timestamp and the email-free author.
 */
export function isThreadSummary(value: unknown): value is ThreadSummary {
  if (!isRecord(value)) {
    return false;
  }
  const { replyCount, lastReplyAt, lastReplyAuthor } = value;
  if (typeof replyCount !== "number" || !Number.isInteger(replyCount) || replyCount < 0) {
    return false;
  }
  if (replyCount === 0) {
    return lastReplyAt === null && lastReplyAuthor === null;
  }
  return typeof lastReplyAt === "string" && isMessageAuthorReference(lastReplyAuthor);
}

function timestampMs(iso: string | null): number {
  if (iso === null) {
    return Number.NEGATIVE_INFINITY;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * Merges two Thread summaries monotonically. Reply counts only increase as
 * Replies are added, so the summary with the larger count wins; a stale fetch
 * snapshot or duplicate event can therefore never regress live metadata. When
 * counts tie, the later `lastReplyAt` wins, and an exact tie keeps the incoming
 * summary. Returning `null` only when both inputs are `null` preserves the
 * `thread: null` shape for Replies.
 *
 * Ticket 12's Tombstones retain Reply rows (and therefore count monotonically);
 * if a later ticket changes reply counts to decrease (for example excluding
 * Tombstoned Replies), it must replace this monotonic rule with an explicit
 * versioned merge.
 */
export function mergeThreadSummaries(
  existing: ThreadSummary | null,
  incoming: ThreadSummary | null,
): ThreadSummary | null {
  if (existing === null) {
    return incoming;
  }
  if (incoming === null) {
    return existing;
  }
  if (incoming.replyCount > existing.replyCount) {
    return incoming;
  }
  if (incoming.replyCount < existing.replyCount) {
    return existing;
  }
  return timestampMs(incoming.lastReplyAt) >= timestampMs(existing.lastReplyAt)
    ? incoming
    : existing;
}

/** "0 replies", "1 reply", "2 replies" — shared by root metadata and Thread headers. */
export function formatThreadReplyCount(replyCount: number): string {
  const count = Number.isFinite(replyCount) && replyCount > 0 ? Math.floor(replyCount) : 0;
  return count === 1 ? "1 reply" : `${count} replies`;
}
