/**
 * Salted password hashing with PBKDF2-HMAC-SHA-256 via Web Crypto.
 *
 * Recorded parameters (security review):
 * - KDF: PBKDF2-HMAC-SHA-256 (Web Crypto, available in workerd)
 * - Iterations: 600,000 (OWASP 2023 recommendation for PBKDF2-HMAC-SHA-256)
 * - Salt: 16 random bytes per password
 * - Derived key: 32 bytes (256 bits)
 * - Stored encoding: `pbkdf2-sha256$<iterations>$<salt base64url>$<hash base64url>`
 *
 * Verification reads the stored parameters, so future parameter upgrades can
 * re-hash on successful sign-in without a schema change.
 */
import {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqualBytes,
  randomBytes,
} from "./tokens";

export const PASSWORD_HASH_ALGORITHM = "pbkdf2-sha256";
export const PASSWORD_HASH_ITERATIONS = 600_000;
export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_HASH_BYTES = 32;

const MAX_VERIFY_ITERATIONS = 10_000_000;
const MIN_SALT_BYTES = 8;

export interface PasswordHashRecord {
  algorithm: typeof PASSWORD_HASH_ALGORITHM;
  iterations: number;
  salt: Uint8Array;
  hash: Uint8Array;
}

/** Encodes a derived password hash with its parameters and salt. */
export function encodePasswordHash(iterations: number, salt: Uint8Array, hash: Uint8Array): string {
  return `${PASSWORD_HASH_ALGORITHM}$${iterations}$${base64UrlEncode(salt)}$${base64UrlEncode(hash)}`;
}

/** Parses a stored password hash; returns null for malformed or unsupported values. */
export function decodePasswordHash(encoded: string): PasswordHashRecord | null {
  const parts = encoded.split("$");
  if (parts.length !== 4) {
    return null;
  }
  const [algorithm, iterationsText, saltText, hashText] = parts;
  if (algorithm !== PASSWORD_HASH_ALGORITHM) {
    return null;
  }
  if (iterationsText === undefined || !/^[0-9]+$/.test(iterationsText)) {
    return null;
  }
  const iterations = Number.parseInt(iterationsText, 10);
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > MAX_VERIFY_ITERATIONS) {
    return null;
  }
  try {
    const salt = base64UrlDecode(saltText ?? "");
    const hash = base64UrlDecode(hashText ?? "");
    if (salt.length < MIN_SALT_BYTES || hash.length !== PASSWORD_HASH_BYTES) {
      return null;
    }
    return { algorithm: PASSWORD_HASH_ALGORITHM, iterations, salt, hash };
  } catch {
    return null;
  }
}

/** Derives raw PBKDF2-HMAC-SHA-256 bits. Exposed for known-vector testing. */
export async function derivePbkdf2Sha256(
  password: string,
  salt: Uint8Array,
  iterations: number,
  hashBytes: number = PASSWORD_HASH_BYTES,
): Promise<Uint8Array> {
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError(`PBKDF2 iterations must be a positive integer; received ${String(iterations)}.`);
  }
  if (!Number.isInteger(hashBytes) || hashBytes < 1) {
    throw new RangeError(`PBKDF2 output length must be a positive integer; received ${String(hashBytes)}.`);
  }
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  // Copy into an ArrayBuffer-backed view: Web Crypto's BufferSource type does
  // not accept a possibly SharedArrayBuffer-backed Uint8Array.
  const saltBytes = new Uint8Array(salt);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
    keyMaterial,
    hashBytes * 8,
  );
  return new Uint8Array(bits);
}

/** Hashes a new password with a fresh random salt and the current parameters. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const hash = await derivePbkdf2Sha256(password, salt, PASSWORD_HASH_ITERATIONS, PASSWORD_HASH_BYTES);
  return encodePasswordHash(PASSWORD_HASH_ITERATIONS, salt, hash);
}

/** Verifies a password against a stored hash in constant time. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const record = decodePasswordHash(encoded);
  if (record === null) {
    return false;
  }
  try {
    const derived = await derivePbkdf2Sha256(password, record.salt, record.iterations, record.hash.length);
    return constantTimeEqualBytes(derived, record.hash);
  } catch {
    return false;
  }
}

/**
 * Spends the same KDF work as a real password verification without a stored
 * hash. Sign-in calls this when the submitted email has no User so that
 * unknown-email and wrong-password failures take comparable time.
 */
export async function performDummyPasswordVerification(password: string): Promise<void> {
  await hashPassword(password);
}
