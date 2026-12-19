/**
 * Pure helpers for RFC 5322 / RFC 2047 / RFC 2045 text. Every function here
 * either returns a value that is safe to put on one header line or says it
 * cannot.
 */
import { hasControlCharacter } from "./address";

const encoder = new TextEncoder();

/** RFC 5322 recommends 78 characters per line; the hard limit is 998. */
export const SOFT_LINE_LIMIT = 78;
const ENCODED_WORD_OVERHEAD = "=?UTF-8?B?".length + "?=".length;
/** An atom (or atoms separated by spaces) that needs no quoting in a display name. */
const PLAIN_PHRASE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?: [A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const FOLDABLE_ASCII = /^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/;

function isAscii(value: string): boolean {
  return /^[\x00-\x7f]*$/.test(value);
}

export function base64Bytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function base64Utf8(value: string): string {
  return base64Bytes(encoder.encode(value));
}

/**
 * Encodes `value` as a run of RFC 2047 `B` encoded-words, split on code point
 * boundaries, each word within the 75 character limit and each line within
 * `SOFT_LINE_LIMIT`. `firstLinePrefix` is the length of the text already on
 * the first line, such as `Subject: `. Lines are joined with CRLF + space.
 */
function encodeWords(value: string, firstLinePrefix: number): string {
  // Raw bytes per encoded-word: base64 turns 3 bytes into 4 characters.
  const bytesFor = (prefix: number): number =>
    Math.max(1, Math.floor((SOFT_LINE_LIMIT - prefix - ENCODED_WORD_OVERHEAD) / 4) * 3);
  const words: string[] = [];
  let current = "";
  let currentBytes = 0;
  let budget = bytesFor(firstLinePrefix);
  for (const char of value) {
    const size = encoder.encode(char).length;
    if (currentBytes + size > budget && current.length > 0) {
      words.push(`=?UTF-8?B?${base64Utf8(current)}?=`);
      current = "";
      currentBytes = 0;
      // Continuation lines start with one folding space.
      budget = bytesFor(1);
    }
    current += char;
    currentBytes += size;
  }
  if (current.length > 0) {
    words.push(`=?UTF-8?B?${base64Utf8(current)}?=`);
  }
  return words.join("\r\n ");
}

function foldAscii(value: string, firstLinePrefix: number): string {
  const lines: string[] = [];
  let line = "";
  let prefix = firstLinePrefix;
  for (const token of value.split(" ")) {
    if (line.length === 0) {
      line = token;
    } else if (prefix + line.length + 1 + token.length > SOFT_LINE_LIMIT) {
      lines.push(line);
      line = ` ${token}`;
      prefix = 0;
    } else {
      line = `${line} ${token}`;
    }
  }
  lines.push(line);
  return lines.join("\r\n");
}

/**
 * The value of an unstructured header such as `Subject`, ready to follow
 * `Name: `. Plain printable ASCII stays readable and is folded at spaces;
 * anything else becomes encoded-words. Returns null when the value holds a
 * control character (CR, LF, NUL, TAB, DEL and the rest of C0).
 */
export function encodeUnstructured(value: string, headerName: string): string | null {
  if (hasControlCharacter(value)) {
    return null;
  }
  const prefix = headerName.length + 2;
  if (FOLDABLE_ASCII.test(value) && value.split(" ").every((token) => token.length <= 60)) {
    return foldAscii(value, prefix);
  }
  return encodeWords(value, prefix);
}

/**
 * A display name for an address header: bare when it is only atoms, a quoted
 * string when it is other printable ASCII, encoded-words when it is not ASCII.
 * Returns null when the name holds a control character.
 */
export function encodePhrase(name: string, headerName: string): string | null {
  if (hasControlCharacter(name)) {
    return null;
  }
  if (PLAIN_PHRASE.test(name)) {
    return name;
  }
  if (isAscii(name)) {
    return `"${name.replace(/["\\]/g, "\\$&")}"`;
  }
  return encodeWords(name, headerName.length + 2);
}

/** Splits text into lines on CRLF, LF or CR. */
export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/**
 * Quoted-printable (RFC 2045) for a UTF-8 text body. Hard line breaks become
 * CRLF, trailing white space is encoded, and no line is longer than 76
 * characters including the soft-break `=`.
 */
export function encodeQuotedPrintable(text: string): string {
  const out: string[] = [];
  for (const line of splitLines(text)) {
    const bytes = encoder.encode(line);
    const pieces: string[] = [];
    let lastVisible = bytes.length - 1;
    while (lastVisible >= 0 && (bytes[lastVisible] === 32 || bytes[lastVisible] === 9)) {
      lastVisible -= 1;
    }
    for (let index = 0; index < bytes.length; index += 1) {
      const byte = bytes[index] ?? 0;
      // White space is literal except at the end of a line, where it must be encoded.
      const printable = (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && index < lastVisible);
      pieces.push(printable ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`);
    }
    let current = "";
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index] ?? "";
      const isLastPiece = index === pieces.length - 1;
      const limit = isLastPiece ? 76 : 75;
      if (current.length + piece.length > limit) {
        out.push(`${current}=`);
        current = "";
      }
      current += piece;
    }
    out.push(current);
  }
  return out.join("\r\n");
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** RFC 5322 `date-time` in UTC, for example `Sat, 19 Dec 2026 12:00:00 +0000`. */
export function formatMailDate(date: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  return (
    `${DAYS[date.getUTCDay()]}, ${two(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ` +
    `${date.getUTCFullYear()} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} +0000`
  );
}

/**
 * SMTP transparency (RFC 5321 4.5.2): a line that starts with `.` gets a
 * second dot. Returns the stuffed text, which always ends with CRLF.
 */
export function dotStuff(message: string): string {
  const stuffed = message.replace(/(^|\r\n)\./g, "$1..");
  return stuffed.endsWith("\r\n") ? stuffed : `${stuffed}\r\n`;
}
