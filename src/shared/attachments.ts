/**
 * Pure Attachment protocol, limit, expiry, and display helpers shared by the
 * Worker, the web client, and unit tests.
 *
 * Upload protocol (`POST /api/attachments`):
 * - The raw request body is the file stream; `Content-Length` is required and
 *   must equal the file's byte size (browsers send it for File/Blob bodies).
 *   It is bounded at 25 MB before the stream is read, and the stream is counted
 *   while it is forwarded to R2 without buffering the whole file.
 * - `Content-Type` is the file's media type. When omitted or blank it defaults
 *   to `application/octet-stream`; present but malformed values are rejected.
 * - `X-Confab-Filename` carries the original filename as UTF-8 percent
 *   encoding (`encodeURIComponent`). Missing, malformed, path-like, control-
 *   character, or overlong filenames are rejected.
 *
 * Download responses use the stored filename and media type. Only the four
 * safe raster image types preview inline; every other type (including SVG and
 * HTML) is served with `Content-Disposition: attachment` and
 * `X-Content-Type-Options: nosniff`. Filenames are always encoded with an
 * ASCII fallback plus RFC 5987 `filename*` so header injection is impossible.
 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** 25 MB per file (binary megabytes). */
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
/** Claims must happen within 24 hours of upload. */
export const ATTACHMENT_PENDING_TTL_SECONDS = 24 * 60 * 60;
export const ATTACHMENT_FILENAME_MAX_LENGTH = 255;
/** Request header carrying the percent-encoded original filename on upload. */
export const ATTACHMENT_FILENAME_HEADER = "X-Confab-Filename";
/** Request header with the length in milliseconds of a Voice message recorded in the app. */
export const VOICE_DURATION_HEADER = "X-Confab-Voice-Duration";
export const VOICE_MESSAGE_MAX_MS = 5 * 60 * 1000;
export const ATTACHMENT_CONTENT_TYPE_MAX_LENGTH = 200;
export const ATTACHMENT_ID_MAX_LENGTH = 128;
/** Opaque Attachment IDs are URL-safe and bounded; the server never derives them from filenames. */
export const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const DEFAULT_ATTACHMENT_CONTENT_TYPE = "application/octet-stream";
/** A photo's preview is about 60 KB. One that comes out larger is not worth having. */
export const ATTACHMENT_PREVIEW_MAX_BYTES = 256 * 1024;
export const ATTACHMENT_UPLOAD_PATH = "/api/attachments";

export const ATTACHMENT_COUNT_ERROR = `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`;
export const ATTACHMENT_SIZE_ERROR = "Attachments must be 25 MB or smaller.";
export const ATTACHMENT_EMPTY_ERROR = "Attachments cannot be empty.";

/** Safe raster image types that may preview inline; SVG and HTML are intentionally excluded. */
const INLINE_PREVIEW_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** Audio that gets a player. A browser that can't play one of them says so, and it can be downloaded. */
const PLAYABLE_AUDIO_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "audio/aac",
  "audio/flac",
  "audio/m4a",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/x-m4a",
  "audio/x-wav",
]);

/** Video that gets a player, which falls back in the same way. iPhones send `video/quicktime`. */
const PLAYABLE_VIDEO_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "video/mp4",
  "video/ogg",
  "video/quicktime",
  "video/webm",
  "video/x-m4v",
]);

export type AttachmentResult<T> = { ok: true; value: T } | { ok: false; message: string };

function invalid<T>(message: string): AttachmentResult<T> {
  return { ok: false, message };
}

function characterLength(value: string): number {
  return Array.from(value).length;
}

/** Builds the same-origin API path for downloading one Attachment by opaque ID. */
export function attachmentDownloadPath(attachmentId: string): string {
  return `/api/attachments/${encodeURIComponent(attachmentId)}`;
}

/** Lowercased `type/subtype` of a Content-Type value, without parameters; "" when malformed. */
export function mediaTypeOf(contentType: string): string {
  const media = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(media) ? media : "";
}

/** Whether a media type may preview inline: only PNG, JPEG, GIF, and WebP raster images. */
export function isInlinePreviewContentType(contentType: string): boolean {
  return INLINE_PREVIEW_CONTENT_TYPES.has(mediaTypeOf(contentType));
}

/** Builds the path of the small picture that stands for a large photo in a Conversation. */
export function attachmentPreviewPath(attachmentId: string): string {
  return `${attachmentDownloadPath(attachmentId)}/preview`;
}

export function isPlayableAudioContentType(contentType: string): boolean {
  return PLAYABLE_AUDIO_CONTENT_TYPES.has(mediaTypeOf(contentType));
}

