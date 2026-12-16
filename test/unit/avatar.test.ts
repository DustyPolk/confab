import { describe, expect, it } from "vitest";

import {
  AVATAR_COLORS,
  deriveAvatar,
  deriveAvatarColor,
  deriveInitials,
} from "../../src/shared/avatar";

describe("deriveInitials", () => {
  it("takes the first letters of the first and last words for multi-word names", () => {
    expect(deriveInitials("Ada Lovelace", "ada")).toBe("AL");
    expect(deriveInitials("Mary Jane Watson", "mary")).toBe("MW");
    expect(deriveInitials("  Ada   Lovelace  ", "ada")).toBe("AL");
    expect(deriveInitials("ada lovelace", "ada")).toBe("AL");
  });

  it("takes the first two characters for a single-word name", () => {
    expect(deriveInitials("Ada", "ada")).toBe("AD");
    expect(deriveInitials("Grace", "grace")).toBe("GR");
    expect(deriveInitials("A", "a")).toBe("A");
  });

  it("handles non-ASCII characters and emoji without splitting surrogate pairs", () => {
    expect(deriveInitials("Élodie Durand", "elodie")).toBe("ÉD");
    expect(deriveInitials("🙂 Tester", "tester")).toBe("🙂T");
    expect(deriveInitials("🙂", "tester")).toBe("🙂");
  });

  it("falls back to the Handle, then a placeholder, for blank display names", () => {
    expect(deriveInitials("   ", "admin")).toBe("AD");
    expect(deriveInitials("", "x")).toBe("X");
    expect(deriveInitials("", "")).toBe("?");
  });
});

describe("deriveAvatarColor", () => {
  it("is deterministic and always returns a palette color", () => {
    for (const handle of ["ada", "grace", "admin_user-1", "x", "a".repeat(32), "🙂user"]) {
      const color = deriveAvatarColor(handle);
      expect(AVATAR_COLORS).toContain(color);
      expect(deriveAvatarColor(handle)).toBe(color);
    }
  });

  it("spreads distinct handles across the palette", () => {
    const handles = Array.from({ length: 60 }, (_value, index) => `member-${index}`);
    const colors = new Set(handles.map((handle) => deriveAvatarColor(handle)));
    expect(colors.size).toBeGreaterThan(1);
    expect(colors.size).toBeLessThanOrEqual(AVATAR_COLORS.length);
  });

  it("has a stable, documented palette of distinct colors", () => {
    expect(new Set(AVATAR_COLORS).size).toBe(AVATAR_COLORS.length);
    expect(AVATAR_COLORS.length).toBeGreaterThanOrEqual(6);
    for (const color of AVATAR_COLORS) {
      expect(color).toMatch(/^#[0-9a-f]{6}$/);
    }
  });
});

describe("deriveAvatar", () => {
  it("combines display-name initials with a handle-derived color", () => {
    expect(deriveAvatar("ada", "Ada Lovelace")).toEqual({
      initials: "AL",
      color: deriveAvatarColor("ada"),
    });
  });
});
