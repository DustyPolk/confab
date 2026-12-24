/**
 * Takes out of a photo or video what a camera or an editor wrote about it, before it is uploaded: where
 * it was taken, when, and with what. The picture itself is not touched or compressed again.
 *
 * Works on JPEG, PNG, WebP, HEIC, AVIF, MP4, and MOV. Any other file, and one that is damaged, stays as
 * it is. So do subtitles, where some drones write their route, and data in a video that is
 * saved in fragments. How a photo is turned is written in the same place, and is kept.
 */

const ascii = (bytes: Uint8Array, start: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(start, start + length));
const viewOf = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const UPRIGHT = 1;
const ORIENTATION_TAG = 0x0112;

/** How the photo is turned, 1 to 8, from the TIFF data that Exif is made of. */
function orientationOf(tiff: Uint8Array): number {
  const view = viewOf(tiff);
  if (tiff.length < 8) {
    return UPRIGHT;
  }
  const little = ascii(tiff, 0, 2) === "II";
  const directory = view.getUint32(4, little);
  if (directory + 2 > tiff.length) {
    return UPRIGHT;
  }
  const end = Math.min(directory + 2 + view.getUint16(directory, little) * 12, tiff.length - 11);
  for (let entry = directory + 2; entry < end; entry += 12) {
    if (view.getUint16(entry, little) === ORIENTATION_TAG) {
      const orientation = view.getUint16(entry + 8, little);
      return orientation >= 1 && orientation <= 8 ? orientation : UPRIGHT;
    }
  }
  return UPRIGHT;
}

/** Exif data that says how the photo is turned and nothing else, or null for an upright one. */
function onlyOrientation(tiff: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const orientation = orientationOf(tiff);
  if (orientation === UPRIGHT) {
    return null;
  }
  const data = new Uint8Array(26);
  const view = viewOf(data);
  view.setUint32(0, 0x4d4d002a); // "MM", 42
  view.setUint32(4, 8);
  view.setUint16(8, 1);
  view.setUint16(10, ORIENTATION_TAG);
  view.setUint16(12, 3); // a 16-bit number
  view.setUint32(14, 1);
  view.setUint16(18, orientation);
  return data;
}

type Parts = Uint8Array<ArrayBuffer>[];

const EXIF_HEADER = "Exif\0\0";

function jpeg(bytes: Uint8Array<ArrayBuffer>): Parts {
  const view = viewOf(bytes);
  const parts: Parts = [bytes.subarray(0, 2)];
  let at = 2;
  let hasPicture = false;
  while (at + 4 <= bytes.length) {
    const marker = bytes[at + 1]!;
    if (bytes[at] !== 0xff || marker === 0xff) {
      at += 1; // padding
      continue;
    }
    if (marker === 0xd9) {
      break;
    }
    const end = at + 2 + view.getUint16(at + 2);
    const segment = bytes.subarray(at, end);
    const isAbout = (name: string): boolean => ascii(segment, 4, name.length) === name;
    if (marker === 0xe1) {
      const turned = isAbout(EXIF_HEADER) ? onlyOrientation(segment.subarray(10)) : null;
      if (turned !== null) {
        const header = new Uint8Array([0xff, 0xe1, 0, 8 + turned.length, 0x45, 0x78, 0x69, 0x66, 0, 0]);
        parts.push(header, turned);
      }
    } else if (
      // Of what programs add, only what the colors need stays.
      marker < 0xe0 ||
      (marker > 0xef && marker !== 0xfe) ||
      (marker === 0xe0 && isAbout("JFIF\0")) ||
      (marker === 0xe2 && isAbout("ICC_PROFILE\0")) ||
      (marker === 0xee && isAbout("Adobe"))
    ) {
      parts.push(segment);
    }
    at = end;
    if (marker === 0xda) {
      hasPicture = true;
      // The picture, up to the next marker. In it, 0xff is followed by a restart marker or something below 0x80.
      let next = bytes.indexOf(0xff, at);
      while (next !== -1 && (bytes[next + 1]! < 0x80 || (bytes[next + 1]! >= 0xd0 && bytes[next + 1]! <= 0xd7))) {
        next = bytes.indexOf(0xff, next + 2);
      }
      parts.push(bytes.subarray(at, next === -1 ? bytes.length : next));
      at = next === -1 ? bytes.length : next;
    }
  }
  if (!hasPicture) {
    throw new RangeError("No picture found.");
  }
  // Phones put more after the end, such as a second picture or a short video, each with its own details.
  parts.push(new Uint8Array([0xff, 0xd9]));
  return parts;
}