export function isPlayableVideoContentType(contentType: string): boolean {
  return PLAYABLE_VIDEO_CONTENT_TYPES.has(mediaTypeOf(contentType));
}

/** Reads the length of a Voice message from its header; null for any other upload. */
export function resolveVoiceDuration(
  raw: string | null,
  contentType: string,
): AttachmentResult<number | null> {
  if (raw === null) {
    return { ok: true, value: null };
  }
  const durationMs = /^[1-9][0-9]{0,6}$/.test(raw) ? Number(raw) : 0;
  if (durationMs < 1 || durationMs > VOICE_MESSAGE_MAX_MS) {
    return invalid("Voice messages must be between 1 ms and 5 minutes long.");
  }
  if (!isPlayableAudioContentType(contentType)) {
    return invalid("A voice message must be an audio file.");
  }
  return { ok: true, value: durationMs };
}

/** The bytes to send for a `Range` header, "unsatisfiable", or null to send the whole file. */
export type ByteRange = { readonly offset: number; readonly length: number };

/**
 * Reads a `Range` header with one range, which is all that players ask for. Safari plays nothing
 * from a server that ignores it. Several ranges, another unit, or a malformed value get the whole
 * file, as HTTP allows.
 */
export function resolveByteRange(raw: string | null, size: number): ByteRange | "unsatisfiable" | null {
  const match = raw === null ? null : /^bytes=(\d{0,15})-(\d{0,15})$/.exec(raw.trim());
  const [from, to] = [match?.[1] ?? "", match?.[2] ?? ""];
  if (from === "" && to === "") {
    return null;
  }
  if (from === "") {
    const length = Math.min(Number(to), size);
    return length === 0 ? "unsatisfiable" : { offset: size - length, length };
  }
  const offset = Number(from);
  const last = to === "" ? size - 1 : Math.min(Number(to), size - 1);
  if (to !== "" && Number(to) < offset) {
    return null;
  }
  return offset >= size ? "unsatisfiable" : { offset, length: last - offset + 1 };
}

