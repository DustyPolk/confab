import { describe, expect, it } from "vitest";

import {
  AVATAR_COLORS,
  MAX_AVATAR_BYTES,
  avatarImagePath,
  deriveAvatar,
  deriveAvatarColor,
  deriveInitials,
  detectAvatarImageContentType,
  isAvatar,
  validateAvatarFileCandidate,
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
  it("combines display-name initials with a handle-derived color and null imageUrl by default", () => {
    expect(deriveAvatar("ada", "Ada Lovelace")).toEqual({
      initials: "AL",
      color: deriveAvatarColor("ada"),
      imageUrl: null,
    });
  });

  it("sets versioned imageUrl when an avatarId is present", () => {
    expect(deriveAvatar("ada", "Ada Lovelace", "avt_123")).toEqual({
      initials: "AL",
      color: deriveAvatarColor("ada"),
      imageUrl: avatarImagePath("avt_123"),
    });
  });
});

describe("detectAvatarImageContentType", () => {
  it("detects PNG, JPEG, and WebP from magic bytes", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]);
    expect(detectAvatarImageContentType(png)).toBe("image/png");
    expect(detectAvatarImageContentType(jpeg)).toBe("image/jpeg");
    expect(detectAvatarImageContentType(webp)).toBe("image/webp");
  });

  it("rejects SVG, HTML, GIF, truncated headers, and plain text", () => {
    const encoder = new TextEncoder();
    expect(detectAvatarImageContentType(encoder.encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(detectAvatarImageContentType(encoder.encode("<!doctype html><script>alert(1)</script>"))).toBeNull();
    expect(detectAvatarImageContentType(encoder.encode("GIF89a......"))).toBeNull();
    expect(detectAvatarImageContentType(new Uint8Array([0x89, 0x50, 0x4e]))).toBeNull();
    expect(detectAvatarImageContentType(new Uint8Array())).toBeNull();
  });
});

describe("validateAvatarFileCandidate", () => {
  it("accepts PNG, JPEG, and WebP within the 5 MB cap", () => {
    expect(validateAvatarFileCandidate({ type: "image/png", size: 1024 })).toEqual({ ok: true });
    expect(validateAvatarFileCandidate({ type: "image/jpeg", size: MAX_AVATAR_BYTES })).toEqual({
      ok: true,
    });
    expect(validateAvatarFileCandidate({ type: "image/webp", size: 512 })).toEqual({ ok: true });
  });

  it("rejects unsupported MIME types, empty files, and oversized files", () => {
    expect(validateAvatarFileCandidate({ type: "image/svg+xml", size: 128 }).ok).toBe(false);
    expect(validateAvatarFileCandidate({ type: "image/gif", size: 128 }).ok).toBe(false);
    expect(validateAvatarFileCandidate({ type: "image/png", size: 0 }).ok).toBe(false);
    expect(validateAvatarFileCandidate({ type: "image/png", size: MAX_AVATAR_BYTES + 1 }).ok).toBe(
      false,
    );
  });
});

describe("isAvatar", () => {
  it("accepts exact Avatar shapes with null or /api/avatars/ imageUrl and rejects unexpected fields or URLs", () => {
    expect(isAvatar({ initials: "AL", color: "#4f46e5", imageUrl: null })).toBe(true);
    expect(isAvatar({ initials: "AL", color: "#4f46e5", imageUrl: "/api/avatars/avt_1" })).toBe(
      true,
    );
    expect(isAvatar({ initials: "AL", color: "#4f46e5" })).toBe(false);
    expect(isAvatar({ initials: "AL", color: "#4f46e5", imageUrl: "https://evil.example/a.png" })).toBe(
      false,
    );
    expect(isAvatar({ initials: "AL", color: "#4f46e5", imageUrl: null, email: "a@b.c" })).toBe(
      false,
    );
  });
});
