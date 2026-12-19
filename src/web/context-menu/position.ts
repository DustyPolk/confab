export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Placement {
  left: number;
  top: number;
}

export const VIEWPORT_MARGIN = 8;
const SUBMENU_OVERLAP = 4;
const SUBMENU_VERTICAL_INSET = 5;

/** Keeps `[start, start + length]` inside `[margin, viewport - margin]`, pinning to the margin when it cannot fit. */
function clamp(start: number, length: number, viewport: number, margin: number): number {
  const max = viewport - margin - length;
  return Math.max(margin, Math.min(start, max));
}

/**
 * Places a menu at the pointer. When the menu would overflow the right or
 * bottom edge it flips to open leftward or upward from the pointer, then is
 * clamped so it never leaves the viewport (and pins to the margin when the
 * viewport is smaller than the menu).
 */
export function placeMenu(
  anchor: { x: number; y: number },
  size: Size,
  viewport: Size,
  margin: number = VIEWPORT_MARGIN,
): Placement {
  const overflowsRight = anchor.x + size.width + margin > viewport.width;
  const overflowsBottom = anchor.y + size.height + margin > viewport.height;
  const left = overflowsRight ? anchor.x - size.width : anchor.x;
  const top = overflowsBottom ? anchor.y - size.height : anchor.y;
  return {
    left: clamp(left, size.width, viewport.width, margin),
    top: clamp(top, size.height, viewport.height, margin),
  };
}

export interface SubmenuPlacement extends Placement {
  /** `stacked` means neither side had room, so the submenu sits above or below its parent item. */
  side: "right" | "left" | "stacked";
}

/**
 * Places a submenu beside its parent item: to the right by default, flipping
 * to the left when the right side has no room, with vertical alignment to the
 * parent item that also flips upward and clamps at the viewport edges. When
 * neither side has room (a phone-width viewport) the submenu stacks directly
 * below the parent item, or above it, so the parent item stays visible.
 */
export function placeSubmenu(
  parent: Rect,
  size: Size,
  viewport: Size,
  margin: number = VIEWPORT_MARGIN,
): SubmenuPlacement {
  const rightStart = parent.right - SUBMENU_OVERLAP;
  const leftStart = parent.left + SUBMENU_OVERLAP - size.width;
  const fitsRight = rightStart + size.width + margin <= viewport.width;
  const fitsLeft = leftStart >= margin;

  if (!fitsRight && !fitsLeft) {
    const fitsBelow = parent.bottom + size.height + margin <= viewport.height;
    const top = fitsBelow ? parent.bottom : parent.top - size.height;
    return {
      side: "stacked",
      left: clamp(parent.left, size.width, viewport.width, margin),
      top: clamp(top, size.height, viewport.height, margin),
    };
  }

  const left = fitsRight ? rightStart : leftStart;
  const alignedTop = parent.top - SUBMENU_VERTICAL_INSET;
  const fitsVertically = alignedTop + size.height + margin <= viewport.height;
  const top = fitsVertically ? alignedTop : parent.bottom + SUBMENU_VERTICAL_INSET - size.height;
  return {
    side: fitsRight ? "right" : "left",
    left: clamp(left, size.width, viewport.width, margin),
    top: clamp(top, size.height, viewport.height, margin),
  };
}
