/** The times that "Remind me" offers, in a time zone that changes its clocks. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readLocalInput, reminderChoices, reminderText, toLocalInput } from "../../src/web/reminder-times";

const zone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/New_York";
});
afterAll(() => {
  if (zone === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = zone;
  }
});

const offered = (now: string) =>
  Object.fromEntries(reminderChoices(new Date(now)).map(({ id, at }) => [id, at.toISOString()]));

describe("the times of a Reminder", () => {
  it("are 9:00 on the clock, also when the clocks change overnight", () => {
    // Saturday noon, before the clocks go forward (8 March) and back (1 November 2026).
    expect(offered("2026-03-07T17:00:00.000Z")).toEqual({
      "remind-1h": "2026-03-07T18:00:00.000Z",
      "remind-3h": "2026-03-07T20:00:00.000Z",
      "remind-tomorrow": "2026-03-08T13:00:00.000Z",
      "remind-monday": "2026-03-09T13:00:00.000Z",
    });
    expect(offered("2026-10-31T16:00:00.000Z")).toMatchObject({
      "remind-tomorrow": "2026-11-01T14:00:00.000Z",
      "remind-monday": "2026-11-02T14:00:00.000Z",
    });
  });

  it("say the year when it isn't this one", () => {
    const now = new Date("2026-12-24T12:00:00.000Z");
    expect(reminderText("2026-12-28T14:00:00.000Z", now)).not.toContain("2026");
    expect(reminderText("2027-12-23T14:00:00.000Z", now)).toContain("2027");
  });

  it("name the Monday after today, a week on when today is one", () => {
    expect(offered("2026-12-21T12:00:00.000Z")["remind-monday"]).toBe("2026-12-28T14:00:00.000Z");
    expect(offered("2026-12-22T12:00:00.000Z")["remind-monday"]).toBe("2026-12-28T14:00:00.000Z");
    expect(offered("2026-12-27T12:00:00.000Z")["remind-monday"]).toBe("2026-12-28T14:00:00.000Z");
  });

  it("read a chosen date and time as the device's own", () => {
    const now = new Date("2026-12-23T12:00:00.000Z");
    const read = readLocalInput("2026-12-24T09:30", now);
    expect(read).toEqual({ ok: true, at: new Date("2026-12-24T14:30:00.000Z") });
    expect(toLocalInput(new Date("2026-12-24T14:30:00.000Z"))).toBe("2026-12-24T09:30");
    for (const value of ["", "2026-12-23T07:00", "2025-01-01T09:00", "2028-01-01T09:00"]) {
      expect(readLocalInput(value, now).ok, value).toBe(false);
    }
  });
});
