import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_COUNT_ERROR,
  ATTACHMENT_ID_MAX_LENGTH,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "../../src/shared/attachments";
import {
  CHANNEL_SLUG_MAX_LENGTH,
  CLIENT_MESSAGE_ID_MAX_LENGTH,
  DISPLAY_NAME_MAX_LENGTH,
  HANDLE_MAX_LENGTH,
  HANDLE_MIN_LENGTH,
  MESSAGE_BODY_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  WORKSPACE_NAME_MAX_LENGTH,
  normalizeEmail,
  validateAddChannelMemberInput,
  validateAttachmentIds,
  validateChannelSlug,
  validateClientMessageId,
  validateCreateChannelInput,
  validateCreateInviteInput,
  validateDisplayName,
  validateEditMessageInput,
  validateEmail,
  validateHandle,
  validateNewHandle,
  validateInviteAcceptInput,
  validateInviteTokenInput,
  validateMemberUpdateInput,
  validateMessageBody,
  validateMessageComposition,
  validatePasswordChangeInput,
  validatePassword,
  validatePasswordResetAcceptInput,
  validateProfileUpdateInput,
  validateReadPositionInput,
  validateResetTokenInput,
  validateSendMessageInput,
  validateSignInInput,
  validateSetupInput,
  validateWorkspaceName,
  validateWorkspaceUpdateInput,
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
      "admin@1.2.3.4",
      "admin@example.123",
      "admin@[127.0.0.1]",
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

  it("refuses words that mention a whole Channel for a new User only", () => {
    for (const handle of ["channel", "here", "everyone"]) {
      expect(validateHandle(handle).ok).toBe(true);
      expect(validateNewHandle(handle)).toEqual({
        ok: false,
        message: `@${handle} mentions a whole channel. Choose another handle.`,
      });
    }
    expect(validateNewHandle("channels")).toEqual({ ok: true, value: "channels" });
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

describe("validateSignInInput", () => {
  it("normalizes the email and keeps the password intact", () => {
    expect(
      validateSignInInput({
        email: "  Admin@Example.Test  ",
        password: "  correct horse battery  ",
      }),
    ).toEqual({
      ok: true,
      values: { email: "admin@example.test", password: "  correct horse battery  ", code: null },
    });
  });

  it("requires a well-formed email and a non-empty password", () => {
    for (const email of ["", "   ", "not-an-email", "admin@", "@example.test"]) {
      const result = validateSignInInput({ email, password: "correct-horse-battery" });
      expect(result.ok, email).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields), email).toEqual(["email"]);
      }
    }

    for (const password of ["", undefined, null, 42]) {
      const result = validateSignInInput({ email: "admin@example.test", password });
      expect(result.ok, String(password)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields), String(password)).toEqual(["password"]);
        expect(result.fields.password).toMatch(/required/i);
      }
    }
  });

  it("takes the second step's code when there is one, and refuses one that can't be right", () => {
    const credentials = { email: "admin@example.test", password: "short" };
    expect(validateSignInInput({ ...credentials, code: "123 456" })).toMatchObject({
      ok: true,
      values: { code: { kind: "app" } },
    });
    for (const code of ["12345", "", 123456]) {
      expect(validateSignInInput({ ...credentials, code })).toMatchObject({
        ok: false,
        fields: { code: expect.any(String) },
      });
    }
  });

  it("does not apply account-creation password length rules to sign-in", () => {
    // A wrong short password is still a credential attempt, not a validation
    // error: the server must answer with the same generic failure.
    expect(validateSignInInput({ email: "admin@example.test", password: "short" })).toEqual({
      ok: true,
      values: { email: "admin@example.test", password: "short", code: null },
    });
  });

  it("reports every missing field without echoing submitted values", () => {
    const result = validateSignInInput({ email: "secret-address", password: "" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields).sort()).toEqual(["email", "password"]);
    expect(JSON.stringify(result.fields)).not.toContain("secret-address");
  });
});

describe("validateProfileUpdateInput", () => {
  it("accepts a trimmed display name and ignores unrelated fields", () => {
    expect(validateProfileUpdateInput({ displayName: "  Ada Lovelace  " })).toEqual({
      ok: true,
      values: { displayName: "Ada Lovelace" },
    });
    expect(validateProfileUpdateInput({ displayName: "Ada", theme: "dark" })).toEqual({
      ok: true,
      values: { displayName: "Ada" },
    });
  });

  it("rejects attempts to edit immutable Handle and email or change the password here", () => {
    const result = validateProfileUpdateInput({
      displayName: "Ada Lovelace",
      email: "new@example.test",
      handle: "new-handle",
      password: "another-password",
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields).sort()).toEqual(["email", "handle", "password"]);
    expect(result.fields.email).toMatch(/cannot be changed|not editable/i);
    expect(result.fields.handle).toMatch(/cannot be changed|not editable/i);
    expect(result.fields.password).toMatch(/password/i);
    const serialized = JSON.stringify(result.fields);
    expect(serialized).not.toContain("new@example.test");
    expect(serialized).not.toContain("new-handle");
    expect(serialized).not.toContain("another-password");
  });

  it("validates the display name with the shared display-name rules", () => {
    for (const displayName of ["", "   ", "x".repeat(DISPLAY_NAME_MAX_LENGTH + 1), "Ada\nLovelace"]) {
      const result = validateProfileUpdateInput({ displayName });
      expect(result.ok, JSON.stringify(displayName)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["displayName"]);
      }
    }
    const missing = validateProfileUpdateInput({ email: "new@example.test" });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(Object.keys(missing.fields).sort()).toEqual(["displayName", "email"]);
    }
  });
});

