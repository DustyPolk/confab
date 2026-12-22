/** Touch and on-screen keyboard arithmetic; no DOM, so it stays unit-testable. */

/** A smaller difference is browser chrome, not an on-screen keyboard. */
const KEYBOARD_MIN_HEIGHT = 120;

/** The height left above an open on-screen keyboard, or null when none is open. */
export function heightAboveKeyboard(input: {
  layoutHeight: number;
  visibleHeight: number;
  /** Pinch zoom also shrinks the visible area, and must not resize the page. */
  zoom: number;
}): number | null {
  if (Math.abs(input.zoom - 1) > 0.01) {
    return null;
  }
  return input.layoutHeight - input.visibleHeight >= KEYBOARD_MIN_HEIGHT
    ? Math.round(input.visibleHeight)
    : null;
}

/** An iPhone with a home button has a 16:9 display with square corners. */
export function hasHomeButton(screen: { width: number; height: number }): boolean {
  const ratio = Math.max(screen.width, screen.height) / Math.min(screen.width, screen.height);
  return Math.abs(ratio - 16 / 9) < 0.01;
}

/** How close to an edge the finger must be before the board scrolls, in CSS pixels. */
const EDGE = 56;
const MAX_SCROLL_PER_FRAME = 14;

/** Scroll distance for one frame: none in the middle, faster toward each edge. */
export function edgeScroll(position: number, start: number, end: number): number {
  const before = start + EDGE - position;
  const after = position - (end - EDGE);
  if (before > 0) {
    return -Math.ceil((Math.min(before, EDGE) / EDGE) * MAX_SCROLL_PER_FRAME);
  }
  return after > 0 ? Math.ceil((Math.min(after, EDGE) / EDGE) * MAX_SCROLL_PER_FRAME) : 0;
}
