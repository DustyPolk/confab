/** Paging and input of the Later list (`/api/later`). */

export const LATER_PAGE_DEFAULT_LIMIT = 50;
export const LATER_PAGE_MAX_LIMIT = 100;

/** The furthest ahead a Reminder can be: a year, also when it has a leap day. */
export const REMINDER_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * The place of an entry in the list. Due entries come first, by the time of
 * their Reminder; the others follow by when they were saved. Both newest first,
 * and then by `messageId`.
 */
export interface LaterCursor {
  due: boolean;
  at: string;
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

export function formatLaterCursor({ due, at, messageId }: LaterCursor): string {
  return `${due ? "due" : "saved"}|${at}|${messageId}`;
}

export function parseLaterCursor(raw: string): LaterCursor | null {
  const [group, at, messageId, ...rest] = raw.split("|");
  return (group === "due" || group === "saved") &&
    isInstant(at) &&
    messageId !== undefined &&
    /^\S+$/.test(messageId) &&
    rest.length === 0
    ? { due: group === "due", at, messageId }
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

export interface SaveForLaterValues {
  /** The entry's old place, to undo a removal. Null for now. */
  savedAt: string | null;
  /** When to remind the Member; null for never, undefined to leave it as it is. */
  remindAt: string | null | undefined;
}

export type SaveForLaterInputResult =
  | { ok: true; values: SaveForLaterValues }
  | { ok: false; fields: Record<string, string> };

/**
 * Checks the body of PUT /api/later/:messageId. `savedAt` is for undo: it puts
 * an entry that was just taken off back in its old place. Whether the time of a
 * Reminder is one that can be set depends on the server's clock.
 */
export function validateSaveForLaterInput(raw: Record<string, unknown>): SaveForLaterInputResult {
  const fields = new Map<string, string>();
  for (const key of Object.keys(raw)) {
    if (key !== "savedAt" && key !== "remindAt") {
      fields.set(key, "Unsupported field.");
    }
  }
  const { savedAt, remindAt } = raw;
  if (savedAt !== undefined && !isInstant(savedAt)) {
    fields.set("savedAt", "The saved time must be an ISO 8601 UTC instant.");
  }
  if (remindAt !== undefined && remindAt !== null && !isInstant(remindAt)) {
    fields.set("remindAt", "The time of a Reminder must be an ISO 8601 UTC instant.");
  }
  return fields.size > 0
    ? { ok: false, fields: Object.fromEntries(fields) }
    : {
        ok: true,
        values: {
          savedAt: isInstant(savedAt) ? savedAt : null,
          remindAt: remindAt === null || isInstant(remindAt) ? remindAt : undefined,
        },
      };
}
