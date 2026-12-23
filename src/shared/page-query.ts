/** What the paged lists (`/api/later`, `/api/threads`) read from a query string alike. */

export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAX_LIMIT = 100;

/** Whether `value` is an instant as the server writes it. Lists sort by this text. */
export function isInstant(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

/** The page size a query asks for, or null when it is not one. One over the most is lowered to it. */
export function parsePageLimit(raw: string | null): number | null {
  if (raw === null) {
    return PAGE_DEFAULT_LIMIT;
  }
  const limit = Number(raw);
  return /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(limit)
    ? Math.min(limit, PAGE_MAX_LIMIT)
    : null;
}
