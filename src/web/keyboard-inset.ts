import { heightAboveKeyboard } from "./touch-geometry";

/**
 * Makes room for an on-screen keyboard where the browser does not.
 *
 * Safari 27.3 and Android browsers shrink the page themselves, because of
 * `interactive-widget=resizes-content` in index.html, and nothing here acts.
 * Older Safari covers the page instead, and pushes all of it up to show the
 * focused field, header included. There this stops the push for the Message
 * composer, which sits right above the keyboard anyway, and publishes the
 * height left as `--visible-height` for the shell to use.
 */
export function trackKeyboardInset(): void {
  const viewport = window.visualViewport;
  if (viewport === null || viewport === undefined) {
    return;
  }
  const root = document.documentElement;

  const update = (): void => {
    const height =
      composerWithFocus() === null
        ? null
        : heightAboveKeyboard({
            layoutHeight: root.clientHeight,
            visibleHeight: viewport.height,
            zoom: viewport.scale,
          });
    if (height === null) {
      root.style.removeProperty("--visible-height");
      return;
    }
    root.style.setProperty("--visible-height", `${height}px`);
    if (viewport.offsetTop > 0 || window.scrollY > 0) {
      window.scrollTo(0, 0);
    }
  };
  viewport.addEventListener("resize", update);
  document.addEventListener("focusout", () => {
    // The next field, if any, has focus after this event.
    setTimeout(update);
  });

  // Only iOS has this property. Safari does not push the page up for a field it cannot see.
  if (!CSS.supports("-webkit-touch-callout", "none")) {
    return;
  }
  document.addEventListener("focusin", () => {
    const composer = composerWithFocus();
    if (composer !== null) {
      composer.style.opacity = "0";
      setTimeout(() => composer.style.removeProperty("opacity"));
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

function composerWithFocus(): HTMLTextAreaElement | null {
  const focused = document.activeElement;
  return focused instanceof HTMLTextAreaElement && focused.closest(".composer-dock") !== null
    ? focused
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
