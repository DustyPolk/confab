/**
 * Whether the person is using a finger and an on-screen keyboard. An iPad with
 * a trackpad or mouse attached reports hover, so it counts as a desktop.
 */
export function isTouchPrimary(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: none) and (pointer: coarse)").matches
  );
}
