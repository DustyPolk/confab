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

let pending = false;
let telling: Promise<void> | null = null;
let signingIn = false;

async function tellServer(): Promise<void> {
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
async function tellServerSoon(): Promise<void> {
  pending = true;
  telling ??= tellServer().finally(() => {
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
    await tellServerSoon();
    return true;
  } catch {
    return false;
  }
}

/** Signs out. Rejects only when nothing could be kept to finish it later. */
export async function signOutOfDevice(): Promise<void> {
  const remembered = await deviceCopy.signOut();
  try {
    await tellServerSoon();
  } catch (error) {
    if (!remembered) {
      throw error;
    }
  }
}

/**
 * Signs in with nothing else changing the cookie meanwhile. The server ends the
 * session that the old cookie names, so an earlier sign-out is finished with it.
 */
export async function withSignOutOnHold<T>(signIn: () => Promise<T>): Promise<T> {
  signingIn = true;
  try {
    await telling?.catch(() => undefined);
    return await signIn();
  } finally {
    signingIn = false;
  }
}