function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return ~crc >>> 0;
}

function png(bytes: Uint8Array<ArrayBuffer>): Parts {
  const view = viewOf(bytes);
  const parts: Parts = [bytes.subarray(0, 8)];
  for (let at = 8; at + 12 <= bytes.length; ) {
    const length = view.getUint32(at);
    const type = ascii(bytes, at + 4, 4);
    const chunk = bytes.subarray(at, at + 12 + length);
    if (type === "eXIf") {
      const turned = onlyOrientation(chunk.subarray(8, 8 + length));
      if (turned !== null) {
        const kept = new Uint8Array(12 + turned.length);
        kept.set(chunk.subarray(4, 8), 4);
        kept.set(turned, 8);
        viewOf(kept).setUint32(0, turned.length);
        viewOf(kept).setUint32(8 + turned.length, crc32(kept.subarray(4, 8 + turned.length)));
        parts.push(kept);
      }
    } else if (
      !/^(tIME|caBX)$/.test(type) &&
      // Other text stays: drawing programs keep the drawing itself there.
      !(
        /^(tEXt|zTXt|iTXt)$/.test(type) &&
        /^(XML:com\.adobe\.xmp|Raw profile type |exif:|tiff:|xmp:|date:|Creation Time)/i.test(ascii(chunk, 8, 24))
      )
    ) {
      parts.push(chunk);
    }
    at += 12 + length;
    if (type === "IEND") {
      break;
    }
  }
  return parts;
}

function webp(bytes: Uint8Array<ArrayBuffer>): Parts {
  const view = viewOf(bytes);
  const head = bytes.slice(0, 12);
  const parts: Parts = [head];
  let features: Uint8Array | null = null;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const type = ascii(bytes, at, 4);
    const length = view.getUint32(at + 4, true);
    const end = at + 8 + length + (length % 2);
    if (type === "VP8X") {
      const chunk = bytes.slice(at, end);
      chunk[8]! &= ~0b1100; // no Exif, no XMP
      features = chunk;
      parts.push(chunk);
    } else if (type === "EXIF") {
      const data = bytes.subarray(at + 8, at + 8 + length);
      const turned = onlyOrientation(ascii(data, 0, 6) === EXIF_HEADER ? data.subarray(6) : data);
      if (turned !== null && features !== null) {
        features[8]! |= 0b1000;
        parts.push(new Uint8Array([0x45, 0x58, 0x49, 0x46, turned.length, 0, 0, 0]), turned);
      }
    } else if (type !== "XMP " && type !== "C2PA") {
      parts.push(bytes.subarray(at, end));
    }
    at = end;
  }
  viewOf(head).setUint32(4, parts.reduce((size, part) => size + part.length, -8), true);
  return parts;
}

interface Box {
  readonly type: string;
  readonly typeAt: number;
  readonly start: number;
  readonly end: number;
}

function boxesIn(bytes: Uint8Array, from: number, to: number): Box[] {
  const view = viewOf(bytes);
  const boxes: Box[] = [];
  for (let at = from; at + 8 <= to; ) {
    const short = view.getUint32(at);
    if (short === 1 && at + 16 > to) {
      break;
    }
    const size = short === 0 ? to - at : short === 1 ? Number(view.getBigUint64(at + 8)) : short;
    if (size < 8) {
      break;
    }
    boxes.push({ 
      type: ascii(bytes, at + 4, 4),
      typeAt: at + 4,
      start: at + (short === 1 ? 16 : 8),
      end: Math.min(at + size, to),
    });
    at += size;
  }
  return boxes;
}

/** Boxes that hold others, and what in each of them says something about the video. */
const DETAILS_IN: Readonly<Record<string, RegExp>> = {
  file: /^(uuid|mpvd)$/, // mpvd is the short video of a motion photo
  moov: /^(udta|meta|uuid)$/,
  trak: /^(udta|meta)$/,
  mdia: /^udta$/,
};