describe("validatePasswordChangeInput", () => {
  it("accepts a non-empty current password and a valid new password without trimming", () => {
    expect(
      validatePasswordChangeInput({
        currentPassword: "  old-password-123  ",
        newPassword: "  new-password-456  ",
      }),
    ).toEqual({
      ok: true,
      values: {
        currentPassword: "  old-password-123  ",
        newPassword: "  new-password-456  ",
      },
    });
  });

  it("requires the current password and enforces new-password creation rules", () => {
    for (const currentPassword of ["", undefined, null, 42]) {
      const result = validatePasswordChangeInput({
        currentPassword,
        newPassword: "new-password-456",
      });
      expect(result.ok, String(currentPassword)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["currentPassword"]);
        expect(result.fields.currentPassword).toMatch(/required/i);
      }
    }

    for (const newPassword of ["", "short", "x".repeat(257), undefined, null, 42]) {
      const result = validatePasswordChangeInput({
        currentPassword: "old-password-123",
        newPassword,
      });
      expect(result.ok, JSON.stringify(newPassword)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["newPassword"]);
      }
    }

    const tooShort = validatePasswordChangeInput({
      currentPassword: "old-password-123",
      newPassword: "short",
    });
    expect(tooShort.ok).toBe(false);
    if (!tooShort.ok) {
      expect(tooShort.fields.newPassword).toMatch(/at least 12/);
      expect(JSON.stringify(tooShort.fields)).not.toContain("short");
    }
  });

  it("reports both fields at once without echoing submitted passwords", () => {
    const result = validatePasswordChangeInput({ currentPassword: "", newPassword: "tiny" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields).sort()).toEqual(["currentPassword", "newPassword"]);
    expect(JSON.stringify(result.fields)).not.toContain("tiny");
  });
});

describe("validateCreateInviteInput", () => {
  it("normalizes the bound email", () => {
    expect(validateCreateInviteInput({ email: "  Invitee@Example.Test  " })).toEqual({
      ok: true,
      values: { email: "invitee@example.test" },
    });
  });

  it("rejects missing, non-string, and malformed emails without echoing them", () => {
    for (const email of ["", "   ", "not-an-email", "invitee@", "@example.test", undefined, null, 42]) {
      const result = validateCreateInviteInput({ email });
      expect(result.ok, String(email)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["email"]);
        expect(result.fields.email).toMatch(/email/i);
        if (typeof email === "string" && email.trim().length > 0) {
          expect(JSON.stringify(result.fields)).not.toContain(email.trim());
        }
      }
    }
  });
});

describe("validateInviteTokenInput", () => {
  it("trims a submitted token", () => {
    expect(validateInviteTokenInput({ token: "  inv_abc  " })).toEqual({
      ok: true,
      values: { token: "inv_abc" },
    });
  });

  it("requires a non-empty string token", () => {
    for (const token of ["", "   ", undefined, null, 42, ["inv_abc"]]) {
      const result = validateInviteTokenInput({ token });
      expect(result.ok, String(token)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["token"]);
        expect(result.fields.token).toMatch(/required/i);
      }
    }
  });
});

