/**
 * Authenticator app codes (TOTP, RFC 6238) and recovery codes, with Web Crypto.
 *
 * SHA-1, 6 digits, and 30 seconds are what every authenticator app supports; many
 * ignore a request for anything else. HMAC does not depend on the collision
 * resistance that SHA-1 lost.
 */
import {
  BASE32_ALPHABET,
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_LENGTH,
  TOTP_DIGITS,
  inGroupsOfFour,
} from "../../shared/two-factor";
import { constantTimeEqualStrings, randomBytes, sha256Hex } from "./tokens";

const STEP_MS = 30_000;
/** 160 bits, the length RFC 4226 recommends. */
const SECRET_BYTES = 20;

/** Encodes bytes as base32 without padding. */
export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET.charAt((buffer >> bits) & 0x1f);
    }
  }
  return bits === 0 ? out : out + BASE32_ALPHABET.charAt((buffer << (5 - bits)) & 0x1f);
}

function base32Decode(text: string): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of text) {
    const value = BASE32_ALPHABET.indexOf(character);
    if (value === -1) {
      throw new Error("Invalid base32 character.");
    }
    buffer = ((buffer << 5) | value) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** A new key for an authenticator app, in base32. */
export function generateAuthenticatorSecret(): string {
  return base32Encode(randomBytes(SECRET_BYTES));
}

async function codeAt(key: CryptoKey, step: number): Promise<string> {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(step));
  const mac = new DataView(await crypto.subtle.sign("HMAC", key, counter.buffer));
  const offset = mac.getUint8(mac.byteLength - 1) & 0x0f;
  const number = (mac.getUint32(offset) & 0x7fffffff) % 10 ** TOTP_DIGITS;
  return String(number).padStart(TOTP_DIGITS, "0");
}

/**
 * The 30-second step that `code` belongs to, or null when it is wrong. The step
 * before and after the current one count too, for a slow typist or a clock that
 * is a little off. The caller must refuse a step that was used before.
 */
export async function matchAuthenticatorCode(
  secret: string,
  code: string,
  nowMs: number = Date.now(),
): Promise<number | null> {
  const key = await crypto.subtle.importKey(
    "raw",
    base32Decode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const current = Math.floor(nowMs / STEP_MS);
  let matched: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    if (step >= 0 && constantTimeEqualStrings(await codeAt(key, step), code)) {
      matched = step;
    }
  }
  return matched;
}

/** New recovery codes, as the Member sees them once. */
export function generateRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    inGroupsOfFour(
      base32Encode(randomBytes((RECOVERY_CODE_LENGTH * 5) / 8)).toLowerCase(),
      "-",
    ),
  );
}

/**
 * The hash that is stored for a recovery code, given as `parseSecondStepCode`
 * returns it. A plain hash is enough for 80 random bits: guessing them is not
 * possible at any speed, unlike a password.
 */
export function hashRecoveryCode(code: string): Promise<string> {
  return sha256Hex(code);
}
