import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

import { isPhoneLayout } from "./phone-layout";
import { isTouchPrimary } from "./touch";

const EDGE_GAP = 8;

export interface PropertyPopupProps {
  anchor: RefObject<HTMLElement | null>;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}

/**
 * A small panel over a property's value. It is a native popover, so it sits
 * above everything, is never clipped, and closes on Escape or an outside press.
 * On a phone it is a sheet at the bottom of the screen, placed by the stylesheet.
 */
export function PropertyPopup({
  anchor,
  className,
  onClose,
  children,
}: PropertyPopupProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const popup = ref.current;
    const from = anchor.current;
    if (popup === null || from === null) {
      return;
    }
    popup.showPopover();
    if (!isPhoneLayout()) {
      const box = from.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = popup;
      const left = Math.min(box.left, window.innerWidth - width - EDGE_GAP);
      const below = box.bottom + height + EDGE_GAP <= window.innerHeight;
      const top = below ? box.bottom : box.top - height;
      popup.style.left = `${Math.max(EDGE_GAP, left)}px`;
      popup.style.top = `${Math.max(EDGE_GAP, Math.min(top, window.innerHeight - height - EDGE_GAP))}px`;
    }
    const first = popup.querySelector<HTMLElement>("[data-autofocus]");
    // Focusing a field on a phone opens its keyboard or date wheel over the choices below it.
    (first instanceof HTMLInputElement && isTouchPrimary() ? popup : first)?.focus({ preventScroll: true });
  }, [anchor]);

  // The panel does not follow its anchor, so it closes when the page moves. A sheet has no anchor.
  useEffect(() => {
    const close = (event: Event): void => {
      if (isPhoneLayout() && event.type === "scroll") {
        return;
      }
      if (!(event.target instanceof Node && ref.current?.contains(event.target))) {
        onCloseRef.current();
      }
    };
    // A phone's keyboard changes only the height, and must not close a search field.
    const { innerWidth } = window;
    const closeOnResize = (event: Event): void => {
      if (window.innerWidth !== innerWidth) {
        close(event);
      }
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", closeOnResize);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", closeOnResize);
    };
  }, []);

  return (
    <div
      ref={ref}
      popover="auto"
      tabIndex={-1}
      className={className === undefined ? "property-popup" : `property-popup ${className}`}
      onToggle={(event) => {
        if (event.newState === "closed") {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          anchor.current?.focus();
        }
      }}
    >
      {children}
    </div>
  );
}