describe("validateInviteAcceptInput", () => {
  const valid = {
    token: "  inv_token  ",
    handle: "  new-member  ",
    displayName: "  New Member  ",
    password: "  correct horse battery  ",
  };

  it("returns normalized values without trimming the password", () => {
    expect(validateInviteAcceptInput(valid)).toEqual({
      ok: true,
      values: {
        token: "inv_token",
        handle: "new-member",
        displayName: "New Member",
        password: "  correct horse battery  ",
      },
    });
  });

  it("rejects attempts to supply or change the bound email", () => {
    const result = validateInviteAcceptInput({
      ...valid,
      email: "attacker@example.test",
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields)).toEqual(["email"]);
    expect(result.fields.email).toMatch(/invite|cannot be changed/i);
    expect(JSON.stringify(result.fields)).not.toContain("attacker@example.test");

    // Even a null/empty email field signals an attempt to override the binding.
    for (const email of ["", null]) {
      const attempt = validateInviteAcceptInput({ ...valid, email });
      expect(attempt.ok, String(email)).toBe(false);
      if (!attempt.ok) {
        expect(Object.keys(attempt.fields)).toEqual(["email"]);
      }
    }
  });

  it("validates token, Handle, display name, and password rules without echoing values", () => {
    const result = validateInviteAcceptInput({
      token: "",
      handle: "Bad Handle",
      displayName: "x".repeat(DISPLAY_NAME_MAX_LENGTH + 1),
      password: "short-pw",
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields).sort()).toEqual(["displayName", "handle", "password", "token"]);
    expect(result.fields.token).toMatch(/required/i);
    expect(result.fields.handle).toMatch(/2-32/);
    expect(result.fields.displayName).toMatch(/80/);
    expect(result.fields.password).toMatch(/at least 12/);
    const serialized = JSON.stringify(result.fields);
    expect(serialized).not.toContain("Bad Handle");
    expect(serialized).not.toContain("short-pw");
  });

  it("treats missing or non-string fields as missing", () => {
    const result = validateInviteAcceptInput({
      token: 42,
      handle: null,
      displayName: undefined,
      password: {},
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields).sort()).toEqual(["displayName", "handle", "password", "token"]);
  });

  it("enforces Handle and password boundaries", () => {
    const minHandle = validateInviteAcceptInput({ ...valid, handle: "ab" });
    expect(minHandle.ok).toBe(true);
    const maxHandle = validateInviteAcceptInput({ ...valid, handle: "a".repeat(HANDLE_MAX_LENGTH) });
    expect(maxHandle.ok).toBe(true);
    const shortHandle = validateInviteAcceptInput({ ...valid, handle: "a" });
    expect(shortHandle.ok).toBe(false);
    const minPassword = validateInviteAcceptInput({ ...valid, password: "p".repeat(PASSWORD_MIN_LENGTH) });
    expect(minPassword.ok).toBe(true);
    const tooShort = validateInviteAcceptInput({ ...valid, password: "p".repeat(PASSWORD_MIN_LENGTH - 1) });
    expect(tooShort.ok).toBe(false);
    const tooLong = validateInviteAcceptInput({ ...valid, password: "p".repeat(PASSWORD_MAX_LENGTH + 1) });
    expect(tooLong.ok).toBe(false);
  });
});

describe("validateWorkspaceUpdateInput", () => {
  it("trims and returns a valid Workspace name", () => {
    expect(validateWorkspaceUpdateInput({ name: "  Acme Engineering  " })).toEqual({
      ok: true,
      values: { name: "Acme Engineering" },
    });
    expect(validateWorkspaceUpdateInput({ name: "x".repeat(WORKSPACE_NAME_MAX_LENGTH) }).ok).toBe(true);
  });

  it("rejects missing, non-string, empty, overlong, and control-character names", () => {
    for (const name of [undefined, null, 42, ["Acme"], "", "   ", "x".repeat(81), "Acme\nTeam"]) {
      const result = validateWorkspaceUpdateInput({ name });
      expect(result.ok, String(name)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["name"]);
        expect(result.fields.name).toBeTruthy();
      }
    }
  });
});

describe("validateMemberUpdateInput", () => {
  it("accepts a role and/or status update", () => {
    expect(validateMemberUpdateInput({ role: "admin" })).toEqual({
      ok: true,
      values: { role: "admin", status: null },
    });
    expect(validateMemberUpdateInput({ status: "deactivated" })).toEqual({
      ok: true,
      values: { role: null, status: "deactivated" },
    });
    expect(validateMemberUpdateInput({ role: "member", status: "active" })).toEqual({
      ok: true,
      values: { role: "member", status: "active" },
    });
  });

  it("rejects an empty update and invalid role or status values", () => {
    const empty = validateMemberUpdateInput({});
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(Object.keys(empty.fields)).toEqual(["update"]);
    }

    for (const role of ["Admin", "owner", "", null, 1, ["admin"]]) {
      const result = validateMemberUpdateInput({ role });
      expect(result.ok, String(role)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["role"]);
        expect(result.fields.role).toMatch(/role/i);
      }
    }
    for (const status of ["Active", "inactive", "deleted", "", null, 1]) {
      const result = validateMemberUpdateInput({ status });
      expect(result.ok, String(status)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["status"]);
        expect(result.fields.status).toMatch(/status/i);
      }
    }
  });

  it("rejects attempts to change identity or set a password from member management", () => {
    const result = validateMemberUpdateInput({
      role: "member",
      email: "attacker@example.test",
      handle: "attacker",
      displayName: "Attacker",
      password: "new-password-value",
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
    ]);
    const serialized = JSON.stringify(result.fields);
    expect(serialized).not.toContain("attacker@example.test");
    expect(serialized).not.toContain("new-password-value");
  });
});

