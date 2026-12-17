import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  joinViaInvite,
  pollUntil,
  startApp,
  uniquePassword,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type {
  AdminMemberListResponse,
  ApiErrorBody,
  AuthSessionResponse,
  MemberDirectoryResponse,
  UpdateMemberResponse,
  UpdateWorkspaceResponse,
  WorkspaceResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Directory Workspace",
  email: "admin@example.test",
  handle: "admin",
  displayName: "Admin User",
  password: "correct-horse-battery",
} as const;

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

interface AdminSession {
  client: HttpClient;
  session: AuthSessionResponse;
}

async function setupAdmin(
  app: RunningApp,
  input: Partial<typeof ADMIN_INPUT> = {},
): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, { ...ADMIN_INPUT, ...input });
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

async function deactivate(
  admin: HttpClient,
  userId: string,
  client?: HttpClient,
): Promise<UpdateMemberResponse> {
  const response = await (client ?? admin).patch(`/api/admin/members/${userId}`, {
    json: { status: "deactivated" },
  });
  expect(response.status).toBe(200);
  return response.json<UpdateMemberResponse>();
}

async function activate(
  admin: HttpClient,
  userId: string,
  client?: HttpClient,
): Promise<UpdateMemberResponse> {
  const response = await (client ?? admin).patch(`/api/admin/members/${userId}`, {
    json: { status: "active" },
  });
  expect(response.status).toBe(200);
  return response.json<UpdateMemberResponse>();
}

