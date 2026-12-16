/**
 * Deterministic Avatar derivation: initials come from the display name and the
 * background color comes from the Handle. No image is ever stored.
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

export interface Avatar {
  initials: string;
  color: string;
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

export function deriveAvatar(handle: string, displayName: string): Avatar {
  return {
    initials: deriveInitials(displayName, handle),
    color: deriveAvatarColor(handle),
  };
}