describe("validateResetTokenInput", () => {
  it("trims a submitted reset token", () => {
    expect(validateResetTokenInput({ token: "  rst_abc  " })).toEqual({
      ok: true,
      values: { token: "rst_abc" },
    });
  });

  it("requires a non-empty string token", () => {
    for (const token of ["", "   ", undefined, null, 42, ["rst_abc"]]) {
      const result = validateResetTokenInput({ token });
      expect(result.ok, String(token)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["token"]);
        expect(result.fields.token).toMatch(/required/i);
      }
    }
  });
});

describe("validatePasswordResetAcceptInput", () => {
  const valid = { token: "  rst_token  ", password: "  correct horse battery  " };

  it("returns normalized values without trimming the password", () => {
    expect(validatePasswordResetAcceptInput(valid)).toEqual({
      ok: true,
      values: { token: "rst_token", password: "  correct horse battery  " },
    });
  });

  it("rejects identity overrides and invalid passwords without echoing values", () => {
    const result = validatePasswordResetAcceptInput({
      token: "rst_token",
      password: "short-pw",
      email: "attacker@example.test",
      handle: "attacker",
      displayName: "Attacker",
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
    ]);
    expect(result.fields.password).toMatch(/at least 12/);
    const serialized = JSON.stringify(result.fields);
    expect(serialized).not.toContain("attacker@example.test");
    expect(serialized).not.toContain("short-pw");
  });

  it("requires token and password and enforces password boundaries", () => {
    const missing = validatePasswordResetAcceptInput({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(Object.keys(missing.fields).sort()).toEqual(["password", "token"]);
      expect(missing.fields.token).toMatch(/required/i);
    }
    expect(
      validatePasswordResetAcceptInput({ token: "rst_token", password: "p".repeat(PASSWORD_MIN_LENGTH) })
        .ok,
    ).toBe(true);
    expect(
      validatePasswordResetAcceptInput({
        token: "rst_token",
        password: "p".repeat(PASSWORD_MIN_LENGTH - 1),
      }).ok,
    ).toBe(false);
    expect(
      validatePasswordResetAcceptInput({
        token: "rst_token",
        password: "p".repeat(PASSWORD_MAX_LENGTH + 1),
      }).ok,
    ).toBe(false);
    expect(
      validatePasswordResetAcceptInput({ token: 42, password: null }).ok,
    ).toBe(false);
  });
});

describe("Channel slug validation", () => {
  it("accepts 1 to 50 lowercase letters, digits, or hyphens and normalizes case and whitespace", () => {
    expect(validateChannelSlug("project-updates")).toEqual({
      ok: true,
      value: "project-updates",
    });
    expect(validateChannelSlug("  Project-Updates  ")).toEqual({
      ok: true,
      value: "project-updates",
    });
    expect(validateChannelSlug("a")).toEqual({ ok: true, value: "a" });
    expect(validateChannelSlug("123")).toEqual({ ok: true, value: "123" });
    expect(validateChannelSlug("x".repeat(CHANNEL_SLUG_MAX_LENGTH))).toEqual({
      ok: true,
      value: "x".repeat(CHANNEL_SLUG_MAX_LENGTH),
    });
    // `general` is reserved, but names that merely contain it are not.
    expect(validateChannelSlug("general-2").ok).toBe(true);
    expect(validateChannelSlug("general-announcements").ok).toBe(true);
  });

  it("rejects empty, overlong, reserved, and malformed slugs", () => {
    expect(validateChannelSlug("").ok).toBe(false);
    expect(validateChannelSlug("   ").ok).toBe(false);
    expect(validateChannelSlug("x".repeat(CHANNEL_SLUG_MAX_LENGTH + 1)).ok).toBe(false);
    expect(validateChannelSlug("general").ok).toBe(false);
    expect(validateChannelSlug("  GENERAL  ").ok).toBe(false);
    for (const malformed of [
      "has space",
      "under_score",
      "dot.name",
      "slash/name",
      "hash#name",
      "emoji-🙂",
      "café",
      "line\nbreak",
      "tab\tname",
    ]) {
      expect(validateChannelSlug(malformed).ok, JSON.stringify(malformed)).toBe(false);
    }
    expect(errorMessage(validateChannelSlug(""))).toMatch(/required/i);
    expect(errorMessage(validateChannelSlug("x".repeat(51)))).toMatch(/50/);
    expect(errorMessage(validateChannelSlug("general"))).toMatch(/reserved/i);
    expect(errorMessage(validateChannelSlug("Bad Slug"))).toMatch(/lowercase letters, digits, or hyphens/i);
  });
});

describe("validateCreateChannelInput", () => {
  it("returns normalized slug and visibility", () => {
    expect(validateCreateChannelInput({ slug: "  Project-News  ", visibility: "public" })).toEqual({
      ok: true,
      values: { slug: "project-news", visibility: "public" },
    });
    expect(validateCreateChannelInput({ slug: "leadership", visibility: "private" })).toEqual({
      ok: true,
      values: { slug: "leadership", visibility: "private" },
    });
  });

  it("requires a valid slug and a public or private visibility", () => {
    const missing = validateCreateChannelInput({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(Object.keys(missing.fields).sort()).toEqual(["slug", "visibility"]);
      expect(missing.fields.slug).toMatch(/required/i);
      expect(missing.fields.visibility).toMatch(/public or private/i);
    }
    for (const visibility of [undefined, "", "secret", "PUBLIC", 42, null]) {
      const result = validateCreateChannelInput({ slug: "valid-slug", visibility });
      expect(result.ok, String(visibility)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["visibility"]);
      }
    }
    const reserved = validateCreateChannelInput({ slug: "General", visibility: "public" });
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) {
      expect(Object.keys(reserved.fields)).toEqual(["slug"]);
      expect(reserved.fields.slug).toMatch(/reserved/i);
    }
  });

  it("rejects attempts to set unsupported Channel fields without echoing values", () => {
    const result = validateCreateChannelInput({
      slug: "valid-slug",
      visibility: "public",
      name: "Secret Display Name",
      isGeneral: true,
      topic: "Secret Topic",
      description: "Secret Description",
      ownerId: "usr_attacker",
      archived: true,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(Object.keys(result.fields).sort()).toEqual([
      "archived",
      "description",
      "isGeneral",
      "name",
      "ownerId",
      "topic",
    ]);
    for (const message of Object.values(result.fields)) {
      expect(message).toBeDefined();
    }
    const serialized = JSON.stringify(result.fields);
    expect(serialized).not.toContain("Secret Display Name");
    expect(serialized).not.toContain("Secret Topic");
    expect(serialized).not.toContain("Secret Description");
    expect(serialized).not.toContain("usr_attacker");
  });
});

describe("validateAddChannelMemberInput", () => {
  it("returns a trimmed userId", () => {
    expect(validateAddChannelMemberInput({ userId: "  usr_abc123  " })).toEqual({
      ok: true,
      values: { userId: "usr_abc123" },
    });
  });

  it("requires a non-empty string userId and rejects Channel-role fields", () => {
    for (const userId of ["", "   ", undefined, null, 42, ["usr_abc"]]) {
      const result = validateAddChannelMemberInput({ userId });
      expect(result.ok, String(userId)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["userId"]);
        expect(result.fields.userId).toMatch(/choose a member/i);
      }
    }
    const withRole = validateAddChannelMemberInput({
      userId: "usr_abc123",
      role: "owner",
    });
    expect(withRole.ok).toBe(false);
    if (!withRole.ok) {
      expect(Object.keys(withRole.fields)).toEqual(["role"]);
      expect(withRole.fields.role).toMatch(/no per-Channel roles/i);
    }
  });
});

describe("message body validation", () => {
  it("accepts non-empty text and counts the 10,000-character limit in Unicode code points", () => {
    expect(validateMessageBody("Hello team")).toEqual({ ok: true, value: "Hello team" });
    // Surrounding spaces and newlines are preserved in canonical source text.
    expect(validateMessageBody("  line one\nline two  ")).toEqual({
      ok: true,
      value: "  line one\nline two  ",
    });
    expect(validateMessageBody("x".repeat(MESSAGE_BODY_MAX_LENGTH))).toEqual({
      ok: true,
      value: "x".repeat(MESSAGE_BODY_MAX_LENGTH),
    });
    // Astral emoji count as one code point each even though they are two UTF-16 units.
    expect(validateMessageBody("🙂".repeat(MESSAGE_BODY_MAX_LENGTH))).toEqual({
      ok: true,
      value: "🙂".repeat(MESSAGE_BODY_MAX_LENGTH),
    });
  });

  it("rejects empty, whitespace-only, overlong, and non-string bodies without echoing content", () => {
    for (const body of ["", "   ", " \n\t ", "\u00a0\u00a0"]) {
      const result = validateMessageBody(body);
      expect(result.ok, JSON.stringify(body)).toBe(false);
      if (!result.ok) {
        expect(result.message).toMatch(/enter a message/i);
      }
    }

    const overlong = "SECRET_MESSAGE_VALUE " + "x".repeat(MESSAGE_BODY_MAX_LENGTH - 20);
    const tooLong = validateMessageBody(overlong);
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.message).toMatch(/10,000/);
      expect(tooLong.message).not.toContain("SECRET_MESSAGE_VALUE");
    }
    expect(validateMessageBody("🙂".repeat(MESSAGE_BODY_MAX_LENGTH + 1)).ok).toBe(false);
    expect(validateMessageBody(42 as unknown as string).ok).toBe(false);
  });
});

