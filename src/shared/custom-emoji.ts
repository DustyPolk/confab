/**
 * Custom emoji: what a name and a picture may be, for the server and the web app.
 *
 * Messages and Reactions hold `:name:`, never a picture. A name that nobody has
 * added, or that was removed, is just text.
 */
import type { CustomEmoji } from "./api";
import { ALLOWED_AVATAR_CONTENT_TYPES, detectAvatarImageContentType } from "./avatar";
import { pictureSize } from "./picture-bytes";
import type { ValidationResult } from "./validation";

/** With its two colons, the longest name fits the 32 characters that a stored Reaction may have. */
export const CUSTOM_EMOJI_NAME_MAX = 30;
export const CUSTOM_EMOJI_MAX_BYTES = 256 * 1024;
/**
 * The longest side, in pixels. A small file can hold an enormous picture, and
 * every browser that shows it needs memory for all of its pixels.
 */
export const CUSTOM_EMOJI_MAX_SIDE = 1024;
export const CUSTOM_EMOJI_MAX_COUNT = 500;

export const CUSTOM_EMOJI_CONTENT_TYPES = [...ALLOWED_AVATAR_CONTENT_TYPES, "image/gif"] as const;
export type CustomEmojiContentType = (typeof CUSTOM_EMOJI_CONTENT_TYPES)[number];

const NAME = /^(?=.*[a-z])[a-z0-9_-]{2,30}$/;

export function validateCustomEmojiName(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string" || raw === "") {
    return { ok: false, message: "Enter a name." };
  }
  if (raw.length < 2 || raw.length > CUSTOM_EMOJI_NAME_MAX) {
    return { ok: false, message: `A name has 2 to ${CUSTOM_EMOJI_NAME_MAX} characters.` };
  }
  return NAME.test(raw)
    ? { ok: true, value: raw }
    : {
        ok: false,
        message: "Use lowercase letters, digits, _ and -, with at least one letter.",
      };
}

/** How a Message or Reaction holds the emoji with this name. */
export const customEmojiText = (name: string): string => `:${name}:`;

/** The name in a text that is exactly `:name:`, whether or not that emoji exists; null for any other. */
export function customEmojiNameIn(text: string): string | null {
  const name = text.slice(1, -1);
  return text === customEmojiText(name) && NAME.test(name) ? name : null;
}

/** Goes by the first bytes, never by a file name or a claimed type. No SVG, which can hold scripts. */
export function detectCustomEmojiContentType(bytes: Uint8Array): CustomEmojiContentType | null {
  const start = String.fromCharCode(...bytes.subarray(0, 6));
  return start === "GIF87a" || start === "GIF89a" ? "image/gif" : detectAvatarImageContentType(bytes);
}

/** Whether everyone's browser can be asked to draw it. False too when the bytes don't say how large it is. */
export function isCustomEmojiSizeAllowed(bytes: Uint8Array): boolean {
  const size = pictureSize(bytes);
  return size !== null && Math.max(size.width, size.height) <= CUSTOM_EMOJI_MAX_SIDE;
}

/** Never gets another picture: replacing one means a new emoji with a new ID. */
export const customEmojiImagePath = (id: string): string =>
  `/api/custom-emoji/${encodeURIComponent(id)}`;

const hasOnly = (value: object, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

const isFilled = (value: unknown): value is string => typeof value === "string" && value !== "";

export function isCustomEmoji(value: unknown): value is CustomEmoji {
  if (typeof value !== "object" || value === null || !hasOnly(value, ["id", "name", "addedBy"])) {
    return false;
  }
  const { id, name, addedBy } = value as Record<string, unknown>;
  if (typeof addedBy !== "object" || addedBy === null || !hasOnly(addedBy, ["id", "displayName"])) {
    return false;
  }
  const by = addedBy as Record<string, unknown>;
  return (
    isFilled(id) &&
    validateCustomEmojiName(name).ok &&
    isFilled(by.id) &&
    isFilled(by.displayName)
  );
}
