/** Long-press duration that opens the menu on touch screens. */
export const LONG_PRESS_MS = 500;
/** Finger travel in CSS pixels that turns a press into a scroll or drag and cancels the long press. */
export const LONG_PRESS_MOVE_TOLERANCE = 10;

export interface NativeMenuInput {
  /** The right click was made with Shift held: the browser's own escape hatch. */
  shiftKey: boolean;
  /** The target is an input, textarea, select, or contenteditable region. */
  editableTarget: boolean;
  /** A non-empty text selection overlaps the target. */
  selectionOverlapsTarget: boolean;
}

/**
 * Whether the browser's native menu should be left alone: editable fields keep
 * spellcheck and paste, a text selection keeps Copy and Look Up, and Shift
 * always means "show me the browser menu".
 */
export function shouldKeepNativeMenu(input: NativeMenuInput): boolean {
  return input.shiftKey || input.editableTarget || input.selectionOverlapsTarget;
}

export interface SelectionOverlapInput {
  /**
   * Whether a selection overlapped the target when the secondary button went
   * down, or null when no press was recorded (keyboard-opened menus).
   */
  atPress: boolean | null;
  /** Whether a selection overlaps the target now, at `contextmenu` time. */
  now: boolean;
}

/**
 * Safari on macOS selects the word or link under the pointer before it fires
 * `contextmenu`, so reading the selection then cannot tell a deliberate
 * selection from that side effect. The state at button-down is the truth when
 * it was recorded; only a menu that no press opened falls back to the live read.
 */
export function selectionOverlapAtDecision(input: SelectionOverlapInput): boolean {
  return input.atPress ?? input.now;
}

/** True for the keyboard gestures that open a context menu: the ContextMenu key and Shift+F10. */
export function isContextMenuKey(event: { key: string; shiftKey: boolean }): boolean {
  return event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
}

export interface LongPressOptions {
  delayMs?: number;
  moveTolerance?: number;
  onTrigger: (point: { x: number; y: number }) => void;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface LongPress {
  start: (point: { x: number; y: number }) => void;
  /** Reports finger movement; cancels the press once it travels past the tolerance. */
  move: (point: { x: number; y: number }) => void;
  /** Cancels a pending press; returns true when the press had already fired. */
  end: () => boolean;
}

/**
 * Touch long-press detector. A press fires after `delayMs` unless the finger
 * moves past the tolerance (a scroll or drag), lifts, or is cancelled first.
 */
export function createLongPress(options: LongPressOptions): LongPress {
  const delayMs = options.delayMs ?? LONG_PRESS_MS;
  const tolerance = options.moveTolerance ?? LONG_PRESS_MOVE_TOLERANCE;
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
  let origin: { x: number; y: number } | null = null;
  let handle: unknown = null;
  let fired = false;

  function cancel(): void {
    if (handle !== null) {
      clearTimer(handle);
      handle = null;
    }
    origin = null;
  }

  return {
    start(point) {
      cancel();
      fired = false;
      origin = point;
      handle = setTimer(() => {
        handle = null;
        fired = true;
        const at = origin;
        origin = null;
        if (at !== null) {
          options.onTrigger(at);
        }
      }, delayMs);
    },
    move(point) {
      if (origin === null) {
        return;
      }
      if (Math.hypot(point.x - origin.x, point.y - origin.y) > tolerance) {
        cancel();
      }
    },
    end() {
      cancel();
      const wasFired = fired;
      fired = false;
      return wasFired;
    },
  };
}

/**
 * Picks the element focus returns to when a menu closes. A menu opened while
 * another is open would otherwise record the old menu's own item as its
 * trigger, and focus would fall to the body when that item unmounts. A usable
 * new target wins; otherwise the original trigger is carried forward.
 */
export function carryRestoreFocus<T>(
  original: T | null,
  requested: T | null,
  isUsable: (target: T) => boolean,
): T | null {
  if (requested !== null && isUsable(requested)) {
    return requested;
  }
  return original ?? requested;
}