describe("client message ID validation", () => {
  it("accepts opaque client-generated keys within the length and character limits", () => {
    for (const clientMessageId of [
      "550e8400-e29b-41d4-a716-446655440000",
      "client:key_1.2-3",
      "A".repeat(CLIENT_MESSAGE_ID_MAX_LENGTH),
    ]) {
      expect(validateClientMessageId(clientMessageId), clientMessageId).toEqual({
        ok: true,
        value: clientMessageId,
      });
    }
  });

  it("rejects missing, malformed, whitespace, and overlong keys", () => {
    for (const clientMessageId of [
      "",
      "   ",
      "has space",
      "bad/slash",
      "bad+plus",
      "line\nbreak",
      "x".repeat(CLIENT_MESSAGE_ID_MAX_LENGTH + 1),
      undefined,
      42,
    ]) {
      expect(validateClientMessageId(clientMessageId as unknown as string).ok, String(clientMessageId)).toBe(
        false,
      );
    }
  });
});

describe("validateSendMessageInput", () => {
  it("returns the canonical body, client message ID, and Attachment IDs", () => {
    expect(
      validateSendMessageInput({
        body: "  Hello\nworld  ",
        clientMessageId: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).toEqual({
      ok: true,
      values: {
        body: "  Hello\nworld  ",
        clientMessageId: "550e8400-e29b-41d4-a716-446655440000",
        attachmentIds: [],
      },
    });
    expect(
      validateSendMessageInput({
        body: "Hi",
        clientMessageId: "key-1",
        attachmentIds: ["att_one", "att_two"],
      }),
    ).toEqual({
      ok: true,
      values: { body: "Hi", clientMessageId: "key-1", attachmentIds: ["att_one", "att_two"] },
    });
  });

  it("allows Attachment-only Messages with empty, whitespace-only, or omitted bodies", () => {
    for (const body of ["", "   ", " \n\t ", "\u00a0\u00a0", undefined]) {
      const result = validateSendMessageInput({
        ...(body === undefined ? {} : { body }),
        clientMessageId: "key-1",
        attachmentIds: ["att_one"],
      });
      expect(result.ok, JSON.stringify(body)).toBe(true);
      if (result.ok) {
        expect(result.values).toEqual({
          body: "",
          clientMessageId: "key-1",
          attachmentIds: ["att_one"],
        });
      }
    }

    // Text plus Attachments preserves the text exactly.
    expect(
      validateSendMessageInput({
        body: "  caption\n",
        clientMessageId: "key-1",
        attachmentIds: ["att_one"],
      }),
    ).toEqual({
      ok: true,
      values: { body: "  caption\n", clientMessageId: "key-1", attachmentIds: ["att_one"] },
    });

    // A non-string body is still rejected even when Attachments are present.
    const nonString = validateSendMessageInput({
      body: 42,
      clientMessageId: "key-1",
      attachmentIds: ["att_one"],
    });
    expect(nonString.ok).toBe(false);
    if (!nonString.ok) {
      expect(Object.keys(nonString.fields)).toEqual(["body"]);
    }
  });

  it("reports body, Attachment ID, and client message ID field errors without echoing submitted values", () => {
    const result = validateSendMessageInput({
      body: "SECRET_BODY",
      clientMessageId: "bad key",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fields).sort()).toEqual(["clientMessageId"]);
      expect(result.fields.clientMessageId).toMatch(/only letters, digits/i);
      expect(JSON.stringify(result.fields)).not.toContain("SECRET_BODY");
    }

    const missing = validateSendMessageInput({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(Object.keys(missing.fields).sort()).toEqual(["body", "clientMessageId"]);
      expect(missing.fields.body).toMatch(/enter a message/i);
      expect(missing.fields.clientMessageId).toMatch(/required/i);
    }

    const badAttachments = validateSendMessageInput({
      body: "Hello",
      clientMessageId: "key-1",
      attachmentIds: ["SECRET_ATTACHMENT_VALUE", "bad id"],
    });
    expect(badAttachments.ok).toBe(false);
    if (!badAttachments.ok) {
      expect(Object.keys(badAttachments.fields)).toEqual(["attachmentIds"]);
      expect(badAttachments.fields.attachmentIds).not.toContain("SECRET_ATTACHMENT_VALUE");
    }

    const tooMany = validateSendMessageInput({
      body: "Hello",
      clientMessageId: "key-1",
      attachmentIds: Array.from(
        { length: MAX_ATTACHMENTS_PER_MESSAGE + 1 },
        (_value, index) => `att_${index + 1}`,
      ),
    });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) {
      expect(Object.keys(tooMany.fields)).toEqual(["attachmentIds"]);
      expect(tooMany.fields.attachmentIds).toBe(ATTACHMENT_COUNT_ERROR);
    }

    const duplicate = validateSendMessageInput({
      body: "Hello",
      clientMessageId: "key-1",
      attachmentIds: ["att_one", "att_one"],
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(Object.keys(duplicate.fields)).toEqual(["attachmentIds"]);
      expect(duplicate.fields.attachmentIds).toMatch(/unique/i);
    }
  });

  it("rejects standalone whitespace and a body root reference while accepting valid Attachments", () => {
    const whitespace = validateSendMessageInput({
      body: "  \n ",
      clientMessageId: "key-1",
    });
    expect(whitespace.ok).toBe(false);
    if (!whitespace.ok) {
      expect(Object.keys(whitespace.fields)).toEqual(["body"]);
    }

    const rootReference = validateSendMessageInput({
      body: "Hello",
      clientMessageId: "key-1",
      rootMessageId: "msg_parent",
    });
    expect(rootReference.ok).toBe(false);
    if (!rootReference.ok) {
      expect(Object.keys(rootReference.fields)).toEqual(["rootMessageId"]);
      expect(rootReference.fields.rootMessageId).toMatch(/replies/i);
    }

    const attachmentOnly = validateSendMessageInput({
      body: "",
      clientMessageId: "key-1",
      attachmentIds: ["att_one"],
    });
    expect(attachmentOnly.ok).toBe(true);
  });
});

describe("validateAttachmentIds", () => {
  it("accepts zero to ten unique opaque IDs and treats an absent field as none", () => {
    expect(validateAttachmentIds(undefined)).toEqual({ ok: true, value: [] });
    expect(validateAttachmentIds(null)).toEqual({ ok: true, value: [] });
    expect(validateAttachmentIds([])).toEqual({ ok: true, value: [] });
    const ten = Array.from(
      { length: MAX_ATTACHMENTS_PER_MESSAGE },
      (_value, index) => `att_${index + 1}`,
    );
    expect(validateAttachmentIds(ten)).toEqual({ ok: true, value: ten });
    expect(validateAttachmentIds(["att_one", "a.b:c-d_e"])).toEqual({
      ok: true,
      value: ["att_one", "a.b:c-d_e"],
    });
  });

  it("rejects too many, duplicate, malformed, and non-string IDs without echoing values", () => {
    const tooMany = validateAttachmentIds(
      Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_value, index) => `att_${index + 1}`),
    );
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) {
      expect(tooMany.message).toBe(ATTACHMENT_COUNT_ERROR);
    }

    const duplicate = validateAttachmentIds(["att_one", "att_one"]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.message).toMatch(/unique/i);
    }

    for (const value of [
      "att_one",
      42,
      ["att_one", 42],
      ["att_one", ""],
      ["att_one", "bad/id"],
      ["att_one", "bad id"],
      ["att_one", "SECRET_ATTACHMENT_" + "x".repeat(ATTACHMENT_ID_MAX_LENGTH)],
    ] as unknown[]) {
      const result = validateAttachmentIds(value);
      expect(result.ok, JSON.stringify(value)).toBe(false);
      if (!result.ok) {
        expect(result.message).not.toContain("bad/id");
        expect(result.message).not.toContain("SECRET_ATTACHMENT");
      }
    }
  });
});