function erase(bytes: Uint8Array, { typeAt, start, end }: Box): void {
  bytes.set([0x66, 0x72, 0x65, 0x65], typeAt); // "free", which is unused space
  bytes.fill(0, start, end);
}

const boxInside = (bytes: Uint8Array, box: Box | undefined, type: string): Box | undefined =>
  box && boxesIn(bytes, box.start, box.end).find((each) => each.type === type);

/** Erases what a track recorded, as far as its tables make sense. They say where in the file it is. */
function eraseSamples(bytes: Uint8Array, table: Box | undefined): void {
  const sizes = boxInside(bytes, table, "stsz");
  const groups = boxInside(bytes, table, "stsc");
  const places = boxInside(bytes, table, "stco") ?? boxInside(bytes, table, "co64");
  if (sizes === undefined || groups === undefined || places === undefined) {
    return;
  }
  const view = viewOf(bytes);
  /** The number at `offset`, or 0 where the table has already ended. */
  const read = ({ start, end }: Box, offset: number): number =>
    start + offset + 4 <= end ? view.getUint32(start + offset) : 0;
  const placeSize = places.type === "stco" ? 4 : 8;
  /** How many entries a table has, and never more than fit in it. */
  const entries = (box: Box, countAt: number, size: number): number =>
    Math.min(read(box, countAt), Math.floor((box.end - box.start - countAt - 4) / size));
  const chunks = entries(places, 4, placeSize);
  const groupCount = entries(groups, 4, 12);
  const sameSize = read(sizes, 4);
  let samplesLeft = sameSize === 0 ? entries(sizes, 8, 4) : read(sizes, 8);
  let sample = 0;
  let group = 0;
  let bytesLeft = bytes.length;
  for (let chunk = 0; chunk < chunks && samplesLeft > 0 && bytesLeft > 0; chunk += 1) {
    // A group says from which chunk on, counted from 1, there are how many samples in each.
    while (group + 1 < groupCount && read(groups, 8 + (group + 1) * 12) <= chunk + 1) {
      group += 1;
    }
    const samples = Math.min(read(groups, 12 + group * 12), samplesLeft);
    let length = samples * sameSize;
    for (let index = 0; sameSize === 0 && index < samples && length < bytesLeft; index += 1) {
      length += read(sizes, 12 + (sample + index) * 4);
    }
    sample += samples;
    samplesLeft -= samples;
    bytesLeft -= length;
    const at = 8 + chunk * placeSize;
    const start = placeSize === 4 ? read(places, at) : read(places, at) * 2 ** 32 + read(places, at + 4);
    bytes.fill(0, start, start + length);
  }
}

/**
 * Erases what a track says about the camera. One that holds data and no picture or sound goes as a whole:
 * phones write the version of their system and where they saw faces there, and action cameras the route.
 */
function eraseTrackDetails(bytes: Uint8Array, track: Box): void {
  const media = boxInside(bytes, track, "mdia");
  const handler = boxInside(bytes, media, "hdlr");
  const table = boxInside(bytes, boxInside(bytes, media, "minf"), "stbl");
  const kind = handler === undefined ? "" : ascii(bytes, handler.start + 8, 4);
  if (handler !== undefined) {
    bytes.fill(0, Math.min(handler.start + 24, handler.end), handler.end); // its name
  }
  if (kind === "meta") {
    eraseSamples(bytes, table);
    erase(bytes, track);
  } else if (kind === "tmcd") {
    eraseSamples(bytes, table); // The clock then starts at zero. The picture refers to this track, so it stays.
  } else if (kind === "vide") {
    const descriptions = boxInside(bytes, table, "stsd");
    for (const { start, end } of descriptions ? boxesIn(bytes, descriptions.start + 8, descriptions.end) : []) {
      bytes.fill(0, Math.min(start + 42, end), Math.min(start + 74, end)); // the name of the encoder
    }
  }
}

