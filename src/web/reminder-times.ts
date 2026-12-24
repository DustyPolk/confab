/** The times that "Remind me" offers, in the time zone of the device. */
import { REMINDER_MAX_AHEAD_MS } from "../shared/later-list";
import { dateText } from "./date-text";

const MINUTE_MS = 60_000;
const MORNING_HOUR = 9;

export const timeOfDayText = dateText({ hour: "numeric", minute: "2-digit" });
const DAY_AND_TIME: Intl.DateTimeFormatOptions = {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
};
const dayAndTime = dateText(DAY_AND_TIME);
const dayYearAndTime = dateText({ ...DAY_AND_TIME, year: "numeric" });

export interface ReminderChoice {
  id: string;
  label: string;
  at: Date;
}

/** 9:00 on the clock that many days from now, also across a change to or from summer time. */
export function morningIn(days: number, now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, MORNING_HOUR);
}

export function reminderChoices(now: Date): ReminderChoice[] {
  const inHours = (hours: number): Date => new Date(now.getTime() + hours * 60 * MINUTE_MS);
  const tomorrow = morningIn(1, now);
  // From 1 to 7 days on: on a Monday it is the one after.
  const monday = morningIn(((7 - now.getDay()) % 7) + 1, now);
  return [
    { id: "remind-1h", label: "In 1 hour", at: inHours(1) },
    { id: "remind-3h", label: "In 3 hours", at: inHours(3) },
    { id: "remind-tomorrow", label: `Tomorrow at ${timeOfDayText(tomorrow)}`, at: tomorrow },
    { id: "remind-monday", label: `Next Monday at ${timeOfDayText(monday)}`, at: monday },
  ];
}

/** With the year when it isn't this one: almost a year ahead would look like yesterday. */
export function reminderText(at: string, now = new Date()): string {
  const date = new Date(at);
  return (date.getFullYear() === now.getFullYear() ? dayAndTime : dayYearAndTime)(date);
}

/** The value of a `datetime-local` field for a moment. */
export function toLocalInput(date: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The moment that a `datetime-local` field names, or what is wrong with it. */
export function readLocalInput(
  value: string,
  now: Date,
  longest = { ms: REMINDER_MAX_AHEAD_MS, text: "Choose a time within the next year." },
): { ok: true; at: Date } | { ok: false; error: string } {
  const at = new Date(value);
  if (value === "" || Number.isNaN(at.getTime())) {
    return { ok: false, error: "Enter a date and a time." };
  }
  if (at <= now) {
    return { ok: false, error: "Choose a time in the future." };
  }
  if (at.getTime() - now.getTime() > longest.ms) {
    return { ok: false, error: longest.text };
  }
  return { ok: true, at };
}
