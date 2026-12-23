/** What `toLocaleString()` shows without options. */
const DATE_AND_TIME: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
};
/** The device may move to another time zone while Confab is open. */
const KEEP_MS = 60_000;

/**
 * Writes dates like `date.toLocaleString(undefined, options)`, but keeps the
 * browser's formatter. Setting one up costs far more than using it, and a list of
 * Messages writes over a hundred dates.
 */
export function dateText(options = DATE_AND_TIME): (date: Date) => string {
  let formatter: Intl.DateTimeFormat | null = null;
  let madeAt = 0;
  return (date) => {
    const now = Date.now();
    if (formatter === null || Math.abs(now - madeAt) >= KEEP_MS) {
      formatter = new Intl.DateTimeFormat(undefined, options);
      madeAt = now;
    }
    return formatter.format(date);
  };
}

const timeOfDay = dateText({ hour: "numeric", minute: "2-digit" });
const dayAndTime = dateText({
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** When something ends: the time, and the day too unless that is today. */
export const endText = (end: Date, now: Date): string =>
  end.toDateString() === now.toDateString() ? timeOfDay(end) : dayAndTime(end);