describe("validateMessageComposition", () => {
  it("requires text alone and allows empty or whitespace-only bodies with Attachments", () => {
    expect(validateMessageComposition("  Hello  ", 0)).toEqual({ ok: true, value: "  Hello  " });
    expect(validateMessageComposition("  Hello  ", 2)).toEqual({ ok: true, value: "  Hello  " });
    expect(validateMessageComposition(undefined, 1)).toEqual({ ok: true, value: "" });
    for (const empty of ["", "   ", " \n\t ", "\u00a0\u00a0"]) {
      const withoutAttachments = validateMessageComposition(empty, 0);
      expect(withoutAttachments.ok, JSON.stringify(empty)).toBe(false);
      if (!withoutAttachments.ok) {
        expect(withoutAttachments.message).toMatch(/enter a message/i);
      }
      expect(validateMessageComposition(empty, 1)).toEqual({ ok: true, value: "" });
    }
    expect(validateMessageComposition(undefined, 0).ok).toBe(false);
    expect(validateMessageComposition(42, 1).ok).toBe(false);
    expect(validateMessageComposition("x".repeat(MESSAGE_BODY_MAX_LENGTH + 1), 1).ok).toBe(false);
    expect(validateMessageComposition("x".repeat(MESSAGE_BODY_MAX_LENGTH), 0).ok).toBe(true);
  });
});

