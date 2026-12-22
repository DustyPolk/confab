import { hasHomeButton, heightAboveKeyboard } from "./touch-geometry";

/**
 * Makes room for an on-screen keyboard where the browser does not.
 *
 * Safari 27.3 and Android browsers shrink the page themselves, because of
 * `interactive-widget=resizes-content` in index.html. Older Safari covers the
 * page instead, and pushes all of it up to show the focused field, header
 * included. There this stops the push, publishes the height left as
 * `--visible-height` for the shell to use, and scrolls the field into view
 * inside the shell. Dialogs lie outside the shell's layout and keep Safari's way.
 */
export function trackKeyboardInset(): void {
  const viewport = window.visualViewport;
  if (viewport === null || viewport === undefined) {
    return;
  }
  const root = document.documentElement;

  const update = (): void => {
    const field = shellField(document.activeElement);
    const height =
      field === null
        ? null
        : heightAboveKeyboard({
            layoutHeight: root.clientHeight,
            visibleHeight: viewport.height,
            zoom: viewport.scale,
          });
    if (height === null) {
      root.style.removeProperty("--visible-height");
    } else {
      root.style.setProperty("--visible-height", `${height}px`);
      if (viewport.offsetTop > 0 || window.scrollY > 0) {
        window.scrollTo(0, 0);
      }
    }
    // The editor of a Note keeps the line with the cursor in view itself.
    if (field?.matches(NOTE_TEXT) === false) {
      field.scrollIntoView({ block: "nearest" });
    }
  };
  viewport.addEventListener("resize", update);
  document.addEventListener("focusout", () => {
    // The next field, if any, has focus after this event.
    setTimeout(update);
  });

  // Only iOS has this property.
  if (CSS.supports("-webkit-touch-callout", "none")) {
    stopFocusPush();
  }
}

/**
 * Safari decides whether to push the page up at the moment a field takes focus.
 * It does not for a focus that asks it not to, nor for a field it cannot see.
 * A tap can only do the first when it is handled here, and a focus from
 * elsewhere, such as the keyboard's own arrows, only the second.
 */
function stopFocusPush(): void {
  const root = document.documentElement;
  let tap: { field: HTMLElement; x: number; y: number; at: number } | null = null;
  document.addEventListener(
    "touchstart",
    (event) => {
      const touch = event.touches[0];
      const field = event.touches.length === 1 ? shellField(event.target) : null;
      tap =
        // In a Note, the browser has to see the tap to put the cursor there.
        field === null ||
        touch === undefined ||
        field === document.activeElement ||
        field.matches(NOTE_TEXT)
          ? null
          : { field, x: touch.clientX, y: touch.clientY, at: event.timeStamp };
    },
    { passive: true },
  );
  document.addEventListener(
    "touchend",
    (event) => {
      const touch = event.changedTouches[0];
      const started = tap;
      tap = null;
      if (
        started === null ||
        touch === undefined ||
        event.timeStamp - started.at > 400 ||
        Math.hypot(touch.clientX - started.x, touch.clientY - started.y) > 10
      ) {
        return;
      }
      event.preventDefault();
      started.field.focus({ preventScroll: true });
    },
    { passive: false },
  );
  document.addEventListener("focusin", (event) => {
    const field = shellField(event.target);
    if (field !== null) {
      field.style.opacity = "0";
      setTimeout(() => field.style.removeProperty("opacity"));
    }
  });
  // With the shell shrunk, a drag on anything that does not scroll would move the page itself.
  document.addEventListener(
    "touchmove",
    (event) => {
      if (root.style.getPropertyValue("--visible-height") !== "" && !canScroll(event.target)) {
        event.preventDefault();
      }
    },
    { passive: false },
  );
}

/**
 * Marks a phone on its side with `short-screen` on the root element, where
 * styles trim the height of headers. A media query cannot do this: an open
 * keyboard also makes the page short, and must not restyle the page around
 * the field in use.
 */
export function trackShortScreen(): void {
  let width = 0;
  const update = (): void => {
    const typing = document.activeElement?.matches("input, textarea, [contenteditable]") ?? false;
    if (typing && window.innerWidth === width) {
      return;
    }
    width = window.innerWidth;
    document.documentElement.classList.toggle("short-screen", window.innerHeight <= 500);
  };
  update();
  window.addEventListener("resize", update);
}

/**
 * Marks the app opened from an iPhone's Home Screen with `home-screen-app` on
 * the root element, where styles keep clear of the display's rounded corners.
 * In Safari its own toolbar lies there instead.
 */
export function markHomeScreenApp(): void {
  // Only iOS has this property.
  const { standalone } = navigator as Navigator & { standalone?: boolean };
  document.documentElement.classList.toggle(
    "home-screen-app",
    standalone === true && !hasHomeButton(window.screen),
  );
}

const NOTE_TEXT = ".note-text";

/** The text field at `target`, if it is part of the shell's own layout. */
function shellField(target: EventTarget | null): HTMLElement | null {
  return target instanceof HTMLElement &&
    target.matches(
      `textarea, input:not([type]), input:is([type=text], [type=search], [type=email]), ${NOTE_TEXT}`,
    ) &&
    target.closest(".shell") !== null &&
    target.closest("[role=dialog]:not(.task-page), .excalidraw") === null
    ? target
    : null;
}

function canScroll(target: EventTarget | null): boolean {
  for (let node = target instanceof Element ? target : null; node !== null; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) {
      const { overflowX, overflowY } = getComputedStyle(node);
      if (/auto|scroll/.test(overflowX + overflowY)) {
        return true;
      }
    }
  }
  return false;
}
