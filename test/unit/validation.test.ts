import { describe, expect, it } from "vitest";

import {
  DISPLAY_NAME_MAX_LENGTH,
  HANDLE_MAX_LENGTH,
  HANDLE_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  WORKSPACE_NAME_MAX_LENGTH,
  normalizeEmail,
  validateDisplayName,
  validateEmail,
  validateHandle,
  validatePassword,
  validateSetupInput,
  validateWorkspaceName,
} from "../../src/shared/validation";

function errorMessage(result: { ok: boolean; message?: string }): string {
  return result.ok ? "" : (result.message ?? "");
}

describe("Workspace name validation", () => {
  it("accepts 1 to 80 characters and trims surrounding whitespace", () => {
    expect(validateWorkspaceName("Acme Team")).toEqual({ ok: true, value: "Acme Team" });
    expect(validateWorkspaceName("  Acme  ")).toEqual({ ok: true, value: "Acme" });
    expect(validateWorkspaceName("A")).toEqual({ ok: true, value: "A" });
    expect(validateWorkspaceName("x".repeat(WORKSPACE_NAME_MAX_LENGTH))).toEqual({
      ok: true,
      value: "x".repeat(WORKSPACE_NAME_MAX_LENGTH),
    });
    // Character count follows Unicode code points, matching SQLite length().
    expect(validateWorkspaceName("🙂".repeat(WORKSPACE_NAME_MAX_LENGTH))).toEqual({
      ok: true,
      value: "🙂".repeat(WORKSPACE_NAME_MAX_LENGTH),
    });
  });

  it("rejects empty, whitespace-only, overlong, and control-character names", () => {
    expect(validateWorkspaceName("").ok).toBe(false);
    expect(validateWorkspaceName("   ").ok).toBe(false);
    expect(validateWorkspaceName("x".repeat(WORKSPACE_NAME_MAX_LENGTH + 1)).ok).toBe(false);
    expect(validateWorkspaceName("🙂".repeat(WORKSPACE_NAME_MAX_LENGTH + 1)).ok).toBe(false);
    expect(validateWorkspaceName("Acme\nTeam").ok).toBe(false);
    expect(validateWorkspaceName("Acme\u0000Team").ok).toBe(false);
    expect(errorMessage(validateWorkspaceName(""))).toMatch(/required/i);
    expect(errorMessage(validateWorkspaceName("x".repeat(81)))).toMatch(/80/);
  });
});

describe("display name validation", () => {
  it("accepts 1 to 80 characters, non-unique, and trims surrounding whitespace", () => {
    expect(validateDisplayName("Ada Lovelace")).toEqual({ ok: true, value: "Ada Lovelace" });
    expect(validateDisplayName("  Ada  ")).toEqual({ ok: true, value: "Ada" });
    expect(validateDisplayName("Ada  Lovelace")).toEqual({ ok: true, value: "Ada  Lovelace" });
    expect(validateDisplayName("x".repeat(DISPLAY_NAME_MAX_LENGTH)).ok).toBe(true);
  });

  it("rejects empty, overlong, and control-character names", () => {
    expect(validateDisplayName("").ok).toBe(false);
    expect(validateDisplayName("  ").ok).toBe(false);
    expect(validateDisplayName("x".repeat(DISPLAY_NAME_MAX_LENGTH + 1)).ok).toBe(false);
    expect(validateDisplayName("Ada\nLovelace").ok).toBe(false);
    expect(errorMessage(validateDisplayName(""))).toMatch(/required/i);
    expect(errorMessage(validateDisplayName("x".repeat(81)))).toMatch(/80/);
  });
});

describe("email validation", () => {
  it("normalizes and accepts valid addresses", () => {
    expect(normalizeEmail("  Admin@Example.Test ")).toBe("admin@example.test");
    expect(validateEmail("  Admin@Example.Test ")).toEqual({ ok: true, value: "admin@example.test" });
    expect(validateEmail("first.last+tag@sub.example.co").ok).toBe(true);
    expect(validateEmail("admin@example.test").ok).toBe(true);
    expect(validateEmail("a".repeat(64) + "@example.test").ok).toBe(true);
  });

  it("rejects missing, malformed, whitespace-containing, and overlong addresses", () => {
    for (const invalid of [
      "",
      "   ",
      "no-at-sign",
      "admin@",
      "@example.test",
      "admin@example",
      "admin@.example.test",
      "admin@example..test",
      "admin@example.test.",
      "admin name@example.test",
      "admin@exa mple.test",
      "admin@@example.test",
      "a".repeat(65) + "@example.test",
      "a".repeat(250) + "@example.test",
    ]) {
      expect(validateEmail(invalid).ok, invalid).toBe(false);
    }
    expect(errorMessage(validateEmail(""))).toMatch(/required/i);
    expect(errorMessage(validateEmail("nope"))).toMatch(/valid email/i);
  });
});