describe("Workspace reads and renames", () => {
  it("serves the Workspace name and metadata to active Members and rejects unauthenticated or deactivated callers", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice@example.test",
        handle: "alice",
        displayName: "Alice Anderson",
      });

      const adminRead = await admin.client.get("/api/workspace");
      expect(adminRead.status).toBe(200);
      expect(adminRead.headers.get("content-type")).toContain("application/json");
      expect(adminRead.headers.get("cache-control")).toBe("no-store");
      const adminBody = adminRead.json<WorkspaceResponse>();
      expect(Object.keys(adminBody)).toEqual(["workspace"]);
      expect(adminBody.workspace).toEqual(admin.session.workspace);
      expect(adminBody.workspace.name).toBe(ADMIN_INPUT.workspaceName);
      expect(Object.keys(adminBody.workspace).sort()).toEqual(["createdAt", "id", "name"]);

      // Any active Member may read the Workspace.
      const memberRead = await alice.client.get("/api/workspace");
      expect(memberRead.status).toBe(200);
      expect(memberRead.json<WorkspaceResponse>().workspace).toEqual(admin.session.workspace);

      // Unauthenticated visitors get the standard 401.
      const anonymous = app.client();
      const unauthenticated = await anonymous.get("/api/workspace");
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(unauthenticated.bodyText).not.toContain(ADMIN_INPUT.workspaceName);

      // Deactivation removes Workspace read access immediately.
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      await deactivate(admin.client, aliceId);
      const deactivatedRead = await alice.client.get("/api/workspace");
      expect(deactivatedRead.status).toBe(401);
      expect(deactivatedRead.bodyText).not.toContain(ADMIN_INPUT.workspaceName);

      for (const method of ["POST", "PUT", "DELETE"] as const) {
        const response = await admin.client.request(method, "/api/workspace", { json: {} });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("GET, PATCH");
        expect(response.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }
    });
  });

  it("lets an Admin rename the Workspace and reflects it in sessions, other Members, and restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-workspace-rename-"));
    try {
      const first = await startApp({ dataDir });
      let workspaceId = "";
      let workspaceCreatedAt = "";
      let aliceEmail = "";
      let alicePassword = "";
      let adminSession: AuthSessionResponse;
      try {
        const admin = await setupAdmin(first);
        adminSession = admin.session;
        workspaceId = admin.session.workspace.id;
        workspaceCreatedAt = admin.session.workspace.createdAt;
        aliceEmail = "alice-rename@example.test";
        alicePassword = uniquePassword("alice-rename");
        const alice = await joinViaInvite(first, admin.client, {
          email: aliceEmail,
          handle: "alice-rename",
          displayName: "Alice Rename",
          password: alicePassword,
        });
        expect(alice.response.status).toBe(201);

        // Non-Admins cannot rename; unauthenticated and cross-origin calls fail closed.
        const memberAttempt = await alice.client.patch("/api/workspace", {
          json: { name: "Member Rename" },
        });
        expect(memberAttempt.status).toBe(403);
        expect(memberAttempt.json<ApiErrorBody>().error.code).toBe("forbidden");

        const anonymous = first.client();
        expect(
          (await anonymous.patch("/api/workspace", { json: { name: "Anon Rename" } })).status,
        ).toBe(401);

        for (const [label, origin] of [
          ["missing", null],
          ["cross-origin", "http://evil.example"],
          ["opaque", "null"],
          ["wrong-port", `${first.baseUrl}:1`],
        ] as const) {
          const response = await admin.client.patch("/api/workspace", {
            json: { name: "Origin Rename" },
            origin,
          });
          expect(response.status, label).toBe(403);
          expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
          expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
        }
        // A missing Origin is rejected before authentication.
        const anonNoOrigin = await anonymous.patch("/api/workspace", {
          json: { name: "Anon Rename" },
          origin: null,
        });
        expect(anonNoOrigin.status).toBe(403);
        expect(anonNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");
        expect(first.logs.combined.text).not.toContain("evil.example");
        expect(
          (await admin.client.get("/api/workspace")).json<WorkspaceResponse>().workspace.name,
        ).toBe(ADMIN_INPUT.workspaceName);

        // Validation failures change nothing and never echo the submitted value.
        for (const payload of [
          {},
          { name: "" },
          { name: "   " },
          { name: "x".repeat(81) },
          { name: "Bad\nName" },
          { name: 42 },
          { name: null },
        ]) {
          const response = await admin.client.patch("/api/workspace", { json: payload });
          expect(response.status, JSON.stringify(payload)).toBe(422);
          const body = response.json<ApiErrorBody>();
          expect(body.error.code, JSON.stringify(payload)).toBe("validation_failed");
          expect(Object.keys(body.error.fields ?? {}), JSON.stringify(payload)).toEqual(["name"]);
        }
        expect(
          (await admin.client.get("/api/workspace")).json<WorkspaceResponse>().workspace.name,
        ).toBe(ADMIN_INPUT.workspaceName);

        const malformed = await admin.client.patch("/api/workspace", {
          body: "not json",
          headers: { "content-type": "application/json" },
        });
        expect(malformed.status).toBe(400);
        expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
        const oversized = await admin.client.patch("/api/workspace", {
          body: JSON.stringify({ name: "x".repeat(20_000) }),
          headers: { "content-type": "application/json" },
        });
        expect(oversized.status).toBe(413);
        expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");

        // A valid rename trims the name and keeps the fixed Workspace identity.
        const renamed = await admin.client.patch("/api/workspace", {
          json: { name: "  Renamed Workspace  ", id: "wsp_attacker", createdAt: "1970-01-01T00:00:00.000Z" },
        });
        expect(renamed.status).toBe(200);
        expect(renamed.headers.get("content-type")).toContain("application/json");
        expect(renamed.headers.get("cache-control")).toBe("no-store");
        const renamedBody = renamed.json<UpdateWorkspaceResponse>();
        expect(Object.keys(renamedBody)).toEqual(["workspace"]);
        expect(renamedBody.workspace).toEqual({
          id: workspaceId,
          name: "Renamed Workspace",
          createdAt: workspaceCreatedAt,
        });

        // The Admin's own session and another active Member's session both see it.
        expect(
          (await admin.client.get("/api/auth/me")).json<AuthSessionResponse>().workspace.name,
        ).toBe("Renamed Workspace");
        expect(
          (await alice.client.get("/api/auth/me")).json<AuthSessionResponse>().workspace.name,
        ).toBe("Renamed Workspace");
        expect(
          (await alice.client.get("/api/workspace")).json<WorkspaceResponse>().workspace.name,
        ).toBe("Renamed Workspace");

        // Unicode Workspace names are measured in code points (1-80).
        const emojiName = "🙂".repeat(80);
        const emojiRenamed = await admin.client.patch("/api/workspace", { json: { name: emojiName } });
        expect(emojiRenamed.status).toBe(200);
        expect(emojiRenamed.json<UpdateWorkspaceResponse>().workspace.name).toBe(emojiName);
        const finalRename = await admin.client.patch("/api/workspace", {
          json: { name: "Renamed Workspace" },
        });
        expect(finalRename.status).toBe(200);
        expect(finalRename.json<UpdateWorkspaceResponse>().workspace.name).toBe("Renamed Workspace");
      } finally {
        await first.stop();
      }

      // Restarting on the same data directory keeps the renamed Workspace.
      const second = await startApp({ dataDir });
      try {
        const login = await second.client().post("/api/auth/login", {
          json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
        });
        expect(login.status).toBe(200);
        expect(login.json<AuthSessionResponse>().workspace.name).toBe("Renamed Workspace");
        expect(login.json<AuthSessionResponse>().workspace.id).toBe(workspaceId);
        expect(login.json<AuthSessionResponse>().workspace.createdAt).toBe(workspaceCreatedAt);

        const aliceLogin = await second.client().post("/api/auth/login", {
          json: { email: aliceEmail, password: alicePassword },
        });
        expect(aliceLogin.status).toBe(200);
        expect(aliceLogin.json<AuthSessionResponse>().workspace.name).toBe("Renamed Workspace");
        expect(
          (await second.client().get("/api/workspace")).status,
        ).toBe(401);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("throttles Workspace renames per Admin using deployment configuration", async () => {
    const env = {
      ADMIN_WORKSPACE_RATE_LIMIT_MAX: "2",
      ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS: "1",
    };
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-throttle@example.test",
          handle: "alice-throttle",
          displayName: "Alice Throttle",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const promote = await admin.client.patch(`/api/admin/members/${aliceId}`, {
          json: { role: "admin" },
        });
        expect(promote.status).toBe(200);

        // Rejected origins and validation failures consume no attempts.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const invalidOrigin = await admin.client.patch("/api/workspace", {
            json: { name: "Origin Blocked" },
            origin: "http://evil.example",
          });
          expect(invalidOrigin.status).toBe(403);
          const invalidName = await admin.client.patch("/api/workspace", { json: { name: "" } });
          expect(invalidName.status).toBe(422);
        }

        expect(
          (await admin.client.patch("/api/workspace", { json: { name: "Rename One" } })).status,
        ).toBe(200);
        expect(
          (await admin.client.patch("/api/workspace", { json: { name: "Rename Two" } })).status,
        ).toBe(200);

        const limited = await admin.client.patch("/api/workspace", { json: { name: "Rename Three" } });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(2);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(
          (await admin.client.get("/api/workspace")).json<WorkspaceResponse>().workspace.name,
        ).toBe("Rename Two");

        // The limit is per Admin: another Admin can still rename.
        const otherAdminRename = await alice.client.patch("/api/workspace", {
          json: { name: "Alice Rename" },
        });
        expect(otherAdminRename.status).toBe(200);
        expect(otherAdminRename.json<UpdateWorkspaceResponse>().workspace.name).toBe("Alice Rename");

        // Once the window passes, the first Admin can rename again.
        const recovered = await pollUntil(
          async () => {
            const response = await admin.client.patch("/api/workspace", {
              json: { name: "Rename Recovered" },
            });
            return response.status === 429 ? false : response;
          },
          {
            timeoutMs: 5_000,
            intervalMs: 50,
            description: "the Admin Workspace throttle window to reset",
          },
        );
        if (recovered === false) {
          throw new Error("The Admin Workspace throttle did not reset in time.");
        }
        expect(recovered.status).toBe(200);
        expect(recovered.json<UpdateWorkspaceResponse>().workspace.name).toBe("Rename Recovered");
      },
      { env },
    );
  });
});