/** MP4 and MOV. The details become unused space, and the times become zero. */
function video(bytes: Uint8Array, within: string, boxes: readonly Box[]): void {
  for (const box of boxes) {
    const { type, start, end } = box;
    if (DETAILS_IN[within]!.test(type)) {
      erase(bytes, box);
    } else if (type === "moov" || type === "trak" || type === "mdia") {
      if (type === "trak") {
        eraseTrackDetails(bytes, box);
      }
      video(bytes, type, boxesIn(bytes, start, end));
    } else if (type === "mvhd" || type === "tkhd" || type === "mdhd") {
      const newer = bytes[start] === 1;
      bytes.fill(0, start + 4, Math.min(start + (newer ? 20 : 12), end));
    }
  }
}

/** Everything in these files is found by its position, so the details are overwritten in place. */
function boxed(original: Uint8Array<ArrayBuffer>): Parts {
  const bytes = original.slice();
  const view = viewOf(bytes);
  const boxes = boxesIn(bytes, 0, bytes.length);
  video(bytes, "file", boxes);
  const meta = boxes.find(({ type }) => type === "meta");
  const inside = meta === undefined ? [] : boxesIn(bytes, meta.start + 4, meta.end);
  const names = inside.find(({ type }) => type === "iinf");
  const places = inside.find(({ type }) => type === "iloc");
  if (names === undefined || places === undefined) {
    return [bytes];
  }

  const details = new Map<number, string>();
  for (const { type, start, end } of boxesIn(bytes, names.start + (bytes[names.start] === 0 ? 6 : 8), names.end)) {
    const wide = bytes[start] === 3;
    const kind = ascii(bytes, start + (wide ? 10 : 8), 4);
    if (type === "infe" && start < end && (kind === "Exif" || kind === "mime")) {
      details.set(wide ? view.getUint32(start + 4) : view.getUint16(start + 4), kind);
    }
  }

  let at = places.start;
  const read = (size: number): number => {
    at += size;
    switch (size) {
      case 0:
        return 0;
      case 2:
        return view.getUint16(at - 2);
      case 4:
        return view.getUint32(at - 4);
      default:
        return Number(view.getBigUint64(at - 8));
    }
  };
  const version = bytes[places.start]!;
  const sizes = view.getUint16(places.start + 4);
  at += 6;
  const wide = version === 2 ? 4 : 2;
  for (let left = read(wide); left > 0; left -= 1) {
    const kind = details.get(read(wide));
    const inIdat = version > 0 && (read(2) & 0xf) === 1;
    read(2);
    const base = read((sizes >> 4) & 0xf) + (inIdat ? (inside.find(({ type }) => type === "idat")?.start ?? 0) : 0);
    for (let extents = read(2); extents > 0; extents -= 1) {
      read(version > 0 ? sizes & 0xf : 0);
      const start = base + read(sizes >> 12);
      const length = read((sizes >> 8) & 0xf);
      if (kind !== undefined) {
        const place = bytes.subarray(start, start + length);
        place.fill(kind === "Exif" ? 0 : 0x20);
        if (kind === "Exif" && place.length >= 18) {
          viewOf(place).setUint32(4, 0x4d4d002a); // Exif data with nothing in it
          viewOf(place).setUint32(8, 8);
        }
      }
    }
  }
  return [bytes];
}

function readerFor(start: Uint8Array): ((bytes: Uint8Array<ArrayBuffer>) => Parts) | null {
  if (start[0] === 0xff && start[1] === 0xd8 && start[2] === 0xff) {
    return jpeg;
  }
  if (ascii(start, 0, 8) === "\x89PNG\r\n\x1a\n") {
    return png;
  }
  if (ascii(start, 0, 4) === "RIFF" && ascii(start, 8, 4) === "WEBP") {
    return webp;
  }
  // A song keeps its title and cover, which are in the same place. Some older videos have no "ftyp".
  return /^(ftyp(?!M4[ABP])|moov|mdat|wide|free|skip)/.test(ascii(start, 4, 8)) ? boxed : null;
}

export async function withoutCameraDetails(file: File): Promise<File> {
  if (file.type.startsWith("audio/")) {
    return file;
  }
  const reader = readerFor(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  if (reader === null) {
    return file;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    return new File(reader(bytes), file.name, { type: file.type, lastModified: file.lastModified });
  } catch (error) {
    if (error instanceof RangeError) {
      return file; // Damaged: it says that something is where the file has already ended.
    }
    throw error;
  }
}
