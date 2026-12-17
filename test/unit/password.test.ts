import { pbkdf2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  PASSWORD_HASH_ALGORITHM,
  PASSWORD_HASH_BYTES,
  PASSWORD_HASH_ITERATIONS,
  PASSWORD_SALT_BYTES,
  hashPassword,
  performDummyPasswordVerification,
  verifyPassword,
} from "../../src/worker/security/password";

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

function formatStoredHash(iterations: number, salt: Uint8Array, derived: Uint8Array): string {
  return `${PASSWORD_HASH_ALGORITHM}$${iterations}$${toBase64Url(salt)}$${toBase64Url(derived)}`;
}

describe("password hashing and verification", () => {
  it("uses the recorded PBKDF2-HMAC-SHA-256 parameters and hashes with random salts", async () => {
    expect(PASSWORD_HASH_ALGORITHM).toBe("pbkdf2-sha256");
    expect(PASSWORD_HASH_ITERATIONS).toBe(600_000);
    expect(PASSWORD_SALT_BYTES).toBe(16);
    expect(PASSWORD_HASH_BYTES).toBe(32);

    const password = "correct-horse-battery";
    const hashA = await hashPassword(password);
    const hashB = await hashPassword(password);

    expect(hashA).not.toBe(hashB);
    expect(hashA).toMatch(/^pbkdf2-sha256\$600000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(hashA).not.toContain(password);

    const parts = hashA.split("$");
    expect(parts).toHaveLength(4);
    expect(Buffer.from(parts[2] ?? "", "base64url")).toHaveLength(PASSWORD_SALT_BYTES);
    expect(Buffer.from(parts[3] ?? "", "base64url")).toHaveLength(PASSWORD_HASH_BYTES);

    await expect(verifyPassword(password, hashA)).resolves.toBe(true);
    await expect(verifyPassword(password, hashB)).resolves.toBe(true);
    await expect(verifyPassword("wrong-horse-battery", hashA)).resolves.toBe(false);
    await expect(verifyPassword("", hashA)).resolves.toBe(false);
  });

  it("verifies published PBKDF2-HMAC-SHA-256 vectors and stored iteration parameters", async () => {
    // Published RFC 6070-style PBKDF2-HMAC-SHA-256 vector (first 32 bytes):
    // P="passwordPASSWORDpassword", S="saltSALTsaltSALTsaltSALTsaltSALTsalt", c=4096, dkLen=32
    const rfcEncoded = formatStoredHash(
      4096,
      new TextEncoder().encode("saltSALTsaltSALTsaltSALTsaltSALTsalt"),
      fromHex("348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1"),
    );
    await expect(verifyPassword("passwordPASSWORDpassword", rfcEncoded)).resolves.toBe(true);
    await expect(verifyPassword("passwordPASSWORDpassworD", rfcEncoded)).resolves.toBe(false);

    // Independently derived hash with custom iteration count and unicode password.
    const salt = new Uint8Array(16).fill(3);
    const unicodePassword = "pässwörd 🙂";
    const derived = pbkdf2Sync(unicodePassword, salt, 1000, 32, "sha256");
    const customEncoded = formatStoredHash(1000, salt, derived);

    await expect(verifyPassword(unicodePassword, customEncoded)).resolves.toBe(true);
    await expect(verifyPassword("other-password", customEncoded)).resolves.toBe(false);
  });

  it("rejects malformed, out-of-bounds, and wrong-length stored hashes without throwing", async () => {
    const salt = new Uint8Array(16).fill(1);
    const derived = pbkdf2Sync("correct-horse-battery", salt, 1000, 32, "sha256");
    const valid = formatStoredHash(1000, salt, derived);
    const parts = valid.split("$");

    for (const malformed of [
      "",
      "plain-text-password",
      valid.replace("pbkdf2-sha256", "scrypt"),
      valid.replace("$1000$", "$0$"),
      valid.replace("$1000$", "$-1$"),
      valid.replace("$1000$", "$abc$"),
      valid.replace("$1000$", "$1000.5$"),
      valid.replace("$1000$", "$10000001$"),
      `${parts[0]}$1000$${parts[2]}`,
      `${valid}$extra`,
      `${parts[0]}$1000$${parts[2]}$not*base64`,
      // Salt shorter than 8-byte minimum:
      formatStoredHash(
        1000,
        new Uint8Array(4).fill(1),
        pbkdf2Sync("correct-horse-battery", new Uint8Array(4).fill(1), 1000, 32, "sha256"),
      ),
      // Hash length shorter than 32 bytes:
      formatStoredHash(1000, salt, derived.subarray(0, 16)),
    ]) {
      await expect(verifyPassword("correct-horse-battery", malformed), malformed).resolves.toBe(
        false,
      );
    }
  });

  it("completes dummy password verification without throwing", async () => {
    await expect(performDummyPasswordVerification("unknown-user-password")).resolves.toBeUndefined();
  });
});
