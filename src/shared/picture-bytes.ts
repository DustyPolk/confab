/**
 * What the bytes of a PNG, JPEG, WebP, or GIF say about it, without decoding
 * them: how large it is, and whether it moves. Both go by what browsers read.
 */

const tag = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

/** Reads past the end as 0, which no size is. */
const byteAt = (bytes: Uint8Array, at: number): number => bytes[at] ?? 0;
const uint16 = (bytes: Uint8Array, at: number): number =>
  (byteAt(bytes, at) << 8) | byteAt(bytes, at + 1);
const uint16Little = (bytes: Uint8Array, at: number): number =>
  byteAt(bytes, at) | (byteAt(bytes, at + 1) << 8);
const uint24Little = (bytes: Uint8Array, at: number): number =>
  uint16Little(bytes, at) | (byteAt(bytes, at + 2) << 16);
const uint32 = (bytes: Uint8Array, at: number): number =>
  uint16(bytes, at) * 0x10000 + uint16(bytes, at + 2);

export interface PictureSize {
  readonly width: number;
  readonly height: number;
}

const isGif = (bytes: Uint8Array): boolean => tag(bytes, 0) === "GIF8";
const isPng = (bytes: Uint8Array): boolean => tag(bytes, 1) === "PNG\r";
const isWebp = (bytes: Uint8Array): boolean =>
  tag(bytes, 0) === "RIFF" && tag(bytes, 8) === "WEBP";

/** The right and bottom edge of each frame. One may reach outside of the size at the start of the file. */
function gifFrames(bytes: Uint8Array): PictureSize[] {
  const colorTable = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
  const frames: PictureSize[] = [];
  let at = 13 + colorTable(byteAt(bytes, 10));
  while (at < bytes.byteLength) {
    if (bytes[at] === 0x2c) {
      frames.push({
        width: uint16Little(bytes, at + 1) + uint16Little(bytes, at + 5),
        height: uint16Little(bytes, at + 3) + uint16Little(bytes, at + 7),
      });
      // Behind the color table is one byte about the compression.
      at += 11 + colorTable(byteAt(bytes, at + 9));
    } else if (bytes[at] === 0x21) {
      at += 2;
    } else {
      break;
    }
    // Both kinds of block end with parts that give their own length, up to an empty one.
    while (byteAt(bytes, at) !== 0) {
      at += 1 + byteAt(bytes, at);
    }
    at += 1;
  }
  return frames;
}

function gifSize(bytes: Uint8Array): PictureSize {
  const all = [
    { width: uint16Little(bytes, 6), height: uint16Little(bytes, 8) },
    ...gifFrames(bytes),
  ];
  return all.reduce((a, b) => ({
    width: Math.max(a.width, b.width),
    height: Math.max(a.height, b.height),
  }));
}

function webpSize(bytes: Uint8Array): PictureSize | null {
  switch (tag(bytes, 12)) {
    case "VP8X":
      return { width: uint24Little(bytes, 24) + 1, height: uint24Little(bytes, 27) + 1 };
    case "VP8L": {
      const [low, high] = [uint16Little(bytes, 21), uint16Little(bytes, 23)];
      return { width: (low & 0x3fff) + 1, height: (((high << 2) | (low >> 14)) & 0x3fff) + 1 };
    }
    case "VP8 ":
      return {
        width: uint16Little(bytes, 26) & 0x3fff,
        height: uint16Little(bytes, 28) & 0x3fff,
      };
    default:
      return null;
  }
}

function jpegSize(bytes: Uint8Array): PictureSize | null {
  let at = 2;
  while (at < bytes.byteLength) {
    // Decoders skip whatever stands between two segments, and any number of FF before a marker.
    while (at < bytes.byteLength && bytes[at] !== 0xff) {
      at += 1;
    }
    while (bytes[at] === 0xff) {
      at += 1;
    }
    const marker = byteAt(bytes, at);
    at += 1;
    if (marker === 0 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0xda) {
      return null;
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: uint16(bytes, at + 5), height: uint16(bytes, at + 3) };
    }
    at += Math.max(2, uint16(bytes, at));
  }
  return null;
}

/** How large a browser draws the picture, or null when its bytes don't say. */
export function pictureSize(bytes: Uint8Array): PictureSize | null {
  const size = isGif(bytes)
    ? gifSize(bytes)
    : isWebp(bytes)
      ? webpSize(bytes)
      : isPng(bytes)
        ? tag(bytes, 12) === "IHDR"
          ? { width: uint32(bytes, 16), height: uint32(bytes, 20) }
          : null
        : uint16(bytes, 0) === 0xffd8
          ? jpegSize(bytes)
          : null;
  return size === null || size.width === 0 || size.height === 0 ? null : size;
}

/**
 * The longest side of an Avatar or Custom emoji, in pixels. A small file can hold
 * an enormous picture, and every browser that shows it needs memory for all of its pixels.
 */
export const PICTURE_MAX_SIDE = 1024;

/** Whether everyone's browser can be asked to draw it. False too when the bytes don't say how large it is. */
export function isPictureSizeAllowed(bytes: Uint8Array): boolean {
  const size = pictureSize(bytes);
  return size !== null && Math.max(size.width, size.height) <= PICTURE_MAX_SIDE;
}

/** Whether drawing the picture again could lose its movement. */
export function mayMove(bytes: Uint8Array): boolean {
  if (isGif(bytes)) {
    return gifFrames(bytes).length > 1;
  }
  if (isWebp(bytes)) {
    return tag(bytes, 12) === "VP8X" && (byteAt(bytes, 20) & 0x02) !== 0;
  }
  if (!isPng(bytes)) {
    return false;
  }
  // An animated PNG says so in a chunk of its own, before the picture data.
  for (let at = 8; at + 8 <= bytes.byteLength; at += 12 + uint32(bytes, at)) {
    const chunk = tag(bytes, at + 4);
    if (chunk === "acTL" || chunk === "IDAT") {
      return chunk === "acTL";
    }
  }
  return false;
}
