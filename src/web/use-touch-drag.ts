import { useEffect, useRef, type RefObject } from "react";

import { createLongPress } from "./context-menu/gestures";
import { edgeScroll } from "./touch-geometry";

/** Shorter than the context menu's press: a card has no menu to wait for. */
const PICK_UP_MS = 300;

export interface TouchDragHandlers {
  onPickUp: (taskId: string) => void;
  onMove: (point: { x: number; y: number }) => void;
  onDrop: (point: { x: number; y: number }) => void;
  onCancel: () => void;
}

/**
 * Moves board cards by touch: press and hold a card to pick it up, then drag.
 * A quick swipe still scrolls and a tap still opens the card. The browser's own
 * drag and drop stays in charge of the mouse; it cannot scroll a phone's board
 * to the next column while a card is held.
 */
export function useTouchDrag(board: RefObject<HTMLElement | null>, handlers: TouchDragHandlers): void {
  const latest = useRef(handlers);
  latest.current = handlers;

  useEffect(() => {
    const element = board.current;
    if (element === null) {
      return;
    }
    let card: HTMLElement | null = null;
    let ghost: HTMLElement | null = null;
    let grip = { x: 0, y: 0 };
    let point = { x: 0, y: 0 };
    let frame = 0;

    const placeGhost = (): void => {
      if (ghost !== null) {
        ghost.style.transform = `translate(${point.x - grip.x}px, ${point.y - grip.y}px) rotate(2deg)`;
      }
    };
    const tick = (): void => {
      const box = element.getBoundingClientRect();
      const { scrollLeft, scrollTop } = element;
      element.scrollLeft += edgeScroll(point.x, box.left, box.right);
      element.scrollTop += edgeScroll(point.y, box.top, box.bottom);
      if (element.scrollLeft !== scrollLeft || element.scrollTop !== scrollTop) {
        latest.current.onMove(point);
      }
      frame = requestAnimationFrame(tick);
    };
    const pickUp = (): void => {
      const taskId = card?.dataset.taskId;
      if (card === null || taskId === undefined) {
        return;
      }
      const box = card.getBoundingClientRect();
      grip = { x: point.x - box.left, y: point.y - box.top };
      ghost = card.cloneNode(true) as HTMLElement;
      ghost.removeAttribute("data-testid");
      ghost.removeAttribute("data-task-id");
      ghost.setAttribute("aria-hidden", "true");
      ghost.classList.add("task-card--held");
      ghost.style.width = `${box.width}px`;
      placeGhost();
      document.body.append(ghost);
      element.dataset.touchDragging = "";
      frame = requestAnimationFrame(tick);
      latest.current.onPickUp(taskId);
    };
    const press = createLongPress({ delayMs: PICK_UP_MS, onTrigger: pickUp });
    const release = (): boolean => {
      press.end();
      cancelAnimationFrame(frame);
      const held = ghost !== null;
      ghost?.remove();
      ghost = null;
      card = null;
      delete element.dataset.touchDragging;
      return held;
    };
    const cancel = (): void => {
      if (release()) {
        latest.current.onCancel();
      }
    };

    const onTouchStart = (event: TouchEvent): void => {
      const touch = event.touches[0];
      const target =
        event.target instanceof Element && event.target.closest(".property-popup") === null
          ? event.target.closest<HTMLElement>('[data-task-id][draggable="true"]')
          : null;
      if (event.touches.length !== 1 || touch === undefined || target === null) {
        cancel();
        return;
      }
      card = target;
      point = { x: touch.clientX, y: touch.clientY };
      press.start(point);
    };
    const onTouchMove = (event: TouchEvent): void => {
      const touch = event.touches[0];
      if (touch === undefined || card === null) {
        return;
      }
      if (ghost === null) {
        press.move({ x: touch.clientX, y: touch.clientY });
        return;
      }
      event.preventDefault();
      point = { x: touch.clientX, y: touch.clientY };
      placeGhost();
      latest.current.onMove(point);
    };
    const onTouchEnd = (event: TouchEvent): void => {
      if (release()) {
        // No click follows, so letting go does not also open the card.
        event.preventDefault();
        latest.current.onDrop(point);
      }
    };
    /** While a finger is on a card, neither the browser's drag nor its menu may start. */
    const onNativeGesture = (event: Event): void => {
      if (card !== null) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    element.addEventListener("touchstart", onTouchStart, { passive: true });
    // Registered up front because Safari ignores preventDefault from a listener added mid-touch.
    element.addEventListener("touchmove", onTouchMove, { passive: false });
    element.addEventListener("touchend", onTouchEnd);
    element.addEventListener("touchcancel", cancel);
    element.addEventListener("dragstart", onNativeGesture, true);
    element.addEventListener("contextmenu", onNativeGesture, true);
    return () => {
      release();
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", cancel);
      element.removeEventListener("dragstart", onNativeGesture, true);
      element.removeEventListener("contextmenu", onNativeGesture, true);
    };
  }, [board]);
}
