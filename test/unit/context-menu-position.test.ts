import { describe, expect, it } from "vitest";

import { placeMenu, placeSubmenu } from "../../src/web/context-menu/position";

const viewport = { width: 1000, height: 700 };
const size = { width: 200, height: 300 };

describe("placeMenu", () => {
  it("opens at the pointer when there is room", () => {
    expect(placeMenu({ x: 100, y: 120 }, size, viewport)).toEqual({ left: 100, top: 120 });
  });

  it("flips left when the right edge would overflow", () => {
    expect(placeMenu({ x: 900, y: 120 }, size, viewport).left).toBe(700);
  });

  it("flips up when the bottom edge would overflow", () => {
    expect(placeMenu({ x: 100, y: 600 }, size, viewport).top).toBe(300);
  });

  it("clamps to the margin when neither side fits after flipping", () => {
    const tall = { width: 200, height: 690 };
    const placed = placeMenu({ x: 100, y: 100 }, tall, viewport);
    expect(placed.top).toBe(8);
    const narrow = placeMenu({ x: 5, y: 5 }, size, { width: 390, height: 700 });
    expect(narrow.left).toBe(8);
  });

  it("stays inside a 390px viewport for a pointer near the right edge", () => {
    const placed = placeMenu({ x: 380, y: 400 }, { width: 220, height: 280 }, { width: 390, height: 800 });
    expect(placed.left).toBeGreaterThanOrEqual(8);
    expect(placed.left + 220).toBeLessThanOrEqual(390 - 8);
  });

  it("pins to the margin when the menu is larger than the viewport", () => {
    expect(placeMenu({ x: 50, y: 50 }, { width: 500, height: 900 }, { width: 400, height: 600 })).toEqual({
      left: 8,
      top: 8,
    });
  });
});

describe("placeSubmenu", () => {
  const parent = { left: 100, top: 200, right: 300, bottom: 232 };

  it("opens to the right of the parent item, overlapping its edge slightly", () => {
    const placed = placeSubmenu(parent, { width: 180, height: 120 }, viewport);
    expect(placed.side).toBe("right");
    expect(placed.left).toBe(296);
    expect(placed.top).toBe(195);
  });

  it("flips to the left when there is no room on the right", () => {
    const placed = placeSubmenu(
      { left: 700, top: 200, right: 900, bottom: 232 },
      { width: 180, height: 120 },
      viewport,
    );
    expect(placed.side).toBe("left");
    expect(placed.left).toBe(524);
  });

  it("aligns to the bottom of the parent item when there is no room below", () => {
    const placed = placeSubmenu(
      { left: 100, top: 640, right: 300, bottom: 672 },
      { width: 180, height: 200 },
      viewport,
    );
    expect(placed.top).toBe(477);
  });

  it("stacks below the parent item when neither side has room, keeping the parent visible", () => {
    const narrowParent = { left: 20, top: 100, right: 370, bottom: 132 };
    const placed = placeSubmenu(
      narrowParent,
      { width: 200, height: 100 },
      { width: 390, height: 700 },
    );
    expect(placed.side).toBe("stacked");
    expect(placed.top).toBe(narrowParent.bottom);
    expect(placed.left).toBeGreaterThanOrEqual(8);
    expect(placed.left + 200).toBeLessThanOrEqual(382);
  });

  it("stacks above the parent item when there is no room below either", () => {
    const placed = placeSubmenu(
      { left: 20, top: 640, right: 370, bottom: 672 },
      { width: 200, height: 100 },
      { width: 390, height: 700 },
    );
    expect(placed.side).toBe("stacked");
    expect(placed.top + 100).toBeLessThanOrEqual(640);
  });
});