describe("validateEditMessageInput", () => {
  it("accepts canonical body text and preserves surrounding whitespace", () => {
    expect(validateEditMessageInput({ body: "  Edited\nbody  " })).toEqual({
      ok: true,
      values: { body: "  Edited\nbody  " },
    });
    expect(validateEditMessageInput({ body: "x".repeat(MESSAGE_BODY_MAX_LENGTH) })).toEqual({
      ok: true,
      values: { body: "x".repeat(MESSAGE_BODY_MAX_LENGTH) },
    });
    expect(validateEditMessageInput({ body: "🙂".repeat(MESSAGE_BODY_MAX_LENGTH) })).toEqual({
      ok: true,
      values: { body: "🙂".repeat(MESSAGE_BODY_MAX_LENGTH) },
    });
  });

  it("accepts empty and whitespace-only edits syntactically so Attachments can decide validity", () => {
    // The route cannot know whether the Message has Attachments, so it forwards
    // an empty body; the Workspace DO allows it only for Attachment Messages.
    expect(validateEditMessageInput({ body: "" })).toEqual({ ok: true, values: { body: "" } });
    expect(validateEditMessageInput({ body: "   " })).toEqual({ ok: true, values: { body: "" } });
    expect(validateEditMessageInput({ body: " \n\t " })).toEqual({ ok: true, values: { body: "" } });
    expect(validateEditMessageInput({ body: "\u00a0\u00a0" })).toEqual({
      ok: true,
      values: { body: "" },
    });
  });

  it("rejects missing, non-string, and overlong bodies without echoing values", () => {
    for (const body of [undefined, null, 42] as unknown[]) {
      const result = validateEditMessageInput({ body });
      expect(result.ok, JSON.stringify(body)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["body"]);
        expect(result.fields.body).toMatch(/message/i);
      }
    }

    const overlong = "SECRET_EDIT_VALUE " + "x".repeat(MESSAGE_BODY_MAX_LENGTH - 17);
    const tooLong = validateEditMessageInput({ body: overlong });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.fields.body).toMatch(/10,000/);
      expect(JSON.stringify(tooLong.fields)).not.toContain("SECRET_EDIT_VALUE");
    }
    expect(validateEditMessageInput({ body: "🙂".repeat(MESSAGE_BODY_MAX_LENGTH + 1) }).ok).toBe(false);
  });

  it("rejects every field other than body so immutable Message identity and Attachments cannot be changed", () => {
    const result = validateEditMessageInput({
      body: "Edited text",
      clientMessageId: "replacement-key",
      conversationId: "cnv_other",
      rootMessageId: "msg_root",
      authorId: "usr_other",
      sequence: 99,
      createdAt: "2020-01-01T00:00:00.000Z",
      editedAt: "2020-01-01T00:00:00.000Z",
      deletedAt: "2020-01-01T00:00:00.000Z",
      attachmentIds: ["att_1"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fields).sort()).toEqual([
        "attachmentIds",
        "authorId",
        "clientMessageId",
        "conversationId",
        "createdAt",
        "deletedAt",
        "editedAt",
        "rootMessageId",
        "sequence",
      ]);
      for (const message of Object.values(result.fields)) {
        expect(message).toMatch(/only the message body/i);
      }
      expect(JSON.stringify(result.fields)).not.toContain("Edited text");
    }

    // Missing or non-object input never leaks an unexpected field silently.
    expect(validateEditMessageInput({}).ok).toBe(false);
    expect(validateEditMessageInput({ editedAt: null }).ok).toBe(false);
  });
});

