import { describe, expect, it } from "vitest";

import { pauseChoices } from "../../src/web/pause-times";

describe("pauseChoices", () => {
  it("offers three lengths, and tomorrow at 9:00 on this device's clock", () => {
    const now = new Date(2026, 11, 31, 23, 30);
    expect(pauseChoices(now).map(({ until }) => until)).toEqual([
      new Date(2027, 0, 1, 0, 0),
      new Date(2027, 0, 1, 0, 30),
      new Date(2027, 0, 1, 1, 30),
      new Date(2027, 0, 1, 9, 0),
    ]);
  });
});
