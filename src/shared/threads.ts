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

/** The Thread summary of a root Message that has no Replies yet. */
export function emptyThreadSummary(): ThreadSummary {
  return { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 };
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
 * `version` is required and must be a non-negative integer; after every Reply
 * is deleted a summary can have `replyCount: 0` at a non-zero version.
 */
export function isThreadSummary(value: unknown): value is ThreadSummary {
  if (!isRecord(value)) {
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

/** Query parameter that deep-links a Conversation route to an open Thread root. */
export const THREAD_QUERY_PARAM = "thread";

/**
 * Builds a Conversation route path that opens a Thread root directly, used by
 * Reply Mention links and Thread deep links. Existing query parameters are
 * preserved and the `thread` value is URL-encoded.
 */
export function buildConversationThreadPath(
  conversationPath: string,
  rootMessageId: string,
): string {
  const hashIndex = conversationPath.indexOf("#");
  const withoutHash = hashIndex === -1 ? conversationPath : conversationPath.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : conversationPath.slice(hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  const base = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const existing =
    queryIndex === -1
      ? []
      : withoutHash
          .slice(queryIndex + 1)
          .split("&")
          .filter((pair) => pair.length > 0 && pair.split("=")[0] !== THREAD_QUERY_PARAM);
  existing.push(`${THREAD_QUERY_PARAM}=${encodeURIComponent(rootMessageId)}`);
  return `${base}?${existing.join("&")}${hash}`;
}

/**
 * Parses the Thread root ID from a location search string (`?thread=...` or
 * `thread=...`). Returns null when the parameter is absent, empty, or blank so
 * malformed deep links fall back to the plain Conversation view.
 */
export function parseThreadRootQuery(search: string): string | null {
  const query = search.startsWith("?") ? search.slice(1) : search;
  if (query.length === 0) {
    return null;
  }
  const value = new URLSearchParams(query).get(THREAD_QUERY_PARAM);
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}
