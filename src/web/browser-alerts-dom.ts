/**
 * Browser DOM adapter for desktop Notifications, synthesized Web Audio
 * two-tone chime playback, window focus/visibility, localStorage persistence,
 * and favicon unread indicator toggling.
 *
 * Kept separate from the pure `src/web/browser-alerts.ts` controller so Node
 * unit tests stay completely free of DOM globals.
 */
import {
  DEFAULT_FAVICON_HREF,
  UNREAD_FAVICON_HREF,
  type BrowserAlertAdapter,
  type BrowserNotificationPermission,
  type DesktopNotificationPayload,
} from "./browser-alerts";

/**
 * Toggles the page favicon between the resting SVG and the unread-indicator
 * SVG (both same-origin static files under `/`, preserving strict CSP).
 */
export function updateFaviconUnreadIndicator(hasUnread: boolean): void {
  if (typeof document === "undefined") {
    return;
  }
  const desiredHref = hasUnread ? UNREAD_FAVICON_HREF : DEFAULT_FAVICON_HREF;
  const indicator = hasUnread ? "true" : "false";
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link === null) {
    link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";
    document.head.appendChild(link);
  }
  if (link.getAttribute("href") !== desiredHref) {
    link.setAttribute("href", desiredHref);
  }
  if (link.getAttribute("data-unread-indicator") !== indicator) {
    link.setAttribute("data-unread-indicator", indicator);
  }
}

/** Synthesizes a subtle two-tone notification chime using the Web Audio API. */
function playTwoToneWebAudioChime(): void {
  if (typeof window === "undefined") {
    return;
  }
  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (typeof AudioCtx !== "function") {
    return;
  }
  try {
    const context = new AudioCtx();
    const start = context.currentTime;
    const notes: ReadonlyArray<{
      readonly freq: number;
      readonly offset: number;
      readonly duration: number;
    }> = [
      { freq: 587.33, offset: 0, duration: 0.11 }, // D5
      { freq: 880.0, offset: 0.095, duration: 0.16 }, // A5
    ];

    for (const note of notes) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(note.freq, start + note.offset);

      gain.gain.setValueAtTime(0.0001, start + note.offset);
      gain.gain.exponentialRampToValueAtTime(0.075, start + note.offset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + note.offset + note.duration);

      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(start + note.offset);
      oscillator.stop(start + note.offset + note.duration + 0.02);
    }

    window.setTimeout(() => {
      void context.close().catch(() => {});
    }, 400);
  } catch {
    // Autoplay policies or unsupported audio outputs must never surface as errors.
  }
}

/** Default production browser implementation of `BrowserAlertAdapter`. */
export function createDefaultBrowserAlertAdapter(): BrowserAlertAdapter {
  return {
    getPermission(): BrowserNotificationPermission {
      if (typeof window === "undefined" || typeof window.Notification === "undefined") {
        return "unsupported";
      }
      const permission = window.Notification.permission;
      if (permission === "granted" || permission === "denied" || permission === "default") {
        return permission;
      }
      return "unsupported";
    },
    async requestPermission(): Promise<BrowserNotificationPermission> {
      if (typeof window === "undefined" || typeof window.Notification === "undefined") {
        return "unsupported";
      }
      try {
        const result = await window.Notification.requestPermission();
        if (result === "granted" || result === "denied" || result === "default") {
          return result;
        }
        return "unsupported";
      } catch {
        return "denied";
      }
    },
    showNotification(payload: DesktopNotificationPayload): void {
      if (typeof window === "undefined" || typeof window.Notification === "undefined") {
        return;
      }
      if (window.Notification.permission !== "granted") {
        return;
      }
      try {
        const notification = new window.Notification(payload.title, {
          body: payload.body,
          tag: payload.tag,
        });
        notification.onclick = () => {
          payload.onClick();
          notification.close();
        };
      } catch {
        // Ignore browser notification constructor failures cleanly.
      }
    },
    playChime(): void {
      playTwoToneWebAudioChime();
    },
    focusWindow(): void {
      if (typeof window !== "undefined") {
        try {
          window.focus();
        } catch {
          // Ignore focus restrictions.
        }
      }
    },
    isDocumentHidden(): boolean {
      if (typeof document === "undefined") {
        return false;
      }
      return document.hidden || document.visibilityState === "hidden";
    },
    readStorage(key: string): string | null {
      if (typeof window === "undefined") {
        return null;
      }
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    writeStorage(key: string, value: string): void {
      if (typeof window === "undefined") {
        return;
      }
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // Storage quota or private-mode restriction; keep in-memory state working.
      }
    },
  };
}
