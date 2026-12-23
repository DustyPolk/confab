import { describe, expect, it } from "vitest";
import type { AlertSettings, QuietHours } from "../../src/shared/api";
import {
  NO_ALERT_SETTINGS,
  alertsOffUntil,
  isAlertSettings,
  isTimeZone,
  validateQuietHoursInput,
} from "../../src/shared/quiet-hours";

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const hours = (over: Partial<QuietHours> = {}): QuietHours => ({
  start: "22:00",
  end: "07:00",
  days: EVERY_DAY,
  timeZone: "UTC",
  ...over,
});
const settings = (over: Partial<AlertSettings>): AlertSettings => ({ ...NO_ALERT_SETTINGS, ...over });

function offUntil(alertSettings: AlertSettings, at: string): string | null {
  const until = alertsOffUntil(alertSettings, Date.parse(at));
  return until === null ? null : new Date(until).toISOString().replace(":00.000Z", "Z");
}
const quietUntil = (over: Partial<QuietHours>, at: string): string | null =>
  offUntil(settings({ quietHours: hours(over) }), at);

describe("alertsOffUntil", () => {
  it("is null without Quiet hours or a Pause", () => {
    expect(offUntil(NO_ALERT_SETTINGS, "2026-06-10T03:00:00Z")).toBeNull();
  });

  it("covers hours within one day, with the start and without the end", () => {
    const lunch = { start: "12:00", end: "13:30" };
    expect(quietUntil(lunch, "2026-06-10T11:59:59Z")).toBeNull();
    expect(quietUntil(lunch, "2026-06-10T12:00:00Z")).toBe("2026-06-10T13:30Z");
    expect(quietUntil(lunch, "2026-06-10T13:29:59Z")).toBe("2026-06-10T13:30Z");
    expect(quietUntil(lunch, "2026-06-10T13:30:00Z")).toBeNull();
  });

  it("covers hours past midnight, before and after it", () => {
    expect(quietUntil({}, "2026-06-10T21:59:00Z")).toBeNull();
    expect(quietUntil({}, "2026-06-10T23:00:00Z")).toBe("2026-06-11T07:00Z");
    expect(quietUntil({}, "2026-06-11T06:59:00Z")).toBe("2026-06-11T07:00Z");
    expect(quietUntil({}, "2026-06-11T07:00:00Z")).toBeNull();
  });

  it("ends at midnight when the end is 00:00", () => {
    expect(quietUntil({ end: "00:00" }, "2026-06-10T23:00:00Z")).toBe("2026-06-11T00:00Z");
    expect(quietUntil({ end: "00:00" }, "2026-06-11T00:00:00Z")).toBeNull();
  });

  it("gives hours past midnight to the day they start on", () => {
    // 2026-06-12 is a Friday.
    const friday = { days: [5] };
    expect(quietUntil(friday, "2026-06-12T03:00:00Z")).toBeNull();
    expect(quietUntil(friday, "2026-06-12T23:00:00Z")).toBe("2026-06-13T07:00Z");
    expect(quietUntil(friday, "2026-06-13T03:00:00Z")).toBe("2026-06-13T07:00Z");
    expect(quietUntil(friday, "2026-06-13T23:00:00Z")).toBeNull();
  });

  it("follows zones behind and ahead of UTC, and picks the day there", () => {
    const newYork = { timeZone: "America/New_York", days: [5] };
    expect(quietUntil(newYork, "2026-06-13T01:59:00Z")).toBeNull();
    expect(quietUntil(newYork, "2026-06-13T02:00:00Z")).toBe("2026-06-13T11:00Z");
    const kolkata = { timeZone: "Asia/Kolkata", days: [5] };
    expect(quietUntil(kolkata, "2026-06-12T16:30:00Z")).toBe("2026-06-13T01:30Z");
    const kiritimati = { timeZone: "Pacific/Kiritimati", days: [5] };
    expect(quietUntil(kiritimati, "2026-06-12T08:00:00Z")).toBe("2026-06-12T17:00Z");
  });

  it("follows the change to summer time and back", () => {
    const berlin = { timeZone: "Europe/Berlin" };
    // 02:00 becomes 03:00 on 2026-03-29, and 03:00 becomes 02:00 on 2026-10-25.
    expect(quietUntil(berlin, "2026-03-28T21:00:00Z")).toBe("2026-03-29T05:00Z");
    expect(quietUntil(berlin, "2026-10-24T20:00:00Z")).toBe("2026-10-25T06:00Z");
  });

  it("copes with a time that the clocks skip or show twice", () => {
    const night = { timeZone: "Europe/Berlin", start: "02:10", end: "02:40" };
    expect(quietUntil(night, "2026-03-29T01:05:00Z")).toBeNull();
    expect(quietUntil(night, "2026-03-29T01:10:00Z")).toBe("2026-03-29T01:40Z");
    expect(quietUntil(night, "2026-10-25T00:15:00Z")).toBe("2026-10-25T00:40Z");
    expect(quietUntil(night, "2026-10-25T01:15:00Z")).toBeNull();
  });

  it("holds a Pause until its end", () => {
    const paused = settings({ pausedUntil: "2026-06-10T13:00:00.000Z" });
    expect(offUntil(paused, "2026-06-10T12:00:00Z")).toBe("2026-06-10T13:00Z");
    expect(offUntil(paused, "2026-06-10T13:00:00Z")).toBeNull();
  });

  it("goes on to the end of Quiet hours that a Pause runs into", () => {
    const both = settings({ quietHours: hours(), pausedUntil: "2026-06-10T23:00:00.000Z" });
    expect(offUntil(both, "2026-06-10T20:00:00Z")).toBe("2026-06-11T07:00Z");
  });

  it("leaves Quiet hours out until the Member's choice ends, but not a Pause", () => {
    const on = settings({ quietHours: hours(), alertsOnUntil: "2026-06-11T07:00:00.000Z" });
    expect(offUntil(on, "2026-06-10T23:00:00Z")).toBeNull();
    expect(offUntil(on, "2026-06-11T23:00:00Z")).toBe("2026-06-12T07:00Z");
    expect(offUntil({ ...on, pausedUntil: "2026-06-11T01:00:00.000Z" }, "2026-06-10T23:00:00Z")).toBe(
      "2026-06-11T01:00Z",
    );
  });

  it("alerts when this runtime doesn't know the time zone", () => {
    expect(quietUntil({ timeZone: "Mars/Olympus" }, "2026-06-10T23:00:00Z")).toBeNull();
  });
});

