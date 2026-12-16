/**
 * Pure Message pagination and idempotency helpers shared by the Worker, the
 * web client, and unit tests. Main timelines are paged newest-first by the
 * stable per-Conversation sequence cursor; older pages are requested with
 * `before=<cursor>`.
 */

export const MESSAGE_PAGE_DEFAULT_LIMIT = 50;
export const MESSAGE_PAGE_MAX_LIMIT = 100;

const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;

function parsePositiveSafeInteger(raw: string): number | null {
  if (!POSITIVE_INTEGER_PATTERN.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** Formats a Message sequence as the opaque cursor returned to clients. */
export function formatSequenceCursor(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new RangeError("A sequence cursor must be a positive safe integer.");
  }
  return String(sequence);
}

/** Parses a sequence cursor, returning null for malformed or non-positive values. */
export function parseSequenceCursor(raw: string): number | null {
  return parsePositiveSafeInteger(raw);
}

export interface MessagePageQueryInput {
  before?: string | null;
  limit?: string | null;
}

export type MessagePageQueryField = "before" | "limit";
export type MessagePageQueryErrors = Partial<Record<MessagePageQueryField, string>>;

export type MessagePageQueryResult =
  | { ok: true; values: { before: number | null; limit: number } }
  | { ok: false; fields: MessagePageQueryErrors };

/**
 * Parses `before` (sequence cursor) and `limit` query parameters for a
 * newest-first Message page. Limits default to 50 and are capped at 100;
 * malformed or non-positive values are rejected with field errors.
 */
export function parseMessagePageQuery(input: MessagePageQueryInput): MessagePageQueryResult {
  const fields: MessagePageQueryErrors = {};
  let before: number | null = null;
  let limit = MESSAGE_PAGE_DEFAULT_LIMIT;

  if (input.before !== undefined && input.before !== null) {
    const parsedBefore = parseSequenceCursor(input.before);
    if (parsedBefore === null) {
      fields.before = "Cursor must be a positive sequence number.";
    } else {
      before = parsedBefore;
    }
  }

  if (input.limit !== undefined && input.limit !== null) {
    const parsedLimit = parsePositiveSafeInteger(input.limit);
    if (parsedLimit === null) {
      fields.limit = "Limit must be a positive integer.";
    } else {
      limit = Math.min(parsedLimit, MESSAGE_PAGE_MAX_LIMIT);
    }
  }

  if (Object.keys(fields).length > 0) {
    return { ok: false, fields };
  }
  return { ok: true, values: { before, limit } };
}

export interface SequenceOrdered {
  sequence: number;
}

export interface SequencePage<T extends SequenceOrdered> {
  items: T[];
  /** Cursor for the next older page, or null when this is the last page. */
  nextCursor: string | null;
}

/**
 * Slices rows ordered newest-first (descending sequence) into one page. The
 * caller fetches `limit + 1` rows as a lookahead; the extra row only signals
 * that older Messages exist and is never returned. The cursor is the sequence
 * of the oldest returned Message, so the next page starts strictly before it
 * with no gaps or duplicates even when non-root Messages occupy other
 * sequences.
 */
export function paginateBySequence<T extends SequenceOrdered>(
  rowsNewestFirst: readonly T[],
  limit: number,
): SequencePage<T> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("A Message page limit must be a positive integer.");
  }
  const items = rowsNewestFirst.slice(0, limit);
  const last = items[items.length - 1];
  const hasMore = rowsNewestFirst.length > limit;
  return {
    items,
    nextCursor: hasMore && last !== undefined ? formatSequenceCursor(last.sequence) : null,
  };
}

export interface MessageReplayPayload {
  conversationId: string;
  body: string;
  rootMessageId: string | null;
  /**
   * Ordered Attachment IDs claimed by the send. Attachment order is part of
   * the Message's displayed payload, so a retry must reference the exact same
   * ordered list to count as a compatible replay.
   */
  attachmentIds: readonly string[];
}

/**
 * Whether a retried send with the same author and client key is compatible
 * with the Message already stored for that key. A different Conversation,
 * body, thread root, or Attachment list is a conflicting reuse rather than a
 * replay.
 */
export function isCompatibleMessageReplay(
  existing: MessageReplayPayload,
  request: MessageReplayPayload,
): boolean {
  if (
    existing.conversationId !== request.conversationId ||
    existing.body !== request.body ||
    existing.rootMessageId !== request.rootMessageId ||
    existing.attachmentIds.length !== request.attachmentIds.length
  ) {
    return false;
  }
  return existing.attachmentIds.every((id, index) => id === request.attachmentIds[index]);
}

/**
 * Generates the client-side idempotency key for one send attempt. Retries of
 * that attempt must reuse the same key.
 */
export function createClientMessageId(): string {
  return crypto.randomUUID();
}
