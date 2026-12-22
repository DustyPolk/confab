/**
 * Signing out of this device. The Device copy goes first, whether or not the
 * server can be reached. When it can't, the device remembers to tell it later:
 * the session cookie can only be ended by the server.
 */
import { signOut } from "./api";
import { deviceCopy } from "./device-copy";
import { ApiRequestError } from "./transport";

/** The screen doesn't wait longer for the server; it is told in the background. */
const ANSWER_TIMEOUT_MS = 5_000;

/** Held while a tab signs in or tells the server, because both change the cookie of all tabs. */
const COOKIE_LOCK = "confab-session-cookie";

let pending = false;
let telling: Promise<void> | null = null;
let signingIn = false;

/**
 * Runs `work` while no other tab signs in or tells the server. `waitMs` is how long
 * to wait for that, after which `onBusy` decides. Without locks (plain HTTP) it just runs.
 */
async function withCookieLock<T>(
  waitMs: number,
  work: () => Promise<T>,
  onBusy: () => Promise<T>,
): Promise<T> {
  if (navigator.locks === undefined) {
    return work();
  }
  let started = false;
  try {
    return await navigator.locks.request(
      COOKIE_LOCK,
      { signal: AbortSignal.timeout(waitMs) },
      () => {
        started = true;
        return work();
      },
    );
  } catch (error) {
    if (started) {
      throw error;
    }
    return onBusy();
  }
}

async function tellServer(remembered: boolean): Promise<void> {
  // Another tab may have told it, or signed in: the cookie now names a session that must go on.
  if (remembered && (await deviceCopy.isSignOutPending()) === false) {
    pending = false;
    return;
  }
  try {
    await signOut();
  } catch (error) {
    if (!(error instanceof ApiRequestError && error.status === 401)) {
      throw error;
    }
  }
  pending = false;
  await deviceCopy.signOutFinished();
}

/** Rejects when the server can't be reached, or takes too long. */
async function tellServerSoon(remembered: boolean): Promise<void> {
  pending = true;
  telling ??= withCookieLock(
    ANSWER_TIMEOUT_MS,
    () => tellServer(remembered),
    () => Promise.reject(new Error("Another tab is signing in.")),
  ).finally(() => {
    telling = null;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Could not reach the server. Please try again.")),
      ANSWER_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([telling, tooLong]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the server still has to be told that the Member signed out. */
export function isSignOutPending(): boolean {
  return pending;
}

/** Tells the server about an earlier sign-out. False when it still can't be reached. */
export async function finishSignOut(): Promise<boolean> {
  if (signingIn) {
    return false;
  }
  try {
    await tellServerSoon(true);
    return true;
  } catch {
    return false;
  }
}

/** Signs out. Rejects only when nothing could be kept to finish it later. */
export async function signOutOfDevice(): Promise<void> {
  const remembered = await deviceCopy.signOut();
  try {
    await tellServerSoon(remembered);
  } catch (error) {
    if (!remembered) {
      throw error;
    }
  }
}

/**
 * Signs in with nothing else changing the cookie meanwhile. The server ends the
 * session that the old cookie names, so an earlier sign-out is finished with it,
 * and no tab may tell the server about it any more.
 */
export async function withSignOutOnHold<T>(signIn: () => Promise<T>): Promise<T> {
  signingIn = true;
  try {
    await telling?.catch(() => undefined);
    const signInAndSettle = async (): Promise<T> => {
      const result = await signIn();
      pending = false;
      await deviceCopy.signOutFinished();
      return result;
    };
    // A tab that the browser froze may never let go, so the Member doesn't wait for long.
    return await withCookieLock(ANSWER_TIMEOUT_MS, signInAndSettle, signInAndSettle);
  } finally {
    signingIn = false;
  }
}
