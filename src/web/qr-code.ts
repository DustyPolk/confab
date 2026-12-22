/**
 * Draws a QR code in the browser, so that what is in it (a two-factor key) goes to
 * no other host. Bytes only, error correction level M, sizes 1 to 40 (ISO/IEC 18004).
 */

/** Error correction codewords in each block, and how many blocks, by version from 1. */
const ECC_PER_BLOCK = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28,
  28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const BLOCKS = [
  1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26,
  28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];
/** The two format bits of level M are 00, so the format is only the mask's number. */
const MASKS: ReadonlyArray<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

const bit = (value: number, index: number): boolean => ((value >>> index) & 1) === 1;

function alignmentPositions(version: number): number[] {
  if (version === 1) {
    return [];
  }
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const last = version * 4 + 10;
  return [6, ...Array.from({ length: count - 1 }, (_, i) => last - (count - 2 - i) * step)];
}

/** How many data and error correction codewords fit. */
function codewordCount(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const alignments = Math.floor(version / 7) + 2;
    modules -= (25 * alignments - 10) * alignments - 55;
    if (version >= 7) {
      modules -= 36;
    }
  }
  return Math.floor(modules / 8);
}

/** Multiplies in GF(256) with the polynomial of QR codes, 0x11d. */
function multiply(left: number, right: number): number {
  let product = 0;
  for (let index = 7; index >= 0; index -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((right >>> index) & 1) * left;
  }
  return product;
}

function errorCorrection(data: readonly number[], length: number): number[] {
  const divisor = [...new Array<number>(length - 1).fill(0), 1];
  let root = 1;
  for (let i = 0; i < length; i += 1) {
    for (let j = 0; j < length; j += 1) {
      divisor[j] = multiply(divisor[j]!, root) ^ (divisor[j + 1] ?? 0);
    }
    root = multiply(root, 2);
  }
  const remainder = new Array<number>(length).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift()!;
    remainder.push(0);
    divisor.forEach((coefficient, index) => {
      remainder[index]! ^= multiply(coefficient, factor);
    });
  }
  return remainder;
}

function encodeCodewords(bytes: Uint8Array): { version: number; codewords: number[] } | null {
  for (let version = 1; version <= 40; version += 1) {
    const blocks = BLOCKS[version - 1]!;
    const eccLength = ECC_PER_BLOCK[version - 1]!;
    const total = codewordCount(version);
    const capacity = total - blocks * eccLength;
    const lengthBits = version < 10 ? 8 : 16;
    if (4 + lengthBits + bytes.length * 8 > capacity * 8) {
      continue;
    }
    const bits = [
      "0100",
      bytes.length.toString(2).padStart(lengthBits, "0"),
      ...Array.from(bytes, (byte) => byte.toString(2).padStart(8, "0")),
    ].join("");
    const ended = bits + "0".repeat(Math.min(4, capacity * 8 - bits.length));
    const padded = ended.padEnd(Math.ceil(ended.length / 8) * 8, "0");
    const data = (padded.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2));
    for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) {
      data.push(pad);
    }

    // The first blocks are one codeword shorter when they don't divide evenly.
    const shortBlocks = blocks - (total % blocks);
    const shortLength = Math.floor(total / blocks) - eccLength;
    let offset = 0;
    const split = Array.from({ length: blocks }, (_, index) => {
      const block = data.slice(offset, offset + shortLength + (index < shortBlocks ? 0 : 1));
      offset += block.length;
      return { block, ecc: errorCorrection(block, eccLength) };
    });
    const codewords: number[] = [];
    for (let i = 0; i <= shortLength; i += 1) {
      codewords.push(...split.flatMap(({ block }) => block.slice(i, i + 1)));
    }
    for (let i = 0; i < eccLength; i += 1) {
      codewords.push(...split.map(({ ecc }) => ecc[i]!));
    }
    return { version, codewords };
  }
  return null;
}

