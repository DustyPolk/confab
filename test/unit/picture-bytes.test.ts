/** What a picture's own bytes say about its size and movement. */
import { describe, expect, it } from "vitest";

import { isPictureSizeAllowed, mayMove, pictureSize } from "../../src/shared/picture-bytes";
import {
  gifBytes,
  minimalJpegBytes,
  minimalPngBytes,
  minimalWebpBytes,
} from "../harness/avatars";

const ascii = (value: string): number[] => [...new TextEncoder().encode(value)];
const big16 = (value: number): number[] => [value >> 8, value & 0xff];
const little16 = (value: number): number[] => [value & 0xff, value >> 8];
const little24 = (value: number): number[] => [...little16(value & 0xffff), value >> 16];
const big32 = (value: number): number[] => [...big16(value >>> 16), ...big16(value & 0xffff)];

const chunk = (type: string, data: number[]): number[] => [
  ...big32(data.length),
  ...ascii(type),
  ...data,
  ...big32(0),
];
const png = (width: number, height: number, ...chunks: number[][]): Uint8Array =>
  new Uint8Array([
    0x89,
    ...ascii("PNG\r\n\x1a\n"),
    ...chunk("IHDR", [...big32(width), ...big32(height), 8, 6, 0, 0, 0]),
    ...chunks.flat(),
  ]);
const webp = (kind: string, data: number[]): Uint8Array =>
  new Uint8Array([...ascii("RIFF____WEBP"), ...ascii(kind), 0, 0, 0, 0, ...data]);
const extended = (flags: number, width = 1, height = 1): Uint8Array =>
  webp("VP8X", [flags, 0, 0, 0, ...little24(width - 1), ...little24(height - 1)]);
const jpeg = (width: number, height: number, before: number[] = []): Uint8Array =>
  new Uint8Array([0xff, 0xd8, ...before, 0xff, 0xc2, ...big16(11), 8, ...big16(height), ...big16(width)]);

describe("the size of a picture", () => {
  const lossless = (width: number, height: number) => {
    const bits = (width - 1) | ((height - 1) << 14);
    return webp("VP8L", [0x2f, ...little16(bits & 0xffff), ...little16(bits >>> 16)]);
  };
  // A thumbnail's own header inside of a segment is not the picture's.
  const exif = [0xff, 0xe1, ...big16(13), 0xff, 0xc0, ...big16(11), 8, 0, 9, 0, 9, 0, 0];

  it.each<[string, Uint8Array]>([
    ["PNG", png(1200, 700)],
    ["lossy WebP", webp("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...little16(1200), ...little16(700)])],
    ["lossless WebP", lossless(1200, 700)],
    ["extended WebP", extended(0, 1200, 700)],
    ["JPEG", jpeg(1200, 700)],
    ["JPEG after other segments", jpeg(1200, 700, [...exif, 0xff, 0xc4, 0, 3, 1, 0, 0, 0xff])],
    ["GIF", gifBytes({ width: 1200, height: 700 })],
    ["GIF whose frame is larger than it says", gifBytes({ width: 1, height: 1, frames: [[1000, 0, 200, 700]] })],
  ])("is read from a %s", (_, bytes) => {
    expect(pictureSize(bytes)).toEqual({ width: 1200, height: 700 });
    expect(isPictureSizeAllowed(bytes)).toBe(false);
  });

  it("is unknown when the bytes don't say it, and may then not be used", () => {
    for (const bytes of [
      new Uint8Array(),
      minimalPngBytes().slice(0, 12),
      png(0, 5),
      minimalJpegBytes().slice(0, 14),
      new Uint8Array([0xff, 0xd8, 0xff]),
      minimalWebpBytes().slice(0, 20),
      webp("ALPH", []),
      new Uint8Array(ascii("GIF89a")),
      new Uint8Array(ascii("<svg/>")),
    ]) {
      expect(pictureSize(bytes)).toBeNull();
      expect(isPictureSizeAllowed(bytes)).toBe(false);
    }
  });

  it("may be 1024 pixels each way, and no more", () => {
    for (const bytes of [minimalPngBytes(), minimalJpegBytes(), minimalWebpBytes()]) {
      expect(isPictureSizeAllowed(bytes)).toBe(true);
    }
    expect(isPictureSizeAllowed(png(1024, 1024))).toBe(true);
    expect(isPictureSizeAllowed(png(1025, 1))).toBe(false);
    expect(isPictureSizeAllowed(png(1, 0xffffffff))).toBe(false);
  });
});

describe("a picture that may move", () => {
  it("is a GIF of more than one frame, or a PNG or WebP that says so", () => {
    expect(mayMove(gifBytes({ frames: [[0, 0, 1, 1], [0, 0, 1, 1]] }))).toBe(true);
    expect(mayMove(png(1, 1, chunk("tEXt", [1, 2, 3]), chunk("acTL", [0]), chunk("IDAT", [0])))).toBe(true);
    expect(mayMove(extended(0x12))).toBe(true);
  });

  it("is no other, and nothing breaks on one that is cut off", () => {
    expect(mayMove(gifBytes({}))).toBe(false);
    expect(mayMove(new Uint8Array(ascii("GIF89a")))).toBe(false);
    expect(mayMove(png(1, 1, chunk("IDAT", [0]), chunk("acTL", [0])))).toBe(false);
    expect(mayMove(png(1, 1, chunk("tEXt", new Array(500).fill(0))).subarray(0, 60))).toBe(false);
    expect(mayMove(extended(0x10))).toBe(false);
    for (const bytes of [minimalPngBytes(), minimalJpegBytes(), minimalWebpBytes(), new Uint8Array()]) {
      expect(mayMove(bytes)).toBe(false);
    }
  });
});
