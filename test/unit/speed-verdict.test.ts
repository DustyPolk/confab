import { describe, expect, it } from "vitest";

import { failures, median } from "../browser/speed/verdict";

describe("speed check verdict", () => {
  it("takes the middle sample, or the mean of the two middle ones", () => {
    expect(median([90, 10, 20])).toBe(20);
    expect(median([40, 10, 20, 30])).toBe(25);
  });

  it("accepts a result up to the limit plus its allowance", () => {
    expect(failures([{ name: "Send", unit: "ms", result: 12, limit: 10, allowance: 2 }])).toEqual([]);
  });

  it("names the journey, the limit, and the result of everything over", () => {
    expect(
      failures([
        { name: "Switch, slow phone", unit: "ms", result: 512.34, limit: 420, allowance: 60 },
        { name: "Typing, laptop", unit: "ms", result: 9, limit: 10, allowance: 5 },
        { name: "Requests to reopen", unit: "requests", result: 6, limit: 5, allowance: 0 },
      ]),
    ).toEqual([
      "Switch, slow phone: 512.3 ms, over the limit of 420 ms (allowance 60 ms)",
      "Requests to reopen: 6 requests, over the limit of 5 requests",
    ]);
  });

  it("fails a measurement that produced no number", () => {
    expect(failures([{ name: "Send", unit: "ms", result: Number.NaN, limit: 10, allowance: 2 }])).toEqual([
      "Send: no result, limit 10 ms",
    ]);
  });

  it("fails a count under its limit, so the limit is lowered with it", () => {
    expect(failures([{ name: "Requests to reopen", unit: "requests", result: 4, limit: 5, allowance: 0 }])).toEqual([
      "Requests to reopen: 4 requests, better than the limit of 5 requests. Lower the limit to 4.",
    ]);
  });
});
