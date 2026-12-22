/**
 * Holds requests back while the Device copy is on screen and the server has not
 * said yet who is signed in. Until then, a request could act for someone else.
 * Reads wait for the answer. Changes wait too, but fail as soon as the server
 * turns out to be out of reach, so that nothing is sent much later.
 */
import { ApiRequestError } from "./transport";

export interface RequestHold {
  /** The Member on screen is signed in: lets everything through. */
  release(): void;
  /** The server can't be reached: refuses changes, and lets reads go on waiting. */
  refuseChanges(): void;
  /** Someone else is signed in: what was asked until now is never sent. */
  drop(): void;
}

let current: { released: Promise<void>; refused: Promise<void> } | null = null;

export function holdRequests(): RequestHold {
  let release = (): void => undefined;
  let refuse = (): void => undefined;
  const hold = {
    released: new Promise<void>((resolve) => (release = resolve)),
    refused: new Promise<void>((resolve) => (refuse = resolve)),
  };
  current = hold;
  const end = (): void => {
    if (current === hold) {
      current = null;
    }
  };
  return {
    release() {
      end();
      release();
    },
    refuseChanges() {
      refuse();
    },
    drop: end,
  };
}

/** Null when a request may be sent now; otherwise settles when it may, or must not. */
export function waitForHold(method: string, signal?: AbortSignal | null): Promise<void> | null {
  const hold = current;
  if (hold === null) {
    return null;
  }
  const failure = (): ApiRequestError =>
    new ApiRequestError(
      0,
      "network_error",
      "Could not reach the server. Check your connection and try again.",
    );
  return new Promise((resolve, reject) => {
    void hold.released.then(resolve);
    if (method !== "GET") {
      void hold.refused.then(() => reject(failure()));
    }
    if (signal?.aborted === true) {
      reject(failure());
    }
    signal?.addEventListener("abort", () => reject(failure()), { once: true });
  });
}
