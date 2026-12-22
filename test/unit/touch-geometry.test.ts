import { describe, expect, it } from "vitest";

import { edgeScroll, hasHomeButton, heightAboveKeyboard } from "../../src/web/touch-geometry";

describe("heightAboveKeyboard", () => {
  it("reports the visible height while a keyboard covers the page", () => {
    expect(heightAboveKeyboard({ layoutHeight: 580, visibleHeight: 280.4, zoom: 1 })).toBe(280);
  });

  it("ignores browser chrome and pinch zoom", () => {
    expect(heightAboveKeyboard({ layoutHeight: 618, visibleHeight: 580, zoom: 1 })).toBeNull();
    expect(heightAboveKeyboard({ layoutHeight: 580, visibleHeight: 290, zoom: 2 })).toBeNull();
  });
});

describe("edgeScroll", () => {
  it("scrolls only near an edge, and faster closer to it", () => {
    expect(edgeScroll(200, 0, 400)).toBe(0);
    expect(edgeScroll(390, 0, 400)).toBeGreaterThan(edgeScroll(360, 0, 400));
    expect(edgeScroll(360, 0, 400)).toBeGreaterThan(0);
    expect(edgeScroll(10, 0, 400)).toBeLessThan(0);
  });

  it("does not speed up without limit past the edge", () => {
    expect(edgeScroll(900, 0, 400)).toBe(edgeScroll(400, 0, 400));
  });
});

describe("hasHomeButton", () => {
  it("tells an iPhone SE from one with rounded corners, either way up", () => {
    expect(hasHomeButton({ width: 375, height: 667 })).toBe(true);
    expect(hasHomeButton({ width: 667, height: 375 })).toBe(true);
    expect(hasHomeButton({ width: 402, height: 874 })).toBe(false);
    expect(hasHomeButton({ width: 375, height: 812 })).toBe(false);
  });
});