/** What scanners find hard to read: long runs, blocks, false finders, and one color too many. */
function penalty(dark: readonly (readonly boolean[])[]): number {
  const size = dark.length;
  let score = 0;
  let count = 0;
  const lines = [
    ...dark.map((row) => row.map((cell) => (cell ? "1" : "0")).join("")),
    ...dark.map((_, x) => dark.map((row) => (row[x] ? "1" : "0")).join("")),
  ];
  for (const line of lines) {
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) {
      score += run.length - 2;
    }
    score += 40 * (line.match(/(?=10111010000|00001011101)/g) ?? []).length;
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const cell = dark[y]![x]!;
      count += cell ? 1 : 0;
      if (
        x > 0 &&
        y > 0 &&
        cell === dark[y]![x - 1] &&
        cell === dark[y - 1]![x] &&
        cell === dark[y - 1]![x - 1]
      ) {
        score += 3;
      }
    }
  }
  return score + 10 * Math.floor(Math.abs((count * 100) / size ** 2 - 50) / 5);
}

/**
 * The squares of the QR code for `text`, row by row, true for dark. The caller
 * leaves four light squares around it. Null when the text is too long.
 */
export function qrCode(text: string): boolean[][] | null {
  const encoded = encodeCodewords(new TextEncoder().encode(text));
  if (encoded === null) {
    return null;
  }
  const { version, codewords } = encoded;
  const size = version * 4 + 17;
  /** Undefined where the data goes. */
  const fixed: (boolean | undefined)[][] = Array.from({ length: size }, () =>
    new Array<boolean | undefined>(size).fill(undefined),
  );
  const set = (x: number, y: number, dark: boolean): void => {
    if (x >= 0 && x < size && y >= 0 && y < size) {
      fixed[y]![x] = dark;
    }
  };

  for (let i = 0; i < size; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [centerX, centerY] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        set(centerX + dx, centerY + dy, distance !== 2 && distance !== 4);
      }
    }
  }
  const positions = alignmentPositions(version);
  const last = positions.length - 1;
  positions.forEach((centerY, row) => {
    positions.forEach((centerX, column) => {
      const inCorner =
        (row === 0 && column === 0) || (row === 0 && column === last) || (row === last && column === 0);
      if (inCorner) {
        return;
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          set(centerX + dx, centerY + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    });
  });
  if (version >= 7) {
    let remainder = version;
    for (let i = 0; i < 12; i += 1) {
      remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    }
    const bits = (version << 12) | remainder;
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, bit(bits, i));
      set(b, a, bit(bits, i));
    }
  }
  const drawFormat = (mask: number): void => {
    let remainder = mask;
    for (let i = 0; i < 10; i += 1) {
      remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    }
    const bits = ((mask << 10) | remainder) ^ 0x5412;
    for (let i = 0; i < 15; i += 1) {
      const at = i < 6 ? i : i < 8 ? i + 1 : size - 15 + i;
      set(8, at, bit(bits, i));
      set(i < 8 ? size - 1 - i : i === 8 ? 7 : 14 - i, 8, bit(bits, i));
    }
    set(8, size - 8, true);
  };
  drawFormat(0);

  const order: [number, number][] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    const upward = ((right + 1) & 2) === 0;
    for (let vertical = 0; vertical < size; vertical += 1) {
      const y = upward ? size - 1 - vertical : vertical;
      for (const x of [right, right - 1]) {
        if (fixed[y]![x] === undefined) {
          order.push([x, y]);
        }
      }
    }
  }

  let best: { dark: boolean[][]; score: number } | null = null;
  for (const [mask, isMasked] of MASKS.entries()) {
    drawFormat(mask);
    const dark = fixed.map((row) => row.map((cell) => cell === true));
    order.forEach(([x, y], index) => {
      // Any squares left over after the last codeword are light before the mask.
      const value = bit(codewords[index >>> 3] ?? 0, 7 - (index & 7));
      dark[y]![x] = value !== isMasked(x, y);
    });
    const score = penalty(dark);
    if (best === null || score < best.score) {
      best = { dark, score };
    }
  }
  return best!.dark;
}
