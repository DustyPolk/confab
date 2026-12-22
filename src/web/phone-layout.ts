import { useSyncExternalStore } from "react";

/** One screen at a time, with a tab bar. The same width as in `styles/mobile.css`. */
const PHONE_LAYOUT = "(max-width: 760px)";

export function isPhoneLayout(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(PHONE_LAYOUT).matches;
}

function subscribe(onChange: () => void): () => void {
  const query = window.matchMedia(PHONE_LAYOUT);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** Follows the layout when a phone unfolds or turns. */
export function usePhoneLayout(): boolean {
  return useSyncExternalStore(subscribe, isPhoneLayout);
}
