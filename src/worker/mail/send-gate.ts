/**
 * A cap on outbound SMTP conversations in flight at once, shared by every
 * caller in the isolate: Admin sends and the public reset-request path both
 * take a slot here before they open a socket.
 *
 * Why it exists: an unauthenticated endpoint can make the Worker open sockets,
 * and a connect that never completes keeps its socket for about 130 s even
 * after the send gave up at its own timer (measured in Phase 0). Without a cap
 * a burst of requests could hold every connection the isolate is allowed.
 */

/** Most conversations in flight at once. A small Workspace never needs more than a few. */
export const MAX_CONCURRENT_SENDS = 8;

/**
 * How long a send that gave up while still connecting keeps its slot. The
 * abandoned socket outlives the send, and the slot stands for the socket.
 */
export const ABANDONED_CONNECT_HOLD_MS = 130_000;

export interface SendSlot {
  /** Frees the slot now. Calling it again does nothing. */
  release(): void;
  /** Frees the slot `ms` from now, unless it was already freed. */
  releaseAfter(ms: number): void;
}

export interface SendGate {
  /** A slot, or null when `limit` conversations are already in flight. */
  tryAcquire(): SendSlot | null;
  /** Whether `tryAcquire` would succeed now. For skipping work that would be wasted, never for granting a slot. */
  hasCapacity(): boolean;
  readonly inFlight: number;
}

interface Held {
  /** Epoch ms after which the slot no longer counts; null while the send is running. */
  until: number | null;
}

/**
 * The gate keeps no timers. workerd drops a timer when the request that made
 * it has finished, so a timer-based release could be lost and the gate would
 * stay full for good. A delayed release is a timestamp that `inFlight` checks.
 */
export function createSendGate(limit: number, clock: () => number = Date.now): SendGate {
  const held = new Set<Held>();
  const sweep = (): void => {
    const now = clock();
    for (const slot of held) {
      if (slot.until !== null && now >= slot.until) {
        held.delete(slot);
      }
    }
  };
  return {
    tryAcquire() {
      sweep();
      if (held.size >= limit) {
        return null;
      }
      const slot: Held = { until: null };
      held.add(slot);
      return {
        release: () => {
          held.delete(slot);
        },
        releaseAfter: (ms) => {
          if (held.has(slot)) {
            slot.until = clock() + Math.max(0, ms);
          }
        },
      };
    },
    hasCapacity() {
      sweep();
      return held.size < limit;
    },
    get inFlight() {
      sweep();
      return held.size;
    },
  };
}

/** The isolate's gate. */
export const sendGate: SendGate = createSendGate(MAX_CONCURRENT_SENDS);
