import { describe, expect, it } from "vitest";

import { formatShortcut } from "../../src/web/shortcuts";

describe("formatShortcut", () => {
  it.each(["MacIntel", "iPhone", "iPad"])("uses Apple symbols on %s", (platform) => {
    expect(formatShortcut(["mod"], "K", platform)).toBe("⌘K");
    expect(formatShortcut(["mod", "shift"], "F", platform)).toBe("⇧⌘F");
  });

  it.each(["Win32", "Linux x86_64", ""])("spells the keys out on %j", (platform) => {
    expect(formatShortcut(["mod"], "K", platform)).toBe("Ctrl+K");
    expect(formatShortcut(["mod", "shift"], "F", platform)).toBe("Ctrl+Shift+F");
  });
});
