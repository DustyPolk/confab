import { useEffect, useMemo, useRef } from "react";

import { isEditableTarget, selectionOverlaps } from "./dom-gestures";
import {
  createLongPress,
  isContextMenuKey,
  selectionOverlapAtDecision,
  shouldKeepNativeMenu,
} from "./gestures";
import { useContextMenuController } from "./ContextMenuProvider";
import type { ContextMenuItem } from "./types";

/**
 * Maps the element a gesture landed on to menu items, or null when the element
 * has no menu (the browser's own menu then stays). Resolvers read `data-*`
 * attributes, so rows never carry a handler prop of their own.
 */
export type ContextMenuResolver = (target: Element) => readonly ContextMenuItem[] | null;

export interface ContextMenuTargetProps {
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onMouseDown: (event: React.MouseEvent<HTMLElement>) => void;
  onContextMenu: (event: React.MouseEvent<HTMLElement>) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
  onTouchStart: (event: React.TouchEvent<HTMLElement>) => void;
  onTouchMove: (event: React.TouchEvent<HTMLElement>) => void;
  onTouchEnd: (event: React.TouchEvent<HTMLElement>) => void;
  onTouchCancel: (event: React.TouchEvent<HTMLElement>) => void;
}

function currentFocus(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

/**
 * Event delegation for a list, panel, or sidebar container: spread the result
 * onto the container element and every descendant gains the container's menus
 * through one right-click, keyboard (ContextMenu key, Shift+F10), and
 * long-press listener. The returned props are referentially stable.
 */
export function useContextMenuTargets(resolve: ContextMenuResolver): ContextMenuTargetProps {
  const controller = useContextMenuController();
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  const controllerRef = useRef(controller);
  controllerRef.current = controller;

  const { props, cancelLongPress } = useMemo(() => {
    let pressTarget: Element | null = null;
    /** Selection state when the secondary button went down; consumed by the next `contextmenu`. */
    let selectionAtPress: boolean | null = null;
    function recordPress(event: { button: number; target: EventTarget | null }): void {
      selectionAtPress =
        event.button === 2 && event.target instanceof Element
          ? selectionOverlaps(event.target)
          : null;
    }
    const longPress = createLongPress({
      onTrigger: (point) => {
        const target = pressTarget;
        pressTarget = null;
        if (target === null || !target.isConnected) {
          return;
        }
        const items = resolveRef.current(target);
        if (items === null || items.length === 0) {
          return;
        }
        controllerRef.current.open({
          x: point.x,
          y: point.y,
          items,
          origin: "pointer",
          restoreFocusTo: currentFocus(),
        });
      },
    });

    const props: ContextMenuTargetProps = {
      onPointerDown: recordPress,
      onMouseDown: recordPress,
      onContextMenu(event) {
        const atPress = selectionAtPress;
        selectionAtPress = null;
        if (event.defaultPrevented || !(event.target instanceof Element)) {
          return;
        }
        const target = event.target;
        if (
          shouldKeepNativeMenu({
            shiftKey: event.shiftKey,
            editableTarget: isEditableTarget(target),
            selectionOverlapsTarget: selectionOverlapAtDecision({
              atPress,
              now: selectionOverlaps(target),
            }),
          })
        ) {
          return;
        }
        const items = resolveRef.current(target);
        if (items === null || items.length === 0) {
          return;
        }
        event.preventDefault();
        controllerRef.current.open({
          x: event.clientX,
          y: event.clientY,
          items,
          origin: "pointer",
          restoreFocusTo: currentFocus(),
        });
      },
      onKeyDown(event) {
        selectionAtPress = null;
        if (
          event.defaultPrevented ||
          !isContextMenuKey(event) ||
          !(event.target instanceof HTMLElement) ||
          isEditableTarget(event.target)
        ) {
          return;
        }
        const target = event.target;
        const items = resolveRef.current(target);
        if (items === null || items.length === 0) {
          return;
        }
        event.preventDefault();
        const rect = target.getBoundingClientRect();
        controllerRef.current.open({
          x: rect.left,
          y: rect.bottom,
          items,
          origin: "keyboard",
          restoreFocusTo: target,
        });
      },
      onTouchStart(event) {
        const touch = event.touches[0];
        if (
          event.touches.length !== 1 ||
          touch === undefined ||
          !(event.target instanceof Element) ||
          isEditableTarget(event.target)
        ) {
          longPress.end();
          return;
        }
        pressTarget = event.target;
        longPress.start({ x: touch.clientX, y: touch.clientY });
      },
      onTouchMove(event) {
        const touch = event.touches[0];
        if (touch !== undefined) {
          longPress.move({ x: touch.clientX, y: touch.clientY });
        }
      },
      onTouchEnd(event) {
        if (longPress.end()) {
          event.preventDefault();
        }
      },
      onTouchCancel() {
        longPress.end();
      },
    };
    return {
      props,
      cancelLongPress: () => {
        longPress.end();
      },
    };
  }, []);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  return props;
}
