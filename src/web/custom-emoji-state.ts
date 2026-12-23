/** Pure rules of Custom emoji in the app: the list, finding by name, and what a picture needs before it is sent. */
import type { CustomEmoji } from "../shared/api";
import { CUSTOM_EMOJI_NAME_MAX, validateCustomEmojiName } from "../shared/custom-emoji";
import type { RealtimeEvent } from "../shared/realtime";

/** Everyone's Custom emoji, by name. */
export interface CustomEmojiSet {
  readonly list: readonly CustomEmoji[];
  readonly byName: ReadonlyMap<string, CustomEmoji>;
}

export function toCustomEmojiSet(emoji: readonly CustomEmoji[]): CustomEmojiSet {
  const list = [...emoji].sort((a, b) => (a.name < b.name ? -1 : 1));
  return { list, byName: new Map(list.map((entry) => [entry.name, entry])) };
}

export const NO_CUSTOM_EMOJI = toCustomEmojiSet([]);

/** A name belongs to one emoji at a time, so the newcomer takes the place of one that had it. */
export const withEmoji = (set: CustomEmojiSet, added: CustomEmoji): CustomEmojiSet =>
  toCustomEmojiSet([
    ...set.list.filter(({ id, name }) => id !== added.id && name !== added.name),
    added,
  ]);

export const withoutEmoji = (set: CustomEmojiSet, removedId: string): CustomEmojiSet =>
  set.list.some(({ id }) => id === removedId)
    ? toCustomEmojiSet(set.list.filter(({ id }) => id !== removedId))
    : set;

export function applyEventToCustomEmoji(set: CustomEmojiSet, event: RealtimeEvent): CustomEmojiSet {
  switch (event.type) {
    case "custom-emoji.added":
      return withEmoji(set, event.payload.customEmoji);
    case "custom-emoji.removed":
      return withoutEmoji(set, event.payload.id);
    case "user.updated": {
      const { id, displayName } = event.payload.user;
      return set.list.some(({ addedBy }) => addedBy.id === id && addedBy.displayName !== displayName)
        ? toCustomEmojiSet(
            set.list.map((entry) =>
              entry.addedBy.id === id ? { ...entry, addedBy: { id, displayName } } : entry,
            ),
          )
        : set;
    }
    default:
      return set;
  }
}

/**
 * The part of a name that someone typed, with or without colons. Null when it
 * can't be one, such as a Unicode emoji.
 */
export function readNameSearch(typed: string): string | null {
  const search = typed.trim().toLowerCase().replace(/^:|:$/g, "").replace(/\s+/g, "_");
  return /^[a-z0-9_-]+$/.test(search) ? search : null;
}

/** The emoji with `search` in their name. Those that start with it come first, so an exact name is the first. */
export function findCustomEmoji(set: CustomEmojiSet, search: string): readonly CustomEmoji[] {
  const found = set.list.filter(({ name }) => name.includes(search));
  return [
    ...found.filter(({ name }) => name.startsWith(search)),
    ...found.filter(({ name }) => !name.startsWith(search)),
  ];
}

/** A name to start from, made of a file's name. Empty when nothing usable is left. */
export function nameFromFile(filename: string): string {
  const name = filename
    .replace(/\.[^.]*$/, "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .slice(0, CUSTOM_EMOJI_NAME_MAX)
    .replace(/^[_-]+|[_-]+$/g, "");
  return validateCustomEmojiName(name).ok ? name : "";
}

/** The longest side of a still picture that is sent. */
export const STILL_PICTURE_MAX_SIDE = 128;

/** Fits a picture into the largest size that is sent. A smaller one stays as it is. */
export function stillPictureSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, STILL_PICTURE_MAX_SIDE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const tag = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

/** Whether drawing the picture again could lose its movement: a GIF, or an animated PNG or WebP. */
export function mayMove(bytes: Uint8Array): boolean {
  if (tag(bytes, 0) === "GIF8") {
    return true;
  }
  if (tag(bytes, 0) === "RIFF" && tag(bytes, 8) === "WEBP") {
    return tag(bytes, 12) === "VP8X" && ((bytes[20] ?? 0) & 0x02) !== 0;
  }
  if (tag(bytes, 1) !== "PNG\r") {
    return false;
  }
  // An animated PNG says so in a chunk of its own, before the picture data.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 8 <= bytes.byteLength; at += 12 + view.getUint32(at)) {
    const chunk = tag(bytes, at + 4);
    if (chunk === "acTL" || chunk === "IDAT") {
      return chunk === "acTL";
    }
  }
  return false;
}