describe("handle validation", () => {
  it("accepts 2 to 32 lowercase letters, digits, underscores, or hyphens", () => {
    expect(validateHandle("ab")).toEqual({ ok: true, value: "ab" });
    expect(validateHandle("  admin_user-1  ")).toEqual({ ok: true, value: "admin_user-1" });
    expect(validateHandle("a".repeat(HANDLE_MIN_LENGTH))).toEqual({
      ok: true,
      value: "a".repeat(HANDLE_MIN_LENGTH),
    });
    expect(validateHandle("a".repeat(HANDLE_MAX_LENGTH))).toEqual({
      ok: true,
      value: "a".repeat(HANDLE_MAX_LENGTH),
    });
  });

  it("rejects uppercase, invalid characters, and out-of-range lengths", () => {
    for (const invalid of [
      "",
      "   ",
      "a",
      "a".repeat(HANDLE_MAX_LENGTH + 1),
      "Admin",
      "admin user",
      "admin.user",
      "admin@user",
      "admín",
      "admin/user",
    ]) {
      expect(validateHandle(invalid).ok, invalid).toBe(false);
    }
    expect(errorMessage(validateHandle("a"))).toMatch(/2-32/);
    expect(errorMessage(validateHandle("Admin"))).toMatch(/2-32/);
  });
});

describe("password validation", () => {
  it("accepts 12 to 256 characters without composition rules or trimming", () => {
    expect(validatePassword("correct-horse")).toEqual({ ok: true, value: "correct-horse" });
    expect(validatePassword("  spaced pass  ")).toEqual({ ok: true, value: "  spaced pass  " });
    expect(validatePassword("x".repeat(PASSWORD_MIN_LENGTH))).toEqual({
      ok: true,
      value: "x".repeat(PASSWORD_MIN_LENGTH),
    });
    expect(validatePassword("x".repeat(PASSWORD_MAX_LENGTH))).toEqual({
      ok: true,
      value: "x".repeat(PASSWORD_MAX_LENGTH),
    });
    expect(validatePassword("🙂".repeat(PASSWORD_MIN_LENGTH))).toEqual({
      ok: true,
      value: "🙂".repeat(PASSWORD_MIN_LENGTH),
    });
  });

  it("rejects passwords that are too short or too long", () => {
    expect(validatePassword("").ok).toBe(false);
    expect(validatePassword("x".repeat(PASSWORD_MIN_LENGTH - 1)).ok).toBe(false);
    expect(validatePassword("x".repeat(PASSWORD_MAX_LENGTH + 1)).ok).toBe(false);
    expect(validatePassword("🙂".repeat(PASSWORD_MAX_LENGTH + 1)).ok).toBe(false);
    expect(errorMessage(validatePassword(""))).toMatch(/required/i);
    expect(errorMessage(validatePassword("short"))).toMatch(/at least 12/);
    expect(errorMessage(validatePassword("x".repeat(257)))).toMatch(/256/);
  });
});

describe("validateSetupInput", () => {
  const valid = {
    setupToken: "  setup_abc  ",
    workspaceName: "  Acme Team  ",
    email: "  Admin@Example.Test  ",
    handle: "  admin_user  ",
    displayName: "  Ada Lovelace  ",
    password: "correct-horse-battery",
  };

  it("returns normalized values for a valid setup form", () => {
    expect(validateSetupInput(valid)).toEqual({
      ok: true,
      values: {
        setupToken: "setup_abc",
        workspaceName: "Acme Team",
        email: "admin@example.test",
        handle: "admin_user",
        displayName: "Ada Lovelace",
        password: "correct-horse-battery",
      },
    });
  });

  it("reports all invalid fields at once without echoing submitted secrets", () => {
    const result = validateSetupInput({
      setupToken: "",
      workspaceName: "",
      email: "not-an-email",
      handle: "Admin",
      displayName: "x".repeat(81),
      password: "short-pw",
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields).sort()).toEqual([
      "displayName",
      "email",
      "handle",
      "password",
      "setupToken",
      "workspaceName",
    ]);
    // Error messages never reflect the submitted values.
    const serialized = JSON.stringify(result.fields);
    expect(serialized).not.toContain("short-pw");
    expect(serialized).not.toContain("Admin");
    expect(serialized).not.toContain("not-an-email");
  });

  it("treats missing or non-string fields as missing", () => {
    const result = validateSetupInput({ setupToken: 42, workspaceName: null, email: ["a"], handle: {}, displayName: undefined, password: true });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields).sort()).toEqual([
      "displayName",
      "email",
      "handle",
      "password",
      "setupToken",
      "workspaceName",
    ]);
    expect(result.fields.setupToken).toMatch(/required/i);
    expect(result.fields.password).toMatch(/required/i);
  });
});