describe("validateQuietHoursInput", () => {
  it("accepts good ones, with the days in order", () => {
    expect(validateQuietHoursInput({ ...hours({ days: [5, 1], timeZone: "Europe/Paris" }) })).toEqual({
      ok: true,
      values: hours({ days: [1, 5], timeZone: "Europe/Paris" }),
    });
  });

  it.each([
    ["end", { start: "08:00", end: "08:00" }],
    ["start", { start: "24:00" }],
    ["start", { start: "8:00" }],
    ["end", { end: 7 }],
    ["days", { days: [] }],
    ["days", { days: [7] }],
    ["days", { days: [1, 1] }],
    ["days", { days: "1" }],
    ["timeZone", { timeZone: "Mars/Olympus" }],
    ["timeZone", { timeZone: "+02:00" }],
    ["timeZone", { timeZone: "" }],
    ["extra", { extra: 1 }],
  ])("refuses a bad %s: %j", (field, over) => {
    const result = validateQuietHoursInput({ ...hours(), ...over });
    expect(result.ok ? [] : Object.keys(result.fields)).toEqual([field]);
  });
});

describe("isAlertSettings", () => {
  it("accepts what the server sends, and nothing else", () => {
    expect(isAlertSettings(NO_ALERT_SETTINGS)).toBe(true);
    expect(isAlertSettings(settings({ quietHours: hours() }))).toBe(true);
    expect(isAlertSettings(settings({ pausedUntil: "soon" }))).toBe(false);
    expect(isAlertSettings({ ...NO_ALERT_SETTINGS, extra: 1 })).toBe(false);
    expect(isAlertSettings(settings({ quietHours: hours({ days: [] }) }))).toBe(false);
    expect(isAlertSettings(null)).toBe(false);
  });
});

describe("isTimeZone", () => {
  it("knows names only", () => {
    expect(isTimeZone("Australia/Lord_Howe")).toBe(true);
    expect(isTimeZone("UTC")).toBe(true);
    expect(isTimeZone("Nowhere")).toBe(false);
    expect(isTimeZone(5)).toBe(false);
  });
});
