import { afterEach, describe, expect, it, vi } from "vitest";

import { dateText } from "../../src/web/date-text";

const MOMENT = new Date("2026-12-22T15:04:05.000Z");
const TIME = { hour: "numeric", minute: "2-digit" } as const;

describe("dateText", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("writes a date as the browser does", () => {
    const day = { weekday: "long", month: "long", day: "numeric" } as const;

    expect(dateText()(MOMENT)).toBe(MOMENT.toLocaleString());
    expect(dateText(TIME)(MOMENT)).toBe(MOMENT.toLocaleTimeString(undefined, TIME));
    expect(dateText(day)(MOMENT)).toBe(MOMENT.toLocaleDateString(undefined, day));
  });

  it("sets up the browser's formatting once for many dates", () => {
    const setUp = vi.spyOn(Intl, "DateTimeFormat");
    const time = dateText(TIME);

    for (let i = 0; i < 100; i += 1) {
      time(new Date(MOMENT.getTime() + i * 60_000));
    }

    expect(setUp).toHaveBeenCalledTimes(1);
  });

  it("follows the device to another time zone", () => {
    vi.useFakeTimers({ now: MOMENT });
    vi.stubEnv("TZ", "UTC");
    const time = dateText({ hour: "2-digit", hourCycle: "h23" });
    expect(time(MOMENT)).toBe("15");

    vi.stubEnv("TZ", "Asia/Tokyo");
    vi.advanceTimersByTime(60_000);
    expect(time(MOMENT)).toBe("00");
  });
});
