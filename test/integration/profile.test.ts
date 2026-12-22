import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  joinViaInvite,
  parseSetCookie,
  pollUntil,
  startApp,
  uniquePassword,
  type RunningApp,
  type SetupInput,
  type StartAppOptions,
} from "../harness";
import type { ApiErrorBody, AuthSessionResponse, PasswordChangeResponse } from "../../src/shared/api";
import { findDataDirBytes } from "./data-dir";

async function withApp<T>(
  fn: (app: RunningApp) => Promise<T>,
  options?: StartAppOptions,
): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

function setupInput(overrides: Partial<SetupInput> = {}): Partial<SetupInput> {
  return {
    workspaceName: "Profile Test Workspace",
    email: "profile-admin@example.test",
    handle: "profile-admin",
    displayName: "Profile Admin",
    password: uniquePassword("profile-password"),
    ...overrides,
  };
}

describe("profile display name", () => {
  it("updates the display name, refreshes the session cookie, and keeps Handle and email immutable", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const before = setup.response.json<AuthSessionResponse>();
      const tokenBefore = setup.client.jar.get("confab_session") ?? "";

      const response = await setup.client.patch("/api/auth/me", {
        json: { displayName: "  Ada Byron  " },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const updated = response.json<AuthSessionResponse>();
      expect(updated.user.displayName).toBe("Ada Byron");
      // The derived Avatar initials follow the new display name; the color still comes from the Handle.
      expect(updated.user.avatar).toEqual({
        initials: "AB",
        color: before.user.avatar.color,
        imageUrl: null,
      });
      expect(updated.user.id).toBe(before.user.id);
      expect(updated.user.handle).toBe(before.user.handle);
      expect(updated.user.email).toBe(before.user.email);
      expect(updated.user.createdAt).toBe(before.user.createdAt);
      expect(updated.membership).toEqual(before.membership);
      expect(updated.workspace).toEqual(before.workspace);
      expect(updated.generalChannel).toEqual(before.generalChannel);
      expect(updated.capabilities).toEqual(before.capabilities);

      // The request rolls the 30-day session and re-issues the same opaque token.
      expect(response.setCookies).toHaveLength(1);
      const refreshed = parseSetCookie(response.setCookies[0] ?? "");
      expect(refreshed).toMatchObject({
        name: "confab_session",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 2_592_000,
      });
      expect(refreshed?.value).toBe(tokenBefore);
      expect(response.bodyText).not.toContain(tokenBefore);

      // The change is read back through the same session.
      const me = await setup.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>()).toEqual({ ...updated, adminReset: null });

      // Secrets are never echoed or logged.
      const logs = app.logs.combined.text;
      expect(logs).not.toContain(setup.input.password);
      expect(logs).not.toContain(tokenBefore);
      expect(logs).not.toContain("pbkdf2");
      expect(response.bodyText).not.toContain("pbkdf2");
      expect(response.bodyText).not.toContain("tokenHash");
    });
  });

  it("accepts boundary-length and unicode display names", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);

      for (const displayName of ["A", `${"D".repeat(79)}🙂`, "🙂".repeat(80), "Ada  Lovelace"]) {
        const response = await setup.client.patch("/api/auth/me", { json: { displayName } });
        expect(response.status, displayName).toBe(200);
        expect(response.json<AuthSessionResponse>().user.displayName, displayName).toBe(displayName);
        expect(response.json<AuthSessionResponse>().user.handle).toBe(setup.input.handle);
      }
    });
  });

  it("persists a display name change across a restart", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-profile-persist-"));
    try {
      const first = await startApp({ dataDir });
      let cookie = "";
      try {
        const setup = await completeFirstRunSetup(first, setupInput());
        expect(setup.response.status).toBe(201);
        cookie = setup.client.jar.get("confab_session") ?? "";
        const patched = await setup.client.patch("/api/auth/me", {
          json: { displayName: "Persisted Name" },
        });
        expect(patched.status).toBe(200);
        expect(patched.json<AuthSessionResponse>().user.displayName).toBe("Persisted Name");
      } finally {
        await first.stop();
      }

      const second = await startApp({ dataDir });
      try {
        const client = second.client({ defaultHeaders: { cookie: `confab_session=${cookie}` } });
        const me = await client.get("/api/auth/me");
        expect(me.status).toBe(200);
        expect(me.json<AuthSessionResponse>().user.displayName).toBe("Persisted Name");
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects attempts to change the immutable Handle or email, or to set a password here", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const before = setup.response.json<AuthSessionResponse>();

      const attempts: Array<Record<string, unknown>> = [
        { displayName: "New Name", email: "hijack@example.test" },
        { displayName: "New Name", handle: "hijack" },
        { displayName: "New Name", password: "another-password-123" },
        { displayName: "New Name", email: "hijack@example.test", handle: "hijack", password: "another-password-123" },
      ];

      for (const attempt of attempts) {
        const response = await setup.client.patch("/api/auth/me", { json: attempt });
        expect(response.status, JSON.stringify(attempt)).toBe(422);
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, JSON.stringify(attempt)).toBe("validation_failed");
        const expectedFields = Object.keys(attempt).filter((field) => field !== "displayName");
        expect(Object.keys(body.error.fields ?? {}).sort(), JSON.stringify(attempt)).toEqual(
          expectedFields.sort(),
        );
        expect(response.bodyText, JSON.stringify(attempt)).not.toContain("hijack");
        expect(response.bodyText, JSON.stringify(attempt)).not.toContain("another-password-123");
        expect(response.setCookies, JSON.stringify(attempt)).toEqual([]);
      }

      // None of the rejected attempts changed anything.
      const me = await setup.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>()).toEqual({ ...before, adminReset: null });
    });
  });

  it("validates the display name with per-field errors and never echoes submitted values", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const before = setup.response.json<AuthSessionResponse>();

      const cases: Array<Record<string, unknown>> = [
        {},
        { displayName: "" },
        { displayName: "   " },
        { displayName: "x".repeat(81) },
        { displayName: "Ada\nLovelace" },
        { displayName: 42 },
        { displayName: null },
        { email: "hijack@example.test" },
      ];

      for (const attempt of cases) {
        const response = await setup.client.patch("/api/auth/me", { json: attempt });
        expect(response.status, JSON.stringify(attempt)).toBe(422);
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, JSON.stringify(attempt)).toBe("validation_failed");
        expect(body.error.fields?.displayName, JSON.stringify(attempt)).toBeDefined();
        expect(response.setCookies, JSON.stringify(attempt)).toEqual([]);
        expect(response.bodyText, JSON.stringify(attempt)).not.toContain("hijack");
        if (typeof attempt.displayName === "string" && attempt.displayName.length > 0) {
          expect(response.bodyText, JSON.stringify(attempt)).not.toContain(attempt.displayName);
        }
      }

      const me = await setup.client.get("/api/auth/me");
      expect(me.json<AuthSessionResponse>()).toEqual({ ...before, adminReset: null });
    });
  });

  it("requires an active session, same-origin Origin, and bounded JSON for profile updates", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const before = setup.response.json<AuthSessionResponse>();

      // No session: 401 with no cookie and no mutation.
      const anonymous = await app.client().patch("/api/auth/me", { json: { displayName: "Anonymous" } });
      expect(anonymous.status).toBe(401);
      expect(anonymous.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(anonymous.setCookies).toEqual([]);

      // Origin checks run before authentication and before any mutation.
      for (const [label, origin] of [
        ["missing", null],
        ["cross-origin", "http://evil.example"],
        ["opaque", "null"],
        ["wrong-port", `${app.baseUrl}:1`],
      ] as const) {
        const response = await setup.client.patch("/api/auth/me", {
          json: { displayName: "Cross Origin" },
          origin,
        });
        expect(response.status, label).toBe(403);
        expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
        expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
        expect(response.setCookies, label).toEqual([]);
      }
      expect(app.logs.combined.text).not.toContain("evil.example");

      const malformed = await setup.client.patch("/api/auth/me", {
        body: "not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
      expect(malformed.setCookies).toEqual([]);

      const arrayBody = await setup.client.patch("/api/auth/me", { json: ["New Name"] });
      expect(arrayBody.status).toBe(400);
      expect(arrayBody.json<ApiErrorBody>().error.code).toBe("invalid_json");

      const oversized = await setup.client.patch("/api/auth/me", {
        body: JSON.stringify({ displayName: "x".repeat(20_000) }),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");
      expect(oversized.setCookies).toEqual([]);

      // Nothing above changed the profile; the session is still valid.
      const me = await setup.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>()).toEqual({ ...before, adminReset: null });
    });
  });
});

