/**
 * Opaque token and identifier helpers. Tokens and IDs are URL-safe random
 * strings; only hashes of setup and session tokens are ever stored.
 *
 * Tokens are 256-bit random values (32 bytes) encoded as base64url with a short
 * recognizable prefix. IDs are 96-bit random values (12 bytes) with a domain
 * prefix (for example `usr_`). The prefix carries no entropy.
 */

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64URL_VALUES: ReadonlyMap<string, number> = new Map(
  [...BASE64URL_ALPHABET].map((character, index) => [character, index]),
);

export const SETUP_TOKEN_PREFIX = "setup_";
export const SESSION_TOKEN_PREFIX = "sess_";
export const INVITE_TOKEN_PREFIX = "inv_";
export const PASSWORD_RESET_TOKEN_PREFIX = "rst_";
export const WEBHOOK_TOKEN_PREFIX = "hook_";
export const BOT_KEY_PREFIX = "bot_";
export const SETUP_TOKEN_BYTES = 32;
export const SESSION_TOKEN_BYTES = 32;
export const INVITE_TOKEN_BYTES = 32;
export const PASSWORD_RESET_TOKEN_BYTES = 32;
export const WEBHOOK_TOKEN_BYTES = 32;
export const BOT_KEY_BYTES = 32;
export const ID_BYTES = 12;

/** Encodes bytes as unpadded base64url. */
export function base64UrlEncode(bytes: Uint8Array): string {
  let out = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const b0 = bytes[index]!;
    const b1 = bytes[index + 1]!;
    const b2 = bytes[index + 2]!;
    out += BASE64URL_ALPHABET.charAt(b0 >> 2);
    out += BASE64URL_ALPHABET.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
    out += BASE64URL_ALPHABET.charAt(((b1 & 0x0f) << 2) | (b2 >> 6));
    out += BASE64URL_ALPHABET.charAt(b2 & 0x3f);
  }
  const remaining = bytes.length - index;
  if (remaining === 1) {
    const b0 = bytes[index]!;
    out += BASE64URL_ALPHABET.charAt(b0 >> 2);
    out += BASE64URL_ALPHABET.charAt((b0 & 0x03) << 4);
  } else if (remaining === 2) {
    const b0 = bytes[index]!;
    const b1 = bytes[index + 1]!;
    out += BASE64URL_ALPHABET.charAt(b0 >> 2);
    out += BASE64URL_ALPHABET.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
    out += BASE64URL_ALPHABET.charAt((b1 & 0x0f) << 2);
  }
  return out;
}

/** Decodes unpadded base64url; rejects any character outside the alphabet. */
export function base64UrlDecode(text: string): Uint8Array {
  if (text.length % 4 === 1) {
    throw new Error("Invalid base64url input length.");
  }
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of text) {
    const value = BASE64URL_VALUES.get(character);
    if (value === undefined) {
      throw new Error("Invalid base64url character.");
    }
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** Returns `length` cryptographically secure random bytes. */
export function randomBytes(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`Random byte length must be a non-negative integer; received ${String(length)}.`);
  }
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

/** Generates a 256-bit first-run setup token. The raw value is shown only in startup logs. */
export function generateSetupToken(): string {
  return `${SETUP_TOKEN_PREFIX}${base64UrlEncode(randomBytes(SETUP_TOKEN_BYTES))}`;
}

/** Generates a 256-bit opaque session token. The raw value exists only in the browser cookie. */
export function generateSessionToken(): string {
  return `${SESSION_TOKEN_PREFIX}${base64UrlEncode(randomBytes(SESSION_TOKEN_BYTES))}`;
}

/**
 * Generates a 256-bit invite token. The raw value is shown once in the invite
 * URL fragment and is never stored; only its SHA-256 hash is persisted.
 */
export function generateInviteToken(): string {
  return `${INVITE_TOKEN_PREFIX}${base64UrlEncode(randomBytes(INVITE_TOKEN_BYTES))}`;
}

/**
 * Generates a 256-bit password-reset token. The raw value is shown once in the
 * reset URL fragment and is never stored; only its SHA-256 hash is persisted.
 */
export function generatePasswordResetToken(): string {
  return `${PASSWORD_RESET_TOKEN_PREFIX}${base64UrlEncode(randomBytes(PASSWORD_RESET_TOKEN_BYTES))}`;
}

/**
 * Generates the 256-bit secret in a webhook's address. The raw value is shown once and never stored.
 * Unlike the other tokens it travels in a path, so the logs mask it (ADR-0015).
 */
export function generateWebhookToken(): string {
  return `${WEBHOOK_TOKEN_PREFIX}${base64UrlEncode(randomBytes(WEBHOOK_TOKEN_BYTES))}`;
}

/** Generates a bot's 256-bit key. The raw value is shown once and never stored. */
export function generateBotKey(): string {
  return `${BOT_KEY_PREFIX}${base64UrlEncode(randomBytes(BOT_KEY_BYTES))}`;
}

/** Generates an opaque entity ID such as `usr_...` or `cnv_...`. */
export function generateId(prefix: string): string {
  if (!/^[a-z][a-z0-9]*$/.test(prefix)) {
    throw new Error(`Invalid ID prefix: ${JSON.stringify(prefix)}`);
  }
  return `${prefix}_${base64UrlEncode(randomBytes(ID_BYTES))}`;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

/** SHA-256 digest of a UTF-8 string as lowercase hex. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/** Hashes a setup token for at-rest storage; the raw token is never stored. */
export function hashSetupToken(token: string): Promise<string> {
  return sha256Hex(token);
}

/** Hashes a session token for at-rest storage; the raw token is never stored. */
export function hashSessionToken(token: string): Promise<string> {
  return sha256Hex(token);
}

/** Hashes an invite token for at-rest storage; the raw token is never stored. */
export function hashInviteToken(token: string): Promise<string> {
  return sha256Hex(token);
}

/** Hashes a password-reset token for at-rest storage; the raw token is never stored. */
export function hashPasswordResetToken(token: string): Promise<string> {
  return sha256Hex(token);
}

/** Hashes the secret in a webhook's address for at-rest storage; the raw token is never stored. */
export function hashWebhookToken(token: string): Promise<string> {
  return sha256Hex(token);
}

/** Hashes a bot's key for at-rest storage; the raw key is never stored. */
export function hashBotKey(key: string): Promise<string> {
  return sha256Hex(key);
}

/** Constant-time byte comparison for fixed-size secrets (hashes, derived keys). */
export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

/**
 * Constant-time string comparison for equal-length secrets such as hex
 * digests. Both operands' full lengths are always scanned.
 */
export function constantTimeEqualStrings(a: string, b: string): boolean {
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}
