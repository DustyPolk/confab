/** Paging and filter of the Threads view (`/api/threads`). */
import { isInstant, parsePageLimit } from "./page-query";

/**
 * The place of a Thread in the list: the time of its newest live Reply, newest
 * first, and then the ID of its root Message.
 */
export interface ThreadListCursor {
  repliedAt: string;
  rootMessageId: string;
}

export function formatThreadListCursor({ repliedAt, rootMessageId }: ThreadListCursor): string {
  return `${repliedAt}|${rootMessageId}`;
}

export function parseThreadListCursor(raw: string): ThreadListCursor | null {
  const [repliedAt, rootMessageId, ...rest] = raw.split("|");
  return isInstant(repliedAt) &&
    rootMessageId !== undefined &&
    /^\S+$/.test(rootMessageId) &&
    rest.length === 0
    ? { repliedAt, rootMessageId }
    : null;
}

export interface ThreadListQuery {
  before: ThreadListCursor | null;
  limit: number;
  /** Only Threads with unread Replies. */
  unreadOnly: boolean;
}

export type ThreadListQueryResult =
  | { ok: true; values: ThreadListQuery }
  | { ok: false; fields: Partial<Record<"before" | "limit" | "unread", string>> };

export function parseThreadListQuery(raw: {
  before: string | null;
  limit: string | null;
  unread: string | null;
}): ThreadListQueryResult {
  const before = raw.before === null ? null : parseThreadListCursor(raw.before);
  const limit = parsePageLimit(raw.limit);
  const fields: Partial<Record<"before" | "limit" | "unread", string>> = {};
  if (raw.before !== null && before === null) {
    fields.before = "Cursor must be a valid Threads cursor.";
  }
  if (raw.unread !== null && raw.unread !== "true") {
    fields.unread = "The only value is true.";
  }
  if (limit === null) {
    fields.limit = "Limit must be a positive integer.";
  }
  return limit === null || Object.keys(fields).length > 0
    ? { ok: false, fields }
    : { ok: true, values: { before, limit, unreadOnly: raw.unread === "true" } };
}
