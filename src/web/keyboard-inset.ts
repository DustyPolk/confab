import { heightAboveKeyboard } from "./touch-geometry";

/**
 * Keeps the header and the composer on screen while someone types a Message on
 * a phone. An on-screen keyboard covers the page without changing `dvh`, and
 * the browser then pushes the whole page up. This publishes the height above
 * the keyboard as `--visible-height`, which the shell uses in place of `100dvh`.
 *
 * Only the composer needs it. Other fields sit in areas that scroll, where the
 * browser already brings the focused field into view.
 */
export function trackKeyboardInset(): void {
  const viewport = window.visualViewport;
  if (viewport === null || viewport === undefined) {
    return;
  }
  const root = document.documentElement;
  const update = (): void => {
    const typing = document.activeElement?.closest(".composer-dock") != null;
    const height = typing
      ? heightAboveKeyboard({
          layoutHeight: root.clientHeight,
          visibleHeight: viewport.height,
          zoom: viewport.scale,
        })
      : null;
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
  viewport.addEventListener("scroll", update);
  document.addEventListener("focusin", update);
}
