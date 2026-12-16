import { describe, expect, it } from "vitest";

import {
  PASSWORD_HASH_ALGORITHM,
  PASSWORD_HASH_BYTES,
  PASSWORD_HASH_ITERATIONS,
  PASSWORD_SALT_BYTES,
  decodePasswordHash,
  derivePbkdf2Sha256,
  encodePasswordHash,
  hashPassword,
  verifyPassword,
} from "../../src/worker/security/password";
import { bytesToHex } from "../../src/worker/security/tokens";

const SALT = new TextEncoder().encode("salt");

describe("PBKDF2-HMAC-SHA-256 derivation", () => {
  it("matches published PBKDF2-HMAC-SHA-256 test vectors", async () => {
    // Test vectors for P="password", S="salt", dkLen=32 (widely published KDF vectors).
    const vectors: Array<[number, string]> = [
      [1, "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"],
      [2, "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"],
      [4096, "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"],
    ];
    for (const [iterations, expectedHex] of vectors) {
      const derived = await derivePbkdf2Sha256("password", SALT, iterations, 32);
      expect(bytesToHex(derived), `iterations=${iterations}`).toBe(expectedHex);
    }
  });

  it("supports unicode passwords and validates derivation parameters", async () => {
    const first = await derivePbkdf2Sha256("pässwörd 🙂", SALT, 10, 32);
    const second = await derivePbkdf2Sha256("pässwörd 🙂", SALT, 10, 32);
    expect(bytesToHex(first)).toBe(bytesToHex(second));
    expect(first).toHaveLength(32);

    await expect(derivePbkdf2Sha256("x", SALT, 0)).rejects.toThrow(RangeError);
    await expect(derivePbkdf2Sha256("x", SALT, 1.5)).rejects.toThrow(RangeError);
    await expect(derivePbkdf2Sha256("x", SALT, 1, 0)).rejects.toThrow(RangeError);
  });
});

describe("password hash encoding", () => {
  it("records the algorithm, iteration count, salt, and derived key", () => {
    expect(PASSWORD_HASH_ALGORITHM).toBe("pbkdf2-sha256");
    expect(PASSWORD_HASH_ITERATIONS).toBe(600_000);
    expect(PASSWORD_SALT_BYTES).toBe(16);
    expect(PASSWORD_HASH_BYTES).toBe(32);

    const salt = new Uint8Array(16).fill(7);
    const hash = new Uint8Array(32).fill(9);
    const encoded = encodePasswordHash(1234, salt, hash);
    expect(encoded).toMatch(/^pbkdf2-sha256\$1234\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(encoded).not.toContain("7".repeat(16));

    const decoded = decodePasswordHash(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.algorithm).toBe("pbkdf2-sha256");
    expect(decoded?.iterations).toBe(1234);
    expect(decoded?.salt).toEqual(salt);
    expect(decoded?.hash).toEqual(hash);
  });

  it("rejects malformed or unsupported encoded hashes", () => {
    const salt = new Uint8Array(16).fill(1);
    const hash = new Uint8Array(32).fill(2);
    const valid = encodePasswordHash(1000, salt, hash);
    const parts = valid.split("$");

    for (const malformed of [
      "",
      "plain-text-password",
      valid.replace("pbkdf2-sha256", "scrypt"),
      valid.replace("$1000$", "$0$"),
      valid.replace("$1000$", "$-1$"),
      valid.replace("$1000$", "$abc$"),
      valid.replace("$1000$", "$1000.5$"),
      `${parts[0]}$1000$${parts[2]}`,
      `${parts[0]}$1000$${parts[2]}$not*base64`,
      encodePasswordHash(1000, new Uint8Array(4), hash),
      encodePasswordHash(1000, salt, new Uint8Array(16)),
    ]) {
      expect(decodePasswordHash(malformed), malformed).toBeNull();
    }
  });
});

describe("password hashing and verification", () => {
  it("hashes with a random salt and verifies the original password", async () => {
    const password = "correct-horse-battery";
    const hashA = await hashPassword(password);
    const hashB = await hashPassword(password);

    expect(hashA).not.toBe(hashB);
    expect(hashA.startsWith("pbkdf2-sha256$600000$")).toBe(true);
    expect(hashA).not.toContain(password);
    expect(decodePasswordHash(hashA)?.iterations).toBe(PASSWORD_HASH_ITERATIONS);

    await expect(verifyPassword(password, hashA)).resolves.toBe(true);
    await expect(verifyPassword(password, hashB)).resolves.toBe(true);
    await expect(verifyPassword("wrong-horse-battery", hashA)).resolves.toBe(false);
    await expect(verifyPassword("", hashA)).resolves.toBe(false);
  });

  it("verifies using the parameters recorded in the hash", async () => {
    const salt = new Uint8Array(16).fill(3);
    const derived = await derivePbkdf2Sha256("another-password", salt, 1000, 32);
    const encoded = encodePasswordHash(1000, salt, derived);

    await expect(verifyPassword("another-password", encoded)).resolves.toBe(true);
    await expect(verifyPassword("other-password", encoded)).resolves.toBe(false);
  });

  it("returns false for malformed stored hashes instead of throwing", async () => {
    for (const malformed of ["", "not-a-hash", "pbkdf2-sha256$bad$salt$hash"]) {
      await expect(verifyPassword("correct-horse-battery", malformed)).resolves.toBe(false);
    }
  });
});
