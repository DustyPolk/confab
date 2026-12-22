import { createHmac } from "node:crypto";

const STEP_MS = 30_000;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The 6-digit code of RFC 6238 for a 30-second step, written apart from the Worker's. */
export function authenticatorCode(secret: string, step: number): string {
  const bits = [...secret].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from((bits.match(/[01]{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const number = mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff;
  return String(number % 1_000_000).padStart(6, "0");
}

export interface Authenticator {
  /** A code that Confab takes now and that this authenticator has not given before. */
  next(): Promise<string>;
}

/**
 * An authenticator app that never repeats a code. Confab also takes the code
 * before and after the current one, so three in a row need no waiting.
 */
export function createAuthenticator(secret: string): Authenticator {
  let last = -Infinity;
  return {
    async next() {
      const current = (): number => Math.floor(Date.now() / STEP_MS);
      // Not the last moment of a step, which could end on the way to the server.
      if (Date.now() % STEP_MS > STEP_MS - 1_500) {
        await new Promise((resolve) => setTimeout(resolve, 1_600));
      }
      while (last >= current() + 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      last = Math.max(last + 1, current() - 1);
      return authenticatorCode(secret, last);
    },
  };
}
