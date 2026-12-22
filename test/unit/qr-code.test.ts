import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { qrCode } from "../../src/web/qr-code";

const TEXT = "otpauth://totp/Confab:ana%40example.test?secret=".repeat(60);
const rows = (text: string): string =>
  qrCode(text)!
    .map((row) => row.map((dark) => (dark ? "1" : "0")).join(""))
    .join("\n");

describe("QR codes", () => {
  // SHA-256 of the same code drawn by the Python package `qrcode` 8, level M, bytes, on both
  // sides of the sizes where the layout changes, up to the largest there is.
  it.each([
    [14, "f45a4d73c34279a2e48188c6281effcad304a071489d3eea63d02b1578706e3c"],
    [15, "80fbdcb619d20bce57423b14367d951053e5b89c1cc697bbb1f5d700db7bd311"],
    [122, "4ae6777373589c225f60c4c295213f30c137a101c800a88fbfdd59c6593e70c8"],
    [123, "e1124aac92f0241209e16a7bcbb12585ac2e19aec71c7bbfdf436fedafd5d871"],
    [213, "946e2fb3df35415b6cc5b010e4f84f7737275ab3e3f76301198556b113b4f62d"],
    [214, "4b9e9eaf91c82a8c983953912fccd1ef19abbda81c21b73d440c09dfff27ac70"],
    [1000, "f727d00268e537c0b82e3b2d3140f4924750288669cf10b690a2f6896fdbadeb"],
    [2331, "a18c70527cb0ea20885884aa404aceab6552f557846b1145a61bda74b5df99af"],
  ])("draws %i bytes like another encoder does", (length, hash) => {
    expect(createHash("sha256").update(rows(TEXT.slice(0, length))).digest("hex")).toBe(hash);
  });

  it("counts bytes, not characters", () => {
    expect(qrCode("é".repeat(7))).toHaveLength(21);
    expect(qrCode("é".repeat(8))).toHaveLength(25);
  });

  it("says when the text does not fit", () => {
    expect(qrCode(TEXT.slice(0, 2332))).toBeNull();
  });
});
