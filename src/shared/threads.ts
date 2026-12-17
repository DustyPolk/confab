/**
 * Pure Thread helpers shared by the Worker, the web client, and unit tests.
 *
 * A Thread is one root Message together with its single-level Replies. Root
 * Messages carry a derived `ThreadSummary` (`replyCount`, `lastReplyAt`,
 * `lastReplyAuthor`, `version`); Replies carry `thread: null`. Because Replies
 * consume the shared per-Conversation sequence, reply and root sequences are
 * not contiguous, and Thread metadata is the authoritative way to render
 * counts and last-reply context.
 *
 * Tombstoned Replies stay in the Thread as readable placeholders but are
 * excluded from `replyCount` and last-reply metadata. A Reply deletion can
 * therefore decrease `replyCount` and move last-reply metadata back to an
 * earlier Reply, so summaries are ordered by their monotonic `version` rather
 * than by reply count.
 */
import type { MessageAuthor, ThreadSummary } from "./api";
import { isAvatar } from "./avatar";

/** The Thread summary of a root Message that has no Replies yet. */
export function emptyThreadSummary(): ThreadSummary {
  return { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MESSAGE_AUTHOR_KEYS = ["avatar", "displayName", "handle", "id"] as const;
const THREAD_SUMMARY_KEYS = ["lastReplyAt", "lastReplyAuthor", "replyCount", "version"] as const;

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const ownKeys = Object.keys(value);
  return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Narrows an unknown value to a MessageAuthor reference (exact keys, never email-bearing). */
export function isMessageAuthorReference(value: unknown): value is MessageAuthor {
  if (!isRecord(value) || !hasExactKeys(value, MESSAGE_AUTHOR_KEYS) || !isAvatar(value.avatar)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.handle === "string" &&
    value.handle.length > 0 &&
    typeof value.displayName === "string" &&
    value.displayName.length > 0
  );
}

/**
 * Validates a Thread summary shape used on root Messages and realtime
 * payloads. A zero reply count must carry no last-reply metadata, while a
 * positive count must carry both the timestamp and the email-free author.
 * `version` is required and must be a non-negative integer; after every Reply
 * is deleted a summary can have `replyCount: 0` at a non-zero version.
 */
export function isThreadSummary(value: unknown): value is ThreadSummary {
  if (!isRecord(value) || !hasExactKeys(value, THREAD_SUMMARY_KEYS)) {
    return false;
  }
  const { replyCount, lastReplyAt, lastReplyAuthor, version } = value;
  if (typeof replyCount !== "number" || !Number.isInteger(replyCount) || replyCount < 0) {
    return false;
  }
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    return false;
  }
  if (replyCount === 0) {
    return lastReplyAt === null && lastReplyAuthor === null;
  }
  return typeof lastReplyAt === "string" && isMessageAuthorReference(lastReplyAuthor);
}

/**
 * Merges two Thread summaries by their monotonic `version`. Every Reply
 * creation and deletion increments the version, so the higher version is
 * always the newer authoritative state: a stale fetch snapshot, a duplicate
 * event, or a late HTTP response can never regress a root's Thread metadata
 * even when a Reply deletion lowers `replyCount`. When versions tie the
 * incoming summary wins, which keeps reconciliation deterministic and
 * idempotent. Returning `null` only when both inputs are `null` preserves the
 * `thread: null` shape for Replies.
 *
 * Later tickets that change Thread metadata (for example mention-based Thread
 * participation or unread Reply counts) must advance the same version whenever
 * the summary changes so this ordering stays sound.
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
  return incoming.version >= existing.version ? incoming : existing;
}

/** "0 replies", "1 reply", "2 replies" — shared by root metadata and Thread headers. */
export function formatThreadReplyCount(replyCount: number): string {
  const count = Number.isFinite(replyCount) && replyCount > 0 ? Math.floor(replyCount) : 0;
  return count === 1 ? "1 reply" : `${count} replies`;
}
