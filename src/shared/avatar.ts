/**
 * Avatar metadata, deterministic initials/color fallback derivation, and safe
 * static raster image validation shared between the Worker and the web client.
 *
 * A User's Avatar is either an uploaded static raster image (PNG, JPEG, or
 * WebP) stored in local R2 and served at `/api/avatars/:avatarId`, or a
 * deterministic initials fallback colored from their Handle.
 */

export const AVATAR_COLORS = [
  "#4f46e5",
  "#0f766e",
  "#b45309",
  "#be123c",
  "#1d4ed8",
  "#7c3aed",
  "#0369a1",
  "#15803d",
] as const;

export type AvatarColor = (typeof AVATAR_COLORS)[number];

/** Maximum uploaded Avatar image size (5 MiB). */
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

/** Safe static raster MIME types accepted for User Avatars. */
export const ALLOWED_AVATAR_CONTENT_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

export type AvatarContentType = (typeof ALLOWED_AVATAR_CONTENT_TYPES)[number];

export const AVATAR_ACCEPT_ATTRIBUTE = ALLOWED_AVATAR_CONTENT_TYPES.join(",");

export interface Avatar {
  initials: string;
  color: string;
  /** Versioned authenticated path (`/api/avatars/:avatarId`) or null when using initials. */
  imageUrl: string | null;
}

const AVATAR_PATH_PREFIX = "/api/avatars/";

export function avatarImagePath(avatarId: string): string {
  return `${AVATAR_PATH_PREFIX}${encodeURIComponent(avatarId)}`;
}

export function isAllowedAvatarContentType(value: string): value is AvatarContentType {
  return (ALLOWED_AVATAR_CONTENT_TYPES as readonly string[]).includes(value);
}

/**
 * Validates raw image bytes against PNG, JPEG, and WebP magic-byte signatures.
 * Never trusts HTTP `Content-Type` headers or file extensions; rejects SVG,
 * HTML, animated GIF, and truncated or arbitrary binary payloads.
 */
export function detectAvatarImageContentType(bytes: Uint8Array): AvatarContentType | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }

  // WebP: "RIFF" <4-byte size> "WEBP"
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  return null;
}

export type AvatarCandidateValidation =
  | { ok: true }
  | { ok: false; message: string };

/** Client-side preflight check before opening the Avatar cropper. */
export function validateAvatarFileCandidate(file: {
  type: string;
  size: number;
}): AvatarCandidateValidation {
  if (!isAllowedAvatarContentType(file.type)) {
    return {
      ok: false,
      message: "Choose a PNG, JPEG, or WebP image.",
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      ok: false,
      message: "The selected image file is empty.",
    };
  }
  if (file.size > MAX_AVATAR_BYTES) {
    return {
      ok: false,
      message: "Avatar images must be 5 MB or smaller.",
    };
  }
  return { ok: true };
}

const AVATAR_EXACT_KEYS = ["color", "imageUrl", "initials"] as const;

/** Checks whether a record has strictly the specified own property keys and no extras. */
export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const ownKeys = Object.keys(value);
  return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Strict exact-key check for Avatar objects in realtime and API payloads. */
export function isAvatar(value: unknown): value is Avatar {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (!hasExactKeys(record, AVATAR_EXACT_KEYS)) {
    return false;
  }
  const { initials, color, imageUrl } = record;
  if (typeof initials !== "string" || typeof color !== "string") {
    return false;
  }
  return (
    imageUrl === null ||
    (typeof imageUrl === "string" &&
      imageUrl.startsWith(AVATAR_PATH_PREFIX) &&
      imageUrl.length > AVATAR_PATH_PREFIX.length)
  );
}

function firstCharacter(word: string): string {
  const [first] = Array.from(word);
  return (first ?? "").toUpperCase();
}

function firstCharacters(word: string, count: number): string {
  return Array.from(word).slice(0, count).join("").toUpperCase();
}

/**
 * Initials: first letters of the first and last words for multi-word names,
 * the first two characters for a single word, and the Handle as a fallback for
 * a blank display name. Code-point safe for non-ASCII names and emoji.
 */
export function deriveInitials(displayName: string, handle: string): string {
  const words = displayName
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);

  if (words.length >= 2) {
    const initials = `${firstCharacter(words[0] ?? "")}${firstCharacter(words[words.length - 1] ?? "")}`;
    if (initials.length > 0) {
      return initials;
    }
  } else if (words.length === 1) {
    const initials = firstCharacters(words[0] ?? "", 2);
    if (initials.length > 0) {
      return initials;
    }
  }

  const handleInitials = firstCharacters(handle.trim(), 2);
  return handleInitials.length > 0 ? handleInitials : "?";
}

/** Deterministic palette color derived from the Handle (FNV-1a, 32-bit). */
export function deriveAvatarColor(handle: string): string {
  let hash = 0x811c9dc5;
  for (const character of handle) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? AVATAR_COLORS[0];
}

export function deriveAvatar(
  handle: string,
  displayName: string,
  avatarId?: string | null,
): Avatar {
  return {
    initials: deriveInitials(displayName, handle),
    color: deriveAvatarColor(handle),
    imageUrl: avatarId && avatarId.length > 0 ? avatarImagePath(avatarId) : null,
  };
}
