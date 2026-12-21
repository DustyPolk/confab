/** Modifier keys used by the shell and composer shortcuts. */
export type ShortcutModifier = "mod" | "shift";

/** True on Apple platforms, where shortcuts use Command and are written as symbols. */
export function isApplePlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * Writes a shortcut the way the reader's keyboard labels it: `⇧⌘F` on Apple
 * platforms and `Ctrl+Shift+F` everywhere else.
 */
export function formatShortcut(
  modifiers: readonly ShortcutModifier[],
  key: string,
  platform: string = navigator.platform,
): string {
  if (isApplePlatform(platform)) {
    return `${modifiers.includes("shift") ? "⇧" : ""}${modifiers.includes("mod") ? "⌘" : ""}${key}`;
  }
  return [
    ...(modifiers.includes("mod") ? ["Ctrl"] : []),
    ...(modifiers.includes("shift") ? ["Shift"] : []),
    key,
  ].join("+");
}