const MEDIA_TYPE_TOKEN_PATTERN = /^[A-Za-z0-9!#$&^_.+-]+$/;
const MEDIA_TYPE_PARAM_PATTERN = /^([A-Za-z0-9!#$&^_.+-]+)=(?:"[^"\\\u0000-\u001f\u007f]*"|[A-Za-z0-9!#$&^_.+-]+)$/;

/**
 * Validates an upload `Content-Type` value and returns its normalized form.
 * Missing/blank values become `application/octet-stream`; malformed values are
 * rejected rather than stored. The media type is lowercased; parameters are
 * preserved in their original order with normalized names and values.
 */
export function resolveUploadContentType(raw: string | null | undefined): AttachmentResult<string> {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: DEFAULT_ATTACHMENT_CONTENT_TYPE };
  }
  if (raw.length > ATTACHMENT_CONTENT_TYPE_MAX_LENGTH) {
    return invalid("Content-Type is too long.");
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return invalid("Content-Type must be a valid media type.");
  }
  const segments = raw.split(";");
  const media = segments[0]?.trim() ?? "";
  const slash = media.indexOf("/");
  if (slash <= 0 || slash !== media.lastIndexOf("/")) {
    return invalid("Content-Type must be a valid media type.");
  }
  const type = media.slice(0, slash);
  const subtype = media.slice(slash + 1);
  if (!MEDIA_TYPE_TOKEN_PATTERN.test(type) || !MEDIA_TYPE_TOKEN_PATTERN.test(subtype)) {
    return invalid("Content-Type must be a valid media type.");
  }
  const normalizedParts = [`${type.toLowerCase()}/${subtype.toLowerCase()}`];
  for (const rawParam of segments.slice(1)) {
    const param = rawParam.trim();
    if (param.length === 0) {
      continue;
    }
    const match = MEDIA_TYPE_PARAM_PATTERN.exec(param);
    if (match === null) {
      return invalid("Content-Type must be a valid media type.");
    }
    const name = match[1] ?? "";
    const value = param.slice(name.length + 1);
    normalizedParts.push(`${name.toLowerCase()}=${value}`);
  }
  return { ok: true, value: normalizedParts.join("; ") };
}

/**
 * Validates and trims an original filename. Filenames are display metadata, not
 * paths: path separators, `.`/`..`, control characters, empty values, and values
 * over 255 characters are rejected.
 */
export function validateAttachmentFilename(raw: unknown): AttachmentResult<string> {
  if (typeof raw !== "string") {
    return invalid("A valid filename is required.");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return invalid("A filename is required.");
  }
  if (characterLength(trimmed) > ATTACHMENT_FILENAME_MAX_LENGTH) {
    return invalid(`Filenames must be ${ATTACHMENT_FILENAME_MAX_LENGTH} characters or fewer.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return invalid("Filenames must not contain control characters.");
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return invalid("Filenames must not contain path separators.");
  }
  if (trimmed === "." || trimmed === "..") {
    return invalid("Filenames must not be a directory reference.");
  }
  return { ok: true, value: trimmed };
}

/** Percent-encodes a filename for the upload protocol header. */
export function encodeAttachmentFilenameHeader(filename: string): string {
  return encodeURIComponent(filename);
}

/** Characters permitted in the raw percent-encoded filename header value. */
const FILENAME_HEADER_PATTERN = /^[A-Za-z0-9%._~!*'()-]{1,1024}$/;

/**
 * Decodes and validates the percent-encoded `X-Confab-Filename` header.
 * Raw non-ASCII bytes, malformed escapes, and path-like names are rejected.
 */
export function decodeAttachmentFilenameHeader(
  raw: string | null | undefined,
): AttachmentResult<string> {
  if (raw === null || raw === undefined || raw.length === 0) {
    return invalid("A filename is required.");
  }
  if (!FILENAME_HEADER_PATTERN.test(raw)) {
    return invalid("The filename header is malformed.");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return invalid("The filename header is malformed.");
  }
  return validateAttachmentFilename(decoded);
}

function asciiFallbackFilename(filename: string): string {
  let fallback = "";
  for (const character of filename) {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0x20 && code <= 0x7e && character !== '"' && character !== "\\") {
      fallback += character;
    } else {
      fallback += "_";
    }
  }
  return fallback.length > 0 ? fallback : "file";
}

/** RFC 5987 encoding for the `filename*` parameter (UTF-8, attr-char escapes). */
function encodeRfc5987(filename: string): string {
  return encodeURIComponent(filename).replace(/['()*]/g, (character) => {
    return `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

/**
 * Builds a safe `Content-Disposition` header value: an ASCII fallback
 * `filename="..."` plus an exact RFC 5987 `filename*=UTF-8''...`. Control
 * characters, quotes, and backslashes can never break out of the header.
 */
export function attachmentContentDisposition(filename: string, inline: boolean): string {
  const disposition = inline ? "inline" : "attachment";
  return `${disposition}; filename="${asciiFallbackFilename(filename)}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
}

/** Human-readable byte size for download cards (binary units). */
export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${formatUnit(kb)} KB`;
  }
  return `${formatUnit(kb / 1024)} MB`;
}

function formatUnit(value: number): string {
  // One decimal place for values >= 10 keeps large sizes (for example 117.7 MB)
  // informative while dropping a useless ".0" for exact values.
  return String(Math.round(value * 10) / 10);
}

/**
 * Computes the ISO instant at which a pending Attachment expires, from an
 * injected `now` and the deployment TTL. Pending Attachments expire 24 hours
 * after upload by default.
 */
export function attachmentExpiresAt(nowMs: number, ttlSeconds: number): string {
  return new Date(nowMs + ttlSeconds * 1000).toISOString();
}

/** Whether a pending Attachment is expired at `nowMs` (at or after its expiry instant). */
export function isAttachmentExpired(expiresAt: string, nowMs: number): boolean {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) {
    return true;
  }
  return nowMs >= expiresMs;
}

/** Next maintenance sweep instant for the Workspace DO alarm. */
export function attachmentMaintenanceAt(nowMs: number, sweepSeconds: number): number {
  return nowMs + sweepSeconds * 1000;
}

export interface AttachmentCandidate {
  filename: string;
  byteSize: number;
}

/**
 * Client-side validation for one file the Member selected in the composer.
 * Returns a user-facing error message, or null when the file may be uploaded.
 * Arbitrary file types are accepted; only count, empty, size, and filename
 * limits apply.
 */
export function validateAttachmentCandidate(
  candidate: AttachmentCandidate,
  currentCount: number,
): string | null {
  if (!Number.isInteger(currentCount) || currentCount < 0) {
    return ATTACHMENT_COUNT_ERROR;
  }
  if (currentCount >= MAX_ATTACHMENTS_PER_MESSAGE) {
    return ATTACHMENT_COUNT_ERROR;
  }
  const filename = validateAttachmentFilename(candidate.filename);
  if (!filename.ok) {
    return filename.message;
  }
  if (!Number.isFinite(candidate.byteSize) || candidate.byteSize <= 0) {
    return ATTACHMENT_EMPTY_ERROR;
  }
  if (candidate.byteSize > ATTACHMENT_MAX_BYTES) {
    return ATTACHMENT_SIZE_ERROR;
  }
  return null;
}
