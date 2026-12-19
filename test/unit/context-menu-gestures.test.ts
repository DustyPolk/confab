import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  carryRestoreFocus,
  createLongPress,
  isContextMenuKey,
  selectionOverlapAtDecision,
  shouldKeepNativeMenu,
} from "../../src/web/context-menu/gestures";

describe("shouldKeepNativeMenu", () => {
  const base = { shiftKey: false, editableTarget: false, selectionOverlapsTarget: false };

  it("shows our menu for a plain right click", () => {
    expect(shouldKeepNativeMenu(base)).toBe(false);
  });

  it("keeps the native menu for editable fields, text selections, and Shift+right-click", () => {
    expect(shouldKeepNativeMenu({ ...base, editableTarget: true })).toBe(true);
    expect(shouldKeepNativeMenu({ ...base, selectionOverlapsTarget: true })).toBe(true);
    expect(shouldKeepNativeMenu({ ...base, shiftKey: true })).toBe(true);
  });
});

describe("selectionOverlapAtDecision", () => {
  const base = { shiftKey: false, editableTarget: false };
  const keepsNative = (input: { atPress: boolean | null; now: boolean }) =>
    shouldKeepNativeMenu({ ...base, selectionOverlapsTarget: selectionOverlapAtDecision(input) });

  it("opens our menu when Safari selects the word between button-down and contextmenu", () => {
    expect(keepsNative({ atPress: false, now: true })).toBe(false);
  });

  it("keeps the native menu for a selection that existed when the button went down", () => {
    expect(keepsNative({ atPress: true, now: true })).toBe(true);
  });

  it("keeps the order where the selection never changes (Chrome)", () => {
    expect(keepsNative({ atPress: false, now: false })).toBe(false);
    expect(keepsNative({ atPress: true, now: true })).toBe(true);
  });

  it("ignores a selection that was cleared by the press itself", () => {
    expect(keepsNative({ atPress: true, now: false })).toBe(true);
  });

  it("reads the live selection when no press was recorded (keyboard-opened menu)", () => {
    expect(keepsNative({ atPress: null, now: true })).toBe(true);
    expect(keepsNative({ atPress: null, now: false })).toBe(false);
  });
});

describe("carryRestoreFocus", () => {
  const usable = (target: string): boolean => target !== "menu-item";

  it("keeps the original trigger when the new one is a menu item that will unmount", () => {
    expect(carryRestoreFocus("row", "menu-item", usable)).toBe("row");
  });

  it("keeps the original trigger when the new request has none", () => {
    expect(carryRestoreFocus("row", null, usable)).toBe("row");
  });

  it("prefers a usable new trigger and takes the request as-is when nothing was open", () => {
    expect(carryRestoreFocus("row", "other-row", usable)).toBe("other-row");
    expect(carryRestoreFocus(null, "menu-item", usable)).toBe("menu-item");
    expect(carryRestoreFocus<string>(null, null, usable)).toBeNull();
  });
});

describe("isContextMenuKey", () => {
  it("accepts the ContextMenu key and Shift+F10 only", () => {
    expect(isContextMenuKey({ key: "ContextMenu", shiftKey: false })).toBe(true);
    expect(isContextMenuKey({ key: "F10", shiftKey: true })).toBe(true);
    expect(isContextMenuKey({ key: "F10", shiftKey: false })).toBe(false);
    expect(isContextMenuKey({ key: "a", shiftKey: true })).toBe(false);
  });
});

describe("createLongPress", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires after the delay at the press origin", () => {
    const onTrigger = vi.fn();
    const press = createLongPress({ onTrigger });
    press.start({ x: 10, y: 20 });
    vi.advanceTimersByTime(499);
    expect(onTrigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTrigger).toHaveBeenCalledWith({ x: 10, y: 20 });
    expect(press.end()).toBe(true);
  });

  it("is cancelled by movement past the tolerance but not by a small wobble", () => {
    const onTrigger = vi.fn();
    const press = createLongPress({ onTrigger });
    press.start({ x: 0, y: 0 });
    press.move({ x: 4, y: 3 });
    vi.advanceTimersByTime(500);
    expect(onTrigger).toHaveBeenCalledTimes(1);

    press.end();
    press.start({ x: 0, y: 0 });
    press.move({ x: 30, y: 0 });
    vi.advanceTimersByTime(600);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("is cancelled by lifting the finger before the delay and reports not fired", () => {
    const onTrigger = vi.fn();
    const press = createLongPress({ onTrigger });
    press.start({ x: 0, y: 0 });
    vi.advanceTimersByTime(300);
    expect(press.end()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(onTrigger).not.toHaveBeenCalled();
  });
});
