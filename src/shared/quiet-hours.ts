/**
 * Quiet hours and Pause: when Confab doesn't alert a Member. Both belong to the
 * Member, on every device, and are private to them. The server asks
 * `alertsOffUntil` before a push, and the app before a desktop notification or
 * a sound. Unread marks don't depend on it, and a Reminder alerts anyway.
 */
import type { AlertSettings, QuietHours } from "./api";
import { isInstant } from "./page-query";

/** The furthest ahead a Pause can end. */
export const PAUSE_MAX_AHEAD_MS = 31 * 24 * 60 * 60 * 1000;

export const NO_ALERT_SETTINGS: AlertSettings = {
  quietHours: null,
  pausedUntil: null,
  alertsOnUntil: null,
};

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const TIME_OF_DAY = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
/** A name such as "Europe/Paris". An offset such as "+02:00" would not follow summer time. */
const TIME_ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;

/** Making one is slow, so each time zone keeps its own. Null for one this runtime doesn't know. */
const formats = new Map<string, Intl.DateTimeFormat | null>();
const MAX_FORMATS = 600;

function formatOf(timeZone: string): Intl.DateTimeFormat | null {
  const known = formats.get(timeZone);
  if (known !== undefined) {
    return known;
  }
  let format: Intl.DateTimeFormat | null = null;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    // Not a time zone here.
  }
  if (formats.size >= MAX_FORMATS) {
    formats.clear();
  }
  formats.set(timeZone, format);
  return format;
}

export const isTimeZone = (value: unknown): value is string =>
  typeof value === "string" && TIME_ZONE_NAME.test(value) && formatOf(value) !== null;

/** What the clocks show at this moment, written as if it were UTC. */
function wallClock(format: Intl.DateTimeFormat, atMs: number): number {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
  for (const { type, value } of format.formatToParts(atMs)) {
    parts[type] = Number(value);
  }
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
}

/**
 * The moment the clocks show `wall`. When summer time makes them show it twice,
 * the first one; when they skip it, as much later as they skip.
 */
function momentOf(format: Intl.DateTimeFormat, wall: number): number {
  const offsetAt = (atMs: number): number => wallClock(format, atMs) - atMs;
  const before = offsetAt(wall - DAY_MS);
  const after = offsetAt(wall + DAY_MS);
  const first = wall - before;
  if (before === after || offsetAt(first) === before) {
    return first;
  }
  const second = wall - after;
  return offsetAt(second) === after ? second : first;
}

function timeOfDayMs(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours! * 60 + minutes!) * MINUTE_MS;
}

/** When the Quiet hours that last at this moment end, or null outside them. */
function quietUntil({ start, end, days, timeZone }: QuietHours, atMs: number): number | null {
  const format = formatOf(timeZone);
  if (format === null) {
    // Better an alert too many than none ever again.
    return null;
  }
  const startMs = timeOfDayMs(start);
  const endMs = timeOfDayMs(end) + (end <= start ? DAY_MS : 0);
  const today = Math.floor(wallClock(format, atMs) / DAY_MS) * DAY_MS;
  // Hours past midnight belong to the day they start on, which may be yesterday.
  for (const day of [today - DAY_MS, today]) {
    if (days.includes(new Date(day).getUTCDay())) {
      const until = momentOf(format, day + endMs);
      if (momentOf(format, day + startMs) <= atMs && atMs < until) {
        return until;
      }
    }
  }
  return null;
}

/**
 * Are alerts off at this moment? Null when they are on, or else the moment they
 * come back, counting a Pause and Quiet hours that follow on each other.
 */
export function alertsOffUntil(settings: AlertSettings, nowMs: number): number | null {
  const { quietHours } = settings;
  const pausedUntil = settings.pausedUntil === null ? 0 : Date.parse(settings.pausedUntil);
  const onUntil = settings.alertsOnUntil === null ? 0 : Date.parse(settings.alertsOnUntil);
  let at = nowMs;
  if (pausedUntil > at) {
    at = pausedUntil;
  }
  if (quietHours !== null && at >= onUntil) {
    // Twice, because one day's hours can run into those of the next when the clocks change.
    for (let round = 0; round < 2; round += 1) {
      at = quietUntil(quietHours, at) ?? at;
    }
  }
  return at > nowMs ? at : null;
}

export type QuietHoursInputResult =
  | { ok: true; values: QuietHours }
  | { ok: false; fields: Record<string, string> };

/** Checks the body of PUT /api/auth/me/quiet-hours. */
export function validateQuietHoursInput(raw: Record<string, unknown>): QuietHoursInputResult {
  const fields = new Map<string, string>();
  for (const key of Object.keys(raw)) {
    if (key !== "start" && key !== "end" && key !== "days" && key !== "timeZone") {
      fields.set(key, "Unsupported field.");
    }
  }
  const { start, end, days, timeZone } = raw;
  for (const [key, value] of [["start", start], ["end", end]] as const) {
    if (typeof value !== "string" || !TIME_OF_DAY.test(value)) {
      fields.set(key, "Enter a time from 00:00 to 23:59.");
    }
  }
  if (!fields.has("start") && !fields.has("end") && start === end) {
    fields.set("end", "The end must differ from the start.");
  }
  if (!isDays(days)) {
    fields.set("days", "Choose at least one day.");
  }
  if (!isTimeZone(timeZone)) {
    fields.set("timeZone", "Confab doesn't know this time zone.");
  }
  return fields.size > 0
    ? { ok: false, fields: Object.fromEntries(fields) }
    : {
        ok: true,
        values: {
          start: start as string,
          end: end as string,
          days: [...(days as number[])].sort((a, b) => a - b),
          timeZone: timeZone as string,
        },
      };
}

/** Days of the week, 0 for Sunday, each at most once. */
const isDays = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  new Set(value).size === value.length &&
  value.every((day) => Number.isInteger(day) && day >= 0 && day <= 6);

const isInstantOrNull = (value: unknown): boolean => value === null || isInstant(value);

/** Strict check for realtime frames. A time zone that only the server knows is no error. */
export function isAlertSettings(value: unknown): value is AlertSettings {
  if (typeof value !== "object" || value === null || Object.keys(value).length !== 3) {
    return false;
  }
  const { quietHours, pausedUntil, alertsOnUntil } = value as Record<string, unknown>;
  if (!isInstantOrNull(pausedUntil) || !isInstantOrNull(alertsOnUntil)) {
    return false;
  }
  if (quietHours === null) {
    return true;
  }
  if (typeof quietHours !== "object" || Object.keys(quietHours as object).length !== 4) {
    return false;
  }
  const { start, end, days, timeZone } = quietHours as Record<string, unknown>;
  return (
    typeof start === "string" &&
    TIME_OF_DAY.test(start) &&
    typeof end === "string" &&
    TIME_OF_DAY.test(end) &&
    start !== end &&
    isDays(days) &&
    typeof timeZone === "string" &&
    TIME_ZONE_NAME.test(timeZone)
  );
}
