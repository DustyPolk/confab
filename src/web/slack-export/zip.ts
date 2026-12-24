/**
 * Reads files out of a ZIP archive in the browser, without loading all of it: the directory at its end says where
 * each file is. Only what a Slack export needs: no encryption, and files that are stored or deflated.
 */

const DIRECTORY_END = 0x06054b50;
const DIRECTORY_END_64 = 0x06064b50;
const DIRECTORY_LOCATOR_64 = 0x07064b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const DIRECTORY_END_SIZE = 22;
const LOCATOR_64_SIZE = 20;
const MAX_COMMENT_SIZE = 0xffff;
const IN_64 = 0xffffffff;
/** More than any day of a Channel or list of people has, and less than what ends the tab. */
const MAX_FILE_SIZE = 256 * 1024 * 1024;

/** The archive can't be read. The message is for the Admin. */
export class ZipError extends Error {}

const damaged = (): ZipError => new ZipError("This ZIP file is damaged or incomplete. Download it again.");

interface Entry {
  method: number;
  encrypted: boolean;
  compressedSize: number;
  size: number;
  offset: number;
}

export interface Zip {
  names: string[];
  /** The same for the same file: a SHA-256 hash of the directory, which has a checksum of each file. */
  id: string;
  readText(name: string): Promise<string>;
}

async function bytesOf(file: Blob, start: number, end: number): Promise<DataView> {
  if (start < 0 || end > file.size || start > end) {
    throw damaged();
  }
  return new DataView(await file.slice(start, end).arrayBuffer());
}

const big = (view: DataView, at: number): number => Number(view.getBigUint64(at, true));

async function findDirectory(file: Blob): Promise<{ start: number; end: number }> {
  const tailStart = Math.max(0, file.size - DIRECTORY_END_SIZE - MAX_COMMENT_SIZE);
  const tail = await bytesOf(file, tailStart, file.size);
  let at = tail.byteLength - DIRECTORY_END_SIZE;
  while (at >= 0 && tail.getUint32(at, true) !== DIRECTORY_END) {
    at -= 1;
  }
  if (at < 0) {
    throw new ZipError("This is not a ZIP file, or it is incomplete.");
  }
  const size = tail.getUint32(at + 12, true);
  const start = tail.getUint32(at + 16, true);
  const locatorAt = tailStart + at - LOCATOR_64_SIZE;
  if (locatorAt >= 0) {
    const locator = await bytesOf(file, locatorAt, locatorAt + LOCATOR_64_SIZE);
    if (locator.getUint32(0, true) === DIRECTORY_LOCATOR_64) {
      const endAt = big(locator, 8);
      const end64 = await bytesOf(file, endAt, endAt + 56);
      if (end64.getUint32(0, true) !== DIRECTORY_END_64) {
        throw damaged();
      }
      return { start: big(end64, 48), end: big(end64, 48) + big(end64, 40) };
    }
  }
  return { start, end: start + size };
}

/** The sizes and the place of a file that are too large for their usual fields. */
function readZip64(view: DataView, start: number, end: number, entry: Entry): void {
  for (let at = start; at + 4 <= end; at += 4 + view.getUint16(at + 2, true)) {
    if (view.getUint16(at, true) === 1) {
      let value = at + 4;
      for (const field of ["size", "compressedSize", "offset"] as const) {
        if (entry[field] === IN_64) {
          entry[field] = big(view, value);
          value += 8;
        }
      }
      return;
    }
  }
}

function readEntries(view: DataView): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const text = new TextDecoder();
  for (let at = 0; at + 46 <= view.byteLength; ) {
    if (view.getUint32(at, true) !== DIRECTORY_ENTRY) {
      throw damaged();
    }
    const nameEnd = at + 46 + view.getUint16(at + 28, true);
    const extraEnd = nameEnd + view.getUint16(at + 30, true);
    const entry: Entry = {
      encrypted: (view.getUint16(at + 8, true) & 1) === 1,
      method: view.getUint16(at + 10, true),
      compressedSize: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      offset: view.getUint32(at + 42, true),
    };
    readZip64(view, nameEnd, extraEnd, entry);
    entries.set(text.decode(new Uint8Array(view.buffer, at + 46, nameEnd - at - 46)), entry);
    at = extraEnd + view.getUint16(at + 32, true);
  }
  return entries;
}

/** Stops at the size that the directory gives, because a few bytes can unpack to more than the tab can hold. */
async function readAll(stream: ReadableStream<Uint8Array>, size: number): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    length += value.byteLength;
    if (length > size) {
      await reader.cancel();
      throw damaged();
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function readFile(file: Blob, name: string, entry: Entry): Promise<string> {
  if (entry.encrypted || (entry.method !== 0 && entry.method !== 8)) {
    throw new ZipError("This ZIP file is protected or packed in a way that Confab can’t read.");
  }
  if (entry.size > MAX_FILE_SIZE) {
    throw new ZipError(`${name} in the ZIP file is too large.`);
  }
  const header = await bytesOf(file, entry.offset, entry.offset + 30);
  if (header.getUint32(0, true) !== LOCAL_HEADER) {
    throw damaged();
  }
  const start = entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
  const packed = file.slice(start, start + entry.compressedSize);
  try {
    const unpacked =
      entry.method === 0 ? packed.stream() : packed.stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return await readAll(unpacked, entry.size);
  } catch {
    throw damaged();
  }
}

export async function openZip(file: Blob): Promise<Zip> {
  let entries: Map<string, Entry>;
  let id: string;
  try {
    const { start, end } = await findDirectory(file);
    const directory = await bytesOf(file, start, end);
    entries = readEntries(directory);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", directory.buffer as ArrayBuffer));
    id = [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch (error) {
    // A field that points outside the file is a RangeError.
    throw error instanceof RangeError ? damaged() : error;
  }
  return {
    names: [...entries.keys()],
    id,
    readText: async (name) => {
      const entry = entries.get(name);
      if (entry === undefined) {
        throw damaged();
      }
      return readFile(file, name, entry);
    },
  };
}
