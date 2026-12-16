import { describe, expect, it } from "vitest";

import {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqualBytes,
  constantTimeEqualStrings,
  generateId,
  generateSessionToken,
  generateSetupToken,
  hashSessionToken,
  hashSetupToken,
  randomBytes,
  sha256Hex,
} from "../../src/worker/security/tokens";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

describe("base64url encoding", () => {
  it("encodes known byte sequences without padding", () => {
    expect(base64UrlEncode(new TextEncoder().encode(""))).toBe("");
    expect(base64UrlEncode(new TextEncoder().encode("f"))).toBe("Zg");
    expect(base64UrlEncode(new TextEncoder().encode("hello"))).toBe("aGVsbG8");
    expect(base64UrlEncode(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
    expect(base64UrlEncode(new Uint8Array([0x00, 0x00, 0x00]))).toBe("AAAA");
  });

  it("round-trips arbitrary bytes", () => {
    for (const length of [0, 1, 2, 3, 16, 31, 32, 33, 64]) {
      const bytes = randomBytes(length);
      expect(base64UrlDecode(base64UrlEncode(bytes))).toEqual(bytes);
    }
  });

  it("rejects characters outside the base64url alphabet", () => {
    expect(() => base64UrlDecode("a+b/")).toThrow();
    expect(() => base64UrlDecode("aGVsbG8=")).toThrow();
  });
});

describe("random identifiers and tokens", () => {
  it("generates 256-bit setup tokens with a recognizable prefix", () => {
    const tokens = Array.from({ length: 50 }, () => generateSetupToken());
    expect(new Set(tokens).size).toBe(tokens.length);
    for (const token of tokens) {
      expect(token).toMatch(/^setup_[A-Za-z0-9_-]{43}$/);
      // 43 base64url characters encode 32 random bytes (256 bits).
      expect(base64UrlDecode(token.slice("setup_".length))).toHaveLength(32);
    }
  });

  it("generates 256-bit session tokens with a recognizable prefix", () => {
    const tokens = Array.from({ length: 50 }, () => generateSessionToken());
    expect(new Set(tokens).size).toBe(tokens.length);
    for (const token of tokens) {
      expect(token).toMatch(/^sess_[A-Za-z0-9_-]{43}$/);
      expect(base64UrlDecode(token.slice("sess_".length))).toHaveLength(32);
    }
  });

  it("generates opaque prefixed IDs", () => {
    const ids = Array.from({ length: 50 }, () => generateId("usr"));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^usr_[A-Za-z0-9_-]{16}$/);
      expect(base64UrlDecode(id.slice("usr_".length))).toHaveLength(12);
    }
  });
});

describe("SHA-256 token hashing", () => {
  it("matches published SHA-256 test vectors", async () => {
    expect(await sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("hashes setup and session tokens deterministically without storing the raw value", async () => {
    const token = "setup_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
    const hash = await hashSetupToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(hash).toBe(await hashSetupToken(token));
    expect(await hashSessionToken(token)).toBe(await hashSetupToken(token));
  });
});

describe("constant-time comparison", () => {
  it("compares strings without early exit on length or content", () => {
    expect(constantTimeEqualStrings("abc", "abc")).toBe(true);
    expect(constantTimeEqualStrings("abc", "abd")).toBe(false);
    expect(constantTimeEqualStrings("abc", "abcd")).toBe(false);
    expect(constantTimeEqualStrings("", "")).toBe(true);
    expect(constantTimeEqualStrings("", "a")).toBe(false);
  });

  it("compares byte arrays", () => {
    expect(constantTimeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(constantTimeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(constantTimeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
    expect(constantTimeEqualBytes(new Uint8Array(), new Uint8Array())).toBe(true);
  });
});