describe("Member directory for pickers", () => {
  it("returns active Members with ID, Handle, display name, and Avatar but never emails", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const aliceEmail = "alice-directory@example.test";
      const bobEmail = "bob-directory@example.test";
      const zedEmail = "zed-directory@example.test";
      const alice = await joinViaInvite(app, admin.client, {
        email: aliceEmail,
        handle: "alice-directory",
        displayName: "Alice Anderson",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: bobEmail,
        handle: "bob-directory",
        displayName: "bob builder",
      });
      await joinViaInvite(app, admin.client, {
        email: zedEmail,
        handle: "zed-directory",
        displayName: "Zed Zulu",
      });
      const bobSession = bob.response.json<AuthSessionResponse>();

      const response = await admin.client.get("/api/members");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = response.json<MemberDirectoryResponse>();
      expect(Object.keys(body)).toEqual(["members"]);
      expect(body.members.map((member) => member.displayName)).toEqual([
        "Admin User",
        "Alice Anderson",
        "bob builder",
        "Zed Zulu",
      ]);
      for (const member of body.members) {
        expect(Object.keys(member).sort()).toEqual(["avatar", "displayName", "handle", "id"]);
        expect(member.id).toMatch(/^usr_[A-Za-z0-9_-]{16}$/);
        expect(Object.keys(member.avatar).sort()).toEqual(["color", "imageUrl", "initials"]);
        expect(member.avatar.initials).toMatch(/^[A-Z0-9]{1,2}$/);
        expect(member.avatar.color).toMatch(/^#[0-9a-f]{6}$/);
      }

      // Derivation matches the independent Avatar values returned on sessions.
      expect(body.members[0]).toEqual({
        id: admin.session.user.id,
        handle: "admin",
        displayName: "Admin User",
        avatar: admin.session.user.avatar,
      });
      expect(body.members[1]).toEqual({
        id: alice.response.json<AuthSessionResponse>().user.id,
        handle: "alice-directory",
        displayName: "Alice Anderson",
        avatar: alice.response.json<AuthSessionResponse>().user.avatar,
      });
      expect(body.members[1]?.avatar.initials).toBe("AA");
      expect(body.members[2]).toEqual({
        id: bobSession.user.id,
        handle: "bob-directory",
        displayName: "bob builder",
        avatar: bobSession.user.avatar,
      });
      expect(body.members[2]?.avatar.initials).toBe("BB");
      expect(body.members[3]?.avatar.initials).toBe("ZZ");

      // Picker data never carries emails, roles, status, or timestamps.
      for (const secret of [
        ADMIN_INPUT.email,
        aliceEmail,
        bobEmail,
        zedEmail,
        '"email"',
        '"role"',
        '"status"',
        '"createdAt"',
        "pbkdf2",
      ]) {
        expect(response.bodyText).not.toContain(secret);
      }

      // Any active Member gets the same picker data, never emails.
      const memberResponse = await alice.client.get("/api/members");
      expect(memberResponse.status).toBe(200);
      expect(memberResponse.json<MemberDirectoryResponse>()).toEqual(body);
      expect(memberResponse.bodyText).not.toContain(aliceEmail);
      expect(memberResponse.bodyText).not.toContain(ADMIN_INPUT.email);
      const me = await alice.client.get("/api/auth/me");
      expect(me.json<AuthSessionResponse>().user.email).toBe(aliceEmail);

      // Deactivated Members disappear from picker results and lose data access.
      await deactivate(admin.client, bobSession.user.id);
      const afterDeactivation = await admin.client.get("/api/members");
      expect(afterDeactivation.status).toBe(200);
      expect(afterDeactivation.json<MemberDirectoryResponse>().members.map((m) => m.handle)).toEqual([
        "admin",
        "alice-directory",
        "zed-directory",
      ]);
      expect(afterDeactivation.bodyText).not.toContain(bobEmail);
      expect(afterDeactivation.bodyText).not.toContain("bob builder");
      expect((await bob.client.get("/api/members")).status).toBe(401);

      // Reactivation restores the Member as a picker target.
      await activate(admin.client, bobSession.user.id);
      expect(
        (await admin.client.get("/api/members")).json<MemberDirectoryResponse>().members.map((m) => m.handle),
      ).toEqual(["admin", "alice-directory", "bob-directory", "zed-directory"]);

      // Unauthenticated callers and wrong methods are rejected.
      const anonymous = app.client();
      const unauthenticated = await anonymous.get("/api/members");
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(unauthenticated.bodyText).not.toContain(aliceEmail);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const response = await admin.client.request(method, "/api/members", { json: {} });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("GET");
      }
    });
  });

  it("returns only active Members from the Admin list while keeping deactivated Members visible to Admins", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-admin-list@example.test",
        handle: "alice-admin-list",
        displayName: "Alice Admin List",
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      await deactivate(admin.client, aliceId);

      // The Admin list includes the deactivated Membership with email metadata.
      const adminList = await admin.client.get("/api/admin/members");
      expect(adminList.status).toBe(200);
      const adminMembers = adminList.json<AdminMemberListResponse>().members;
      expect(adminMembers.map((member) => member.status)).toEqual(["active", "deactivated"]);
      expect(adminMembers[1]?.email).toBe("alice-admin-list@example.test");

      // The picker excludes the deactivated Member entirely.
      const picker = await admin.client.get("/api/members");
      expect(picker.json<MemberDirectoryResponse>().members.map((member) => member.handle)).toEqual([
        "admin",
      ]);
      expect(picker.bodyText).not.toContain("alice-admin-list@example.test");

      // A deactivated Member's own account cannot read the Admin list or picker.
      expect((await alice.client.get("/api/admin/members")).status).toBe(401);
      expect((await alice.client.get("/api/members")).status).toBe(401);
    });
  });
});
