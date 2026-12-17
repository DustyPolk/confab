/**
 * Page visibility/activity tracking and coalesced, monotonic read marking for
 * open Conversations and Threads.
 *
 * Read marking rules implemented here:
 * - only when the view is mounted and the page is visible (`document.visibilityState
 *   === "visible"`); hidden tabs and other views never mark read;
 * - always submit an explicit `sequence` — the newest loaded Message/Reply — so
 *   the server caps and monotonicity keep older or unseen Messages unread;
 * - coalesce bursts of live updates with a short debounce, and never issue a
 *   duplicate or older request while a newer one is in flight;
 * - mark on load, on a new loaded Message/Reply while visible, and when the
 *   page returns to visible or regains focus;
 * - after a failure, allow a later trigger (new Message, focus, visibility) to
 *   retry instead of retrying in a tight loop.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export interface PageActivity {
  /** True while the page is visible; hidden tabs do not mark read. */
  visible: boolean;
  /** Increments when the page returns to visible or regains focus. */
  activityTick: number;
}

/** Tracks page visibility and focus/visibility returns for read marking. */
export function usePageActivity(): PageActivity {
  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === "undefined" ? true : document.visibilityState === "visible",
  );
  const [activityTick, setActivityTick] = useState(0);

  useEffect(() => {
    const onVisibilityChange = (): void => {
      const nextVisible = document.visibilityState === "visible";
      setVisible(nextVisible);
      if (nextVisible) {
        setActivityTick((tick) => tick + 1);
      }
    };
    const onFocus = (): void => {
      if (document.visibilityState === "visible") {
        setActivityTick((tick) => tick + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  return { visible, activityTick };
}

export interface ReadMarkerOptions {
  /** Optional scope identifier; changing it resets tracked read/in-flight state. */
  resetKey?: string;
  /** Whether marking is enabled while this hook is mounted (a loaded view exists). */
  enabled: boolean;
  /** Newest loaded Message/Reply sequence to mark read; null when nothing is loaded. */
  newestSequence: number | null;
  /** Highest read sequence already known from responses/events; null when unknown. */
  knownReadSequence: number | null;
  /**
   * Sends one read request for `sequence` and resolves with the authoritative
   * read sequence that should count as handled (or null when the request
   * failed and a later trigger may retry).
   */
  advance: (sequence: number) => Promise<number | null>;
  /** Called after a successful advance with the authoritative read sequence. */
  onAdvanced?: (readSequence: number) => void;
  /** Debounce before submitting, coalescing bursts of live updates. */
  delayMs?: number;
}

export const DEFAULT_READ_MARK_DELAY_MS = 100;

/**
 * Coalesced, monotonic auto-read marker for an open Conversation or Thread.
 * See the module comment for the rules; `advance` owns the request and error
 * mapping, while this hook owns scheduling, debouncing, visibility gating, and
 * in-flight de-duplication.
 */
export function useReadMarker(options: ReadMarkerOptions): void {
  const {
    resetKey,
    enabled,
    newestSequence,
    knownReadSequence,
    advance,
    onAdvanced,
    delayMs = DEFAULT_READ_MARK_DELAY_MS,
  } = options;
  const { visible, activityTick } = usePageActivity();

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const newestRef = useRef<number | null>(newestSequence);
  newestRef.current = newestSequence;
  const advanceRef = useRef(advance);
  advanceRef.current = advance;
  const onAdvancedRef = useRef(onAdvanced);
  onAdvancedRef.current = onAdvanced;

  const prevResetKeyRef = useRef<string | undefined>(resetKey);
  const knownRef = useRef<number>(knownReadSequence ?? 0);
  const lastRequestedRef = useRef(0);
  const inFlightRef = useRef<number | null>(null);
  const retryPendingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  if (prevResetKeyRef.current !== resetKey) {
    prevResetKeyRef.current = resetKey;
    knownRef.current = knownReadSequence ?? 0;
    lastRequestedRef.current = 0;
    inFlightRef.current = null;
    retryPendingRef.current = false;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  } else if (knownReadSequence !== null && knownReadSequence > knownRef.current) {
    knownRef.current = knownReadSequence;
  }

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  const runAttempt = useCallback(async (): Promise<void> => {
    if (!mountedRef.current || !enabledRef.current || !visibleRef.current) {
      return;
    }
    const newest = newestRef.current;
    if (newest === null || newest <= knownRef.current || newest <= lastRequestedRef.current) {
      return;
    }
    if (inFlightRef.current !== null) {
      retryPendingRef.current = true;
      return;
    }
    lastRequestedRef.current = newest;
    inFlightRef.current = newest;
    try {
      const advancedTo = await advanceRef.current(newest);
      if (!mountedRef.current) {
        return;
      }
      if (advancedTo === null) {
        // Failed: allow a later trigger to retry the same sequence.
        lastRequestedRef.current = 0;
        return;
      }
      knownRef.current = Math.max(knownRef.current, advancedTo);
      onAdvancedRef.current?.(advancedTo);
    } finally {
      inFlightRef.current = null;
      if (retryPendingRef.current && mountedRef.current) {
        retryPendingRef.current = false;
        const nextNewest = newestRef.current;
        if (
          nextNewest !== null &&
          nextNewest > knownRef.current &&
          enabledRef.current &&
          visibleRef.current
        ) {
          clearTimer();
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            void runAttempt();
          }, delayMs);
        }
      }
    }
  }, [clearTimer, delayMs]);

  useEffect(() => {
    if (!enabled || !visible || newestSequence === null) {
      return;
    }
    if (newestSequence <= knownRef.current || newestSequence <= lastRequestedRef.current) {
      return;
    }
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void runAttempt();
    }, delayMs);
    return clearTimer;
  }, [
    resetKey,
    enabled,
    visible,
    newestSequence,
    knownReadSequence,
    activityTick,
    delayMs,
    runAttempt,
    clearTimer,
  ]);
}