describe("password change", () => {
  it("changes the password, rotates the current session cookie, and revokes all prior sessions", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const oldPassword = setup.input.password;
      const newPassword = uniquePassword("new-password");
      const previousToken = setup.client.jar.get("confab_session") ?? "";

      // Two other devices hold separate sessions for the same User.
      const otherDevice = app.client();
      const otherSignIn = await otherDevice.post("/api/auth/login", {
        json: { email: setup.input.email, password: oldPassword },
      });
      expect(otherSignIn.status).toBe(200);
      const otherToken = otherDevice.jar.get("confab_session") ?? "";
      expect(otherToken).not.toBe(previousToken);

      const response = await setup.client.post("/api/auth/me/password", {
        json: { currentPassword: oldPassword, newPassword },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.json<PasswordChangeResponse>()).toEqual({ passwordChanged: true });
      expect(response.bodyText).not.toContain(oldPassword);
      expect(response.bodyText).not.toContain(newPassword);
      expect(response.bodyText).not.toContain("pbkdf2");

      // The current session is rotated to a fresh opaque 256-bit token in Set-Cookie.
      expect(response.setCookies).toHaveLength(1);
      const rotated = parseSetCookie(response.setCookies[0] ?? "");
      expect(rotated).toMatchObject({
        name: "confab_session",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 2_592_000,
      });
      expect(rotated?.value).toMatch(/^sess_[A-Za-z0-9_-]{43}$/);
      expect(rotated?.value).not.toBe(previousToken);
      expect(setup.client.jar.get("confab_session")).toBe(rotated?.value);

      // The rotated session works immediately.
      const me = await setup.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>().user.email).toBe(setup.input.email);

      // The pre-rotation session token is revoked immediately even if replayed.
      const replayOldCurrent = app.client({
        defaultHeaders: { cookie: `confab_session=${previousToken}` },
      });
      const oldCurrentMe = await replayOldCurrent.get("/api/auth/me");
      expect(oldCurrentMe.status).toBe(401);
      expect(oldCurrentMe.json<ApiErrorBody>().error.code).toBe("unauthenticated");

      // The other session is revoked immediately as well.
      const otherMe = await otherDevice.get("/api/auth/me");
      expect(otherMe.status).toBe(401);
      expect(otherMe.json<ApiErrorBody>().error.code).toBe("unauthenticated");

      // Old credentials fail; new credentials start a fresh session.
      const oldLogin = await app.client().post("/api/auth/login", {
        json: { email: setup.input.email, password: oldPassword },
      });
      expect(oldLogin.status).toBe(401);
      expect(oldLogin.json<ApiErrorBody>().error.code).toBe("invalid_credentials");
      const newLoginClient = app.client();
      const newLogin = await newLoginClient.post("/api/auth/login", {
        json: { email: setup.input.email, password: newPassword },
      });
      expect(newLogin.status).toBe(200);
      expect((await newLoginClient.get("/api/auth/me")).status).toBe(200);

      // Neither old/new passwords nor old/new raw session tokens appear in logs.
      expect(app.logs.combined.text).not.toContain(oldPassword);
      expect(app.logs.combined.text).not.toContain(newPassword);
      expect(app.logs.combined.text).not.toContain(previousToken);
      expect(app.logs.combined.text).not.toContain(rotated?.value ?? "");
    });
  });

  it("stores only the new salted hash, persists the rotated session, and revokes prior sessions across restart", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-password-persist-"));
    try {
      const oldPassword = uniquePassword("old-password");
      const newPassword = uniquePassword("new-password");
      let previousToken = "";
      let rotatedToken = "";
      let otherToken = "";
      const first = await startApp({ dataDir });
      try {
        const setup = await completeFirstRunSetup(first, {
          ...setupInput(),
          password: oldPassword,
        });
        expect(setup.response.status).toBe(201);
        previousToken = setup.client.jar.get("confab_session") ?? "";
        const other = first.client();
        expect(
          (
            await other.post("/api/auth/login", {
              json: { email: setup.input.email, password: oldPassword },
            })
          ).status,
        ).toBe(200);
        otherToken = other.jar.get("confab_session") ?? "";
        const changed = await setup.client.post("/api/auth/me/password", {
          json: { currentPassword: oldPassword, newPassword },
        });
        expect(changed.status).toBe(200);
        rotatedToken = setup.client.jar.get("confab_session") ?? "";
        expect(rotatedToken).toBeTruthy();
        expect(rotatedToken).not.toBe(previousToken);
      } finally {
        await first.stop();
      }

      // Plaintext passwords and raw session tokens never reach the data directory.
      expect(findDataDirBytes(dataDir, oldPassword)).toBe(false);
      expect(findDataDirBytes(dataDir, newPassword)).toBe(false);
      expect(findDataDirBytes(dataDir, "pbkdf2-sha256$600000$")).toBe(true);
      expect(findDataDirBytes(dataDir, previousToken)).toBe(false);
      expect(findDataDirBytes(dataDir, rotatedToken)).toBe(false);
      expect(findDataDirBytes(dataDir, otherToken)).toBe(false);

      const second = await startApp({ dataDir });
      try {
        const oldLogin = await second.client().post("/api/auth/login", {
          json: { email: "profile-admin@example.test", password: oldPassword },
        });
        expect(oldLogin.status).toBe(401);
        const newLoginClient = second.client();
        const newLogin = await newLoginClient.post("/api/auth/login", {
          json: { email: "profile-admin@example.test", password: newPassword },
        });
        expect(newLogin.status).toBe(200);

        // The rotated session survives restart while both prior sessions remain revoked.
        const retained = second.client({ defaultHeaders: { cookie: `confab_session=${rotatedToken}` } });
        expect((await retained.get("/api/auth/me")).status).toBe(200);
        const oldCurrent = second.client({ defaultHeaders: { cookie: `confab_session=${previousToken}` } });
        expect((await oldCurrent.get("/api/auth/me")).status).toBe(401);
        const revoked = second.client({ defaultHeaders: { cookie: `confab_session=${otherToken}` } });
        expect((await revoked.get("/api/auth/me")).status).toBe(401);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects a wrong current password without changing credentials or revoking sessions", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const oldPassword = setup.input.password;
      const attemptedNewPassword = uniquePassword("attempted-new");
      const otherDevice = app.client();
      expect(
        (
          await otherDevice.post("/api/auth/login", {
            json: { email: setup.input.email, password: oldPassword },
          })
        ).status,
      ).toBe(200);

      const response = await setup.client.post("/api/auth/me/password", {
        json: { currentPassword: uniquePassword("wrong-current"), newPassword: attemptedNewPassword },
      });
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.setCookies).toEqual([]);
      const body = response.json<ApiErrorBody>();
      expect(body.error.code).toBe("invalid_current_password");
      expect(body.error.fields?.currentPassword).toMatch(/incorrect/i);
      expect(response.bodyText).not.toContain(attemptedNewPassword);
      expect(response.bodyText).not.toContain(oldPassword);

      // Nothing changed: current and other sessions still work, old password works,
      // and the attempted new password does not.
      expect((await setup.client.get("/api/auth/me")).status).toBe(200);
      expect((await otherDevice.get("/api/auth/me")).status).toBe(200);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: setup.input.email, password: oldPassword },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: setup.input.email, password: attemptedNewPassword },
          })
        ).status,
      ).toBe(401);
    });
  });

  it("validates current and new passwords without echoing or partially applying them", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const oldPassword = setup.input.password;

      const invalidCases: Array<{ body: Record<string, unknown>; fields: string[] }> = [
        { body: {}, fields: ["currentPassword", "newPassword"] },
        { body: { currentPassword: "", newPassword: "new-password-123" }, fields: ["currentPassword"] },
        { body: { currentPassword: 42, newPassword: "new-password-123" }, fields: ["currentPassword"] },
        { body: { currentPassword: oldPassword, newPassword: "" }, fields: ["newPassword"] },
        { body: { currentPassword: oldPassword, newPassword: "short" }, fields: ["newPassword"] },
        { body: { currentPassword: oldPassword, newPassword: "x".repeat(257) }, fields: ["newPassword"] },
        { body: { currentPassword: oldPassword, newPassword: null }, fields: ["newPassword"] },
        { body: { currentPassword: oldPassword, newPassword: 42 }, fields: ["newPassword"] },
      ];

      for (const testCase of invalidCases) {
        const response = await setup.client.post("/api/auth/me/password", { json: testCase.body });
        expect(response.status, JSON.stringify(testCase.body)).toBe(422);
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, JSON.stringify(testCase.body)).toBe("validation_failed");
        expect(Object.keys(body.error.fields ?? {}).sort(), JSON.stringify(testCase.body)).toEqual(
          testCase.fields,
        );
        expect(response.setCookies, JSON.stringify(testCase.body)).toEqual([]);
        const serialized = JSON.stringify(body);
        if (
          typeof testCase.body.newPassword === "string" &&
          testCase.body.newPassword.length > 0 &&
          testCase.body.newPassword !== oldPassword
        ) {
          expect(serialized, JSON.stringify(testCase.body)).not.toContain(
            testCase.body.newPassword,
          );
        }
        expect(serialized).not.toContain(oldPassword);
      }

      // Invalid new-password input fails validation before credential verification,
      // so the old password remains valid and the current session is untouched.
      expect((await setup.client.get("/api/auth/me")).status).toBe(200);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: setup.input.email, password: oldPassword },
          })
        ).status,
      ).toBe(200);
    });
  });

  it("requires an active session, same-origin Origin, and bounded JSON for password changes", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const oldPassword = setup.input.password;
      const newPassword = uniquePassword("never-applied");
      const payload = { currentPassword: oldPassword, newPassword };

      const anonymous = await app.client().post("/api/auth/me/password", { json: payload });
      expect(anonymous.status).toBe(401);
      expect(anonymous.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(anonymous.setCookies).toEqual([]);

      for (const [label, origin] of [
        ["missing", null],
        ["cross-origin", "http://evil.example"],
        ["opaque", "null"],
        ["wrong-port", `${app.baseUrl}:1`],
      ] as const) {
        const response = await setup.client.post("/api/auth/me/password", { json: payload, origin });
        expect(response.status, label).toBe(403);
        expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
        expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
        expect(response.setCookies, label).toEqual([]);
      }
      expect(app.logs.combined.text).not.toContain("evil.example");

      const malformed = await setup.client.post("/api/auth/me/password", {
        body: "not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
      expect(malformed.setCookies).toEqual([]);

      const arrayBody = await setup.client.post("/api/auth/me/password", { json: [payload] });
      expect(arrayBody.status).toBe(400);
      expect(arrayBody.json<ApiErrorBody>().error.code).toBe("invalid_json");

      const oversized = await setup.client.post("/api/auth/me/password", {
        body: JSON.stringify({ currentPassword: oldPassword, newPassword: "n".repeat(20_000) }),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");
      expect(oversized.setCookies).toEqual([]);

      for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
        const response = await setup.client.request(
          method,
          "/api/auth/me/password",
          method === "GET" ? {} : { json: payload },
        );
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("POST");
        expect(response.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }

      // Nothing changed the password or the session.
      expect((await setup.client.get("/api/auth/me")).status).toBe(200);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: setup.input.email, password: oldPassword },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: setup.input.email, password: newPassword },
          })
        ).status,
      ).toBe(401);
    });
  });

  it("throttles password changes after the configured attempts and resets after success", async () => {
    const env = { PASSWORD_CHANGE_RATE_LIMIT_MAX: "2", PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS: "60" };
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const oldPassword = setup.input.password;
        const newPassword = uniquePassword("throttled-new");

        // Rejected origins do not consume the two-attempt window.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const rejected = await setup.client.post("/api/auth/me/password", {
            json: { currentPassword: oldPassword, newPassword },
            origin: "http://evil.example",
          });
          expect(rejected.status).toBe(403);
        }

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const wrong = await setup.client.post("/api/auth/me/password", {
            json: { currentPassword: uniquePassword("wrong-current"), newPassword },
          });
          expect(wrong.status).toBe(403);
          expect(wrong.json<ApiErrorBody>().error.code).toBe("invalid_current_password");
        }

        const limited = await setup.client.post("/api/auth/me/password", {
          json: { currentPassword: oldPassword, newPassword },
        });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.setCookies).toEqual([]);
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(60);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");

        // The throttled request did not change the password, even with correct input.
        expect(
          (
            await app.client().post("/api/auth/login", {
              json: { email: setup.input.email, password: oldPassword },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await app.client().post("/api/auth/login", {
              json: { email: setup.input.email, password: newPassword },
            })
          ).status,
        ).toBe(401);
      },
      { env },
    );

    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const oldPassword = setup.input.password;
        const secondPassword = uniquePassword("second-password");
        const thirdPassword = uniquePassword("third-password");

        // One failed attempt plus a successful change clears the window, so the
        // next change pair still fits within the configured two attempts.
        expect(
          (
            await setup.client.post("/api/auth/me/password", {
              json: { currentPassword: uniquePassword("wrong-current"), newPassword: secondPassword },
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await setup.client.post("/api/auth/me/password", {
              json: { currentPassword: oldPassword, newPassword: secondPassword },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await setup.client.post("/api/auth/me/password", {
              json: { currentPassword: secondPassword, newPassword: thirdPassword },
            })
          ).status,
        ).toBe(200);
        const login = await app.client().post("/api/auth/login", {
          json: { email: setup.input.email, password: thirdPassword },
        });
        expect(login.status).toBe(200);
      },
      { env },
    );
  });

  it("rate-limits Display name updates per Member with 429 and Retry-After", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const bob = await joinViaInvite(app, setup.client, {
          email: "bob-profile-rate@example.test",
          handle: "bob-profile-rate",
          displayName: "Bob Profile",
        });

        // Two updates exhaust Admin's configured profileUpdate window.
        expect(
          (await setup.client.patch("/api/auth/me", { json: { displayName: "Admin One" } })).status,
        ).toBe(200);
        expect(
          (await setup.client.patch("/api/auth/me", { json: { displayName: "Admin Two" } })).status,
        ).toBe(200);

        const limited = await setup.client.patch("/api/auth/me", {
          json: { displayName: "Admin Throttled" },
        });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);

        // Bob's independent bucket is unaffected.
        expect(
          (await bob.client.patch("/api/auth/me", { json: { displayName: "Bob Updated" } })).status,
        ).toBe(200);

        // After the 1-second window expires, Admin can update Display name again.
        const recovered = await pollUntil(
          async () => {
            const response = await setup.client.patch("/api/auth/me", {
              json: { displayName: "Admin Recovered" },
            });
            return response.status === 200 ? response : null;
          },
          { timeoutMs: 5_000, intervalMs: 100, description: "Admin profileUpdate window recovery" },
        );
        expect(recovered.status).toBe(200);
        expect(recovered.json<AuthSessionResponse>().user.displayName).toBe("Admin Recovered");
      },
      {
        env: {
          PROFILE_UPDATE_RATE_LIMIT_MAX: "2",
          PROFILE_UPDATE_RATE_LIMIT_WINDOW_SECONDS: "1",
        },
      },
    );
  });
});
