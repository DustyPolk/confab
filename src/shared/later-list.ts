/** Paging and input of the Later list (`/api/later`). */

export const LATER_PAGE_DEFAULT_LIMIT = 50;
export const LATER_PAGE_MAX_LIMIT = 100;

/** The place of an entry in the list: newest `savedAt` first, then `messageId`. */
export interface LaterCursor {
  savedAt: string;
  messageId: string;
}

/** Whether `value` is an instant as the server writes it. Entries sort by this text. */
function isInstant(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

export function formatLaterCursor({ savedAt, messageId }: LaterCursor): string {
  return `${savedAt}|${messageId}`;
}

export function parseLaterCursor(raw: string): LaterCursor | null {
  const [savedAt, messageId, ...rest] = raw.split("|");
  return isInstant(savedAt) && messageId !== undefined && /^\S+$/.test(messageId) && rest.length === 0
    ? { savedAt, messageId }
    : null;
}

export type LaterPageQueryResult =
  | { ok: true; values: { before: LaterCursor | null; limit: number } }
  | { ok: false; fields: Partial<Record<"before" | "limit", string>> };

/** Parses `before` and `limit`. A limit over the most is lowered to it. */
export function parseLaterPageQuery(raw: {
  before: string | null;
  limit: string | null;
}): LaterPageQueryResult {
  const before = raw.before === null ? null : parseLaterCursor(raw.before);
  const limit = raw.limit === null ? LATER_PAGE_DEFAULT_LIMIT : Number(raw.limit);
  const fields: Partial<Record<"before" | "limit", string>> = {};
  if (raw.before !== null && before === null) {
    fields.before = "Cursor must be a valid Later list cursor.";
  }
  if ((raw.limit !== null && !/^[1-9]\d*$/.test(raw.limit)) || !Number.isSafeInteger(limit)) {
    fields.limit = "Limit must be a positive integer.";
  }
  return Object.keys(fields).length > 0
    ? { ok: false, fields }
    : { ok: true, values: { before, limit: Math.min(limit, LATER_PAGE_MAX_LIMIT) } };
}

export type SaveForLaterInputResult =
  | { ok: true; values: { savedAt: string | null } }
  | { ok: false; fields: Record<string, string> };

/**
 * Checks the body of PUT /api/later/:messageId. `savedAt` is for undo: it puts
 * an entry that was just taken off back in its old place.
 */
export function validateSaveForLaterInput(raw: Record<string, unknown>): SaveForLaterInputResult {
  const fields = new Map<string, string>();
  for (const key of Object.keys(raw)) {
    if (key !== "savedAt") {
      fields.set(key, "Unsupported field.");
    }
  }
  const { savedAt } = raw;
  if (savedAt !== undefined && !isInstant(savedAt)) {
    fields.set("savedAt", "The saved time must be an ISO 8601 UTC instant.");
  }
  return fields.size > 0
    ? { ok: false, fields: Object.fromEntries(fields) }
    : { ok: true, values: { savedAt: isInstant(savedAt) ? savedAt : null } };
}