describe("validateReadPositionInput", () => {
  it("accepts an omitted sequence (advance to the newest Message) and non-negative integer sequences", () => {
    expect(validateReadPositionInput({})).toEqual({ ok: true, values: { sequence: null, seenRevision: null } });
    expect(validateReadPositionInput({ sequence: undefined })).toEqual({
      ok: true,
      values: { sequence: null, seenRevision: null },
    });
    expect(validateReadPositionInput({ sequence: null })).toEqual({
      ok: true,
      values: { sequence: null, seenRevision: null },
    });
    expect(validateReadPositionInput({ sequence: 0 })).toEqual({
      ok: true,
      values: { sequence: 0, seenRevision: null },
    });
    expect(validateReadPositionInput({ sequence: 42 })).toEqual({
      ok: true,
      values: { sequence: 42, seenRevision: null },
    });
  });

  it("rejects negative, fractional, non-numeric, and unsafe sequences without echoing values", () => {
    for (const sequence of [-1, 1.5, "3", true, {}, [], Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const result = validateReadPositionInput({ sequence });
      expect(result.ok, JSON.stringify(sequence)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["sequence"]);
        expect(result.fields.sequence).toMatch(/sequence/i);
      }
    }
  });

  it("rejects every field other than sequence so read positions cannot be changed for others", () => {
    const result = validateReadPositionInput({
      sequence: 5,
      userId: "usr_other",
      conversationId: "cnv_other",
      readSequence: 99,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fields).sort()).toEqual([
        "conversationId",
        "readSequence",
        "userId",
      ]);
    }
  });
});
