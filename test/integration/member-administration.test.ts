import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  acceptInvite,
  completeFirstRunSetup,
  createInvite,
  joinViaInvite,
  pollUntil,
  startApp,
  uniquePassword,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type {
  AdminMemberListResponse,
  ApiErrorBody,
  AuthSessionResponse,
  MemberSummary,
  UpdateMemberResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Member Admin Workspace",
  email: "admin@example.test",
  handle: "admin",
  displayName: "Admin User",
  password: "correct-horse-battery",
} as const;

const MEMBER_SUMMARY_KEYS = [
  "avatar",
  "createdAt",
  "displayName",
  "email",
  "handle",
  "id",
  "joinedAt",
  "passwordReset",
  "role",
  "status",
  "updatedAt",
];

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

async function setupAdmin(app: RunningApp): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

function updateMember(
  client: HttpClient,
  userId: string,
  update: Record<string, unknown>,
  options: { origin?: string | null } = {},
): Promise<HttpResponse> {
  const init: Parameters<HttpClient["request"]>[2] = { json: update };
  if (options.origin !== undefined) {
    init.origin = options.origin;
  }
  return client.patch(`/api/admin/members/${encodeURIComponent(userId)}`, init);
}

function expectIsoTimestamp(value: unknown): void {
  expect(typeof value).toBe("string");
  const text = value as string;
  expect(Number.isFinite(Date.parse(text))).toBe(true);
  expect(new Date(text).toISOString()).toBe(text);
}

function expectMemberSummary(member: MemberSummary): void {
  expect(Object.keys(member).sort()).toEqual(MEMBER_SUMMARY_KEYS);
  expect(member.id).toMatch(/^usr_[A-Za-z0-9_-]{16}$/);
  expect(Object.keys(member.avatar).sort()).toEqual(["color", "imageUrl", "initials"]);
  expect(member.avatar.color).toMatch(/^#[0-9a-f]{6}$/);
  expectIsoTimestamp(member.createdAt);
  expectIsoTimestamp(member.joinedAt);
  expectIsoTimestamp(member.updatedAt);
  expect(member.passwordReset).toBeNull();
}

function listMembers(client: HttpClient): Promise<HttpResponse> {
  return client.get("/api/admin/members");
}

describe("Admin member listing", () => {
  it("lists all Members with email, role, status, timestamps, and Avatar for Admins only", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-members@example.test",
        handle: "alice-members",
        displayName: "Alice Members",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-members@example.test",
        handle: "bob-members",
        displayName: "Bob Members",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();

      const response = await listMembers(admin.client);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = response.json<AdminMemberListResponse>();
      expect(Object.keys(body)).toEqual(["members"]);
      expect(body.members).toHaveLength(3);
      // Oldest Membership first: the first Admin, then Members in join order.
      expect(body.members.map((member) => member.handle)).toEqual([
        "admin",
        "alice-members",
        "bob-members",
      ]);
      for (const member of body.members) {
        expectMemberSummary(member);
      }

      expect(body.members[0]).toMatchObject({
        id: admin.session.user.id,
        email: ADMIN_INPUT.email,
        handle: "admin",
        displayName: "Admin User",
        avatar: admin.session.user.avatar,
        role: "admin",
        status: "active",
      });
      expect(body.members[1]).toMatchObject({
        id: aliceSession.user.id,
        email: "alice-members@example.test",
        handle: "alice-members",
        displayName: "Alice Members",
        avatar: aliceSession.user.avatar,
        role: "member",
        status: "active",
      });
      expect(body.members[2]).toMatchObject({
        id: bobSession.user.id,
        email: "bob-members@example.test",
        handle: "bob-members",
        displayName: "Bob Members",
        avatar: bobSession.user.avatar,
        role: "member",
        status: "active",
      });
      expect(body.members[1]?.createdAt).toBe(aliceSession.user.createdAt);
      expect(body.members[1]?.joinedAt).toBe(aliceSession.membership.createdAt);
      expect(body.members[1]?.createdAt).toBe(body.members[1]?.joinedAt);
      expect(Date.parse(body.members[1]?.updatedAt ?? "")).toBeGreaterThanOrEqual(
        Date.parse(body.members[1]?.joinedAt ?? ""),
      );

      // Never leaks credential or token material.
      for (const secret of [
        "passwordHash",
        "password_hash",
        "tokenHash",
        "token_hash",
        "pbkdf2",
        "resetUrl",
        alice.invite.token,
        alice.password,
        "sess_",
      ]) {
        expect(response.bodyText).not.toContain(secret);
      }

      // Members cannot access Admin member data or emails.
      for (const client of [alice.client, bob.client]) {
        const forbidden = await listMembers(client);
        expect(forbidden.status).toBe(403);
        expect(forbidden.json<ApiErrorBody>().error.code).toBe("forbidden");
        expect(forbidden.headers.get("access-control-allow-origin")).toBeNull();
        for (const secret of [
          ADMIN_INPUT.email,
          "alice-members@example.test",
          "bob-members@example.test",
          ADMIN_INPUT.workspaceName,
        ]) {
          expect(forbidden.bodyText).not.toContain(secret);
        }
      }

      // Unauthenticated visitors receive 401 without Workspace or member data.
      const anonymous = app.client();
      const unauthenticated = await listMembers(anonymous);
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      for (const secret of [
        ADMIN_INPUT.email,
        "alice-members@example.test",
        ADMIN_INPUT.workspaceName,
      ]) {
        expect(unauthenticated.bodyText).not.toContain(secret);
      }

      // The collection accepts GET only.
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const wrongMethod = await admin.client.request(method, "/api/admin/members", { json: {} });
        expect(wrongMethod.status, method).toBe(405);
        expect(wrongMethod.headers.get("allow"), method).toBe("GET");
      }
    });
  });
});

describe("Admin role changes and last-Admin protection", () => {
  it("promotes and demotes Members with immediate authorization changes and protects the last active Admin", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-roles@example.test",
        handle: "alice-roles",
        displayName: "Alice Roles",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-roles@example.test",
        handle: "bob-roles",
        displayName: "Bob Roles",
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      const bobId = bob.response.json<AuthSessionResponse>().user.id;

      // A newly joined Member has no Admin authority.
      const aliceMeBefore = await alice.client.get("/api/auth/me");
      expect(aliceMeBefore.status).toBe(200);
      expect(aliceMeBefore.json<AuthSessionResponse>().membership.role).toBe("member");
      expect(aliceMeBefore.json<AuthSessionResponse>().capabilities.manageMembers).toBe(false);
      expect((await alice.client.get("/api/admin/members")).status).toBe(403);
      expect((await alice.client.patch("/api/workspace", { json: { name: "No" } })).status).toBe(403);

      // The sole active Admin cannot demote or deactivate themselves.
      for (const update of [
        { role: "member" },
        { status: "deactivated" },
        { role: "member", status: "deactivated" },
      ]) {
        const blocked = await updateMember(admin.client, admin.session.user.id, update);
        expect(blocked.status, JSON.stringify(update)).toBe(409);
        const error = blocked.json<ApiErrorBody>();
        expect(error.error.code).toBe("last_admin");
        expect(error.error.message).toMatch(/active Admin/i);
        expect(blocked.bodyText).not.toContain(ADMIN_INPUT.email);
      }
      expect((await admin.client.get("/api/auth/me")).json<AuthSessionResponse>().membership).toMatchObject({
        role: "admin",
        status: "active",
      });
      expect((await listMembers(admin.client)).status).toBe(200);

      // Promoting a Member takes effect immediately for their existing session.
      const promoted = await updateMember(admin.client, aliceId, { role: "admin" });
      expect(promoted.status).toBe(200);
      expect(promoted.headers.get("cache-control")).toBe("no-store");
      const promotedBody = promoted.json<UpdateMemberResponse>();
      expect(Object.keys(promotedBody)).toEqual(["member"]);
      expect(promotedBody.member).toMatchObject({
        id: aliceId,
        email: "alice-roles@example.test",
        role: "admin",
        status: "active",
      });
      expectIsoTimestamp(promotedBody.member.updatedAt);
      expect(promotedBody.member.joinedAt).toBe(
        alice.response.json<AuthSessionResponse>().membership.createdAt,
      );

      const aliceMeAfter = await alice.client.get("/api/auth/me");
      expect(aliceMeAfter.status).toBe(200);
      expect(aliceMeAfter.json<AuthSessionResponse>().membership.role).toBe("admin");
      expect(aliceMeAfter.json<AuthSessionResponse>().capabilities).toMatchObject({
        manageMembers: true,
        manageWorkspace: true,
        manageInvites: true,
      });
      const aliceAdminList = await alice.client.get("/api/admin/members");
      expect(aliceAdminList.status).toBe(200);
      expect(aliceAdminList.json<AdminMemberListResponse>().members[0]?.role).toBe("admin");
      const aliceRename = await alice.client.patch("/api/workspace", {
        json: { name: "Admin Immediate Workspace" },
      });
      expect(aliceRename.status).toBe(200);
      expect(aliceRename.json<{ workspace: { name: string } }>().workspace.name).toBe(
        "Admin Immediate Workspace",
      );

      // With another active Admin present, self-demotion succeeds and takes
      // effect immediately for the demoted Admin's existing session.
      const demoted = await updateMember(admin.client, admin.session.user.id, { role: "member" });
      expect(demoted.status).toBe(200);
      expect(demoted.json<UpdateMemberResponse>().member.role).toBe("member");

      const formerAdminMe = await admin.client.get("/api/auth/me");
      expect(formerAdminMe.status).toBe(200);
      expect(formerAdminMe.json<AuthSessionResponse>().membership.role).toBe("member");
      expect(formerAdminMe.json<AuthSessionResponse>().capabilities.manageMembers).toBe(false);
      expect((await listMembers(admin.client)).status).toBe(403);
      expect(
        (await updateMember(admin.client, bobId, { role: "admin" })).status,
      ).toBe(403);
      expect(
        (await admin.client.patch("/api/workspace", { json: { name: "Former Admin" } })).status,
      ).toBe(403);
      expect((await admin.client.get("/api/workspace")).status).toBe(200);
      expect((await admin.client.get("/api/members")).status).toBe(200);

      // Alice is now the last active Admin: she cannot be demoted or deactivated.
      for (const update of [
        { role: "member" },
        { status: "deactivated" },
        { role: "member", status: "deactivated" },
      ]) {
        const blocked = await updateMember(alice.client, aliceId, update);
        expect(blocked.status, JSON.stringify(update)).toBe(409);
        expect(blocked.json<ApiErrorBody>().error.code).toBe("last_admin");
      }
      const aliceStillAdmin = await alice.client.get("/api/auth/me");
      expect(aliceStillAdmin.json<AuthSessionResponse>().membership).toMatchObject({
        role: "admin",
        status: "active",
      });
      const afterGuard = await listMembers(alice.client);
      expect(afterGuard.status).toBe(200);
      expect(
        afterGuard
          .json<AdminMemberListResponse>()
          .members.find((member) => member.id === aliceId),
      ).toMatchObject({ role: "admin", status: "active" });

      // Promoting the former Admin restores their Admin authority immediately;
      // Alice can then demote herself because another active Admin exists.
      expect((await updateMember(alice.client, admin.session.user.id, { role: "admin" })).status).toBe(
        200,
      );
      expect((await listMembers(admin.client)).status).toBe(200);
      expect(
        (await updateMember(alice.client, aliceId, { role: "member" })).status,
      ).toBe(200);
      expect((await listMembers(alice.client)).status).toBe(403);
      const finalList = await listMembers(admin.client);
      expect(
        finalList.json<AdminMemberListResponse>().members.map((member) => [member.handle, member.role, member.status]),
      ).toEqual([
        ["admin", "admin", "active"],
        ["alice-roles", "member", "active"],
        ["bob-roles", "member", "active"],
      ]);

      // A non-Admin cannot promote themselves or change another Member.
      expect((await updateMember(alice.client, aliceId, { role: "admin" })).status).toBe(403);
      expect((await updateMember(bob.client, bobId, { role: "admin" })).status).toBe(403);
    });
  });
});

describe("Admin deactivation and reactivation", () => {
  it("revokes all sessions, blocks sign-in and data access, preserves identity, and restores access on reactivation", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const aliceEmail = "alice-deactivate@example.test";
      const aliceHandle = "alice-deactivate";
      const alicePassword = uniquePassword("alice-deactivate");
      const alice = await joinViaInvite(app, admin.client, {
        email: aliceEmail,
        handle: aliceHandle,
        displayName: "Alice Deactivate",
        password: alicePassword,
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const aliceId = aliceSession.user.id;

      // A second independent sign-in session for the same Member.
      const secondDevice = app.client();
      const secondLogin = await secondDevice.post("/api/auth/login", {
        json: { email: aliceEmail, password: alicePassword },
      });
      expect(secondLogin.status).toBe(200);
      for (const client of [alice.client, secondDevice]) {
        expect((await client.get("/api/auth/me")).status).toBe(200);
        expect((await client.get("/api/workspace")).status).toBe(200);
        expect((await client.get("/api/members")).status).toBe(200);
      }

      const before = (
        await listMembers(admin.client)
      )
        .json<AdminMemberListResponse>()
        .members.find((member) => member.id === aliceId);
      expect(before?.status).toBe("active");

      // Deactivation succeeds, preserves identity, and keeps the Member listed.
      const deactivated = await updateMember(admin.client, aliceId, { status: "deactivated" });
      expect(deactivated.status).toBe(200);
      const deactivatedMember = deactivated.json<UpdateMemberResponse>().member;
      expect(deactivatedMember).toMatchObject({
        id: aliceId,
        email: aliceEmail,
        handle: aliceHandle,
        displayName: "Alice Deactivate",
        avatar: aliceSession.user.avatar,
        role: "member",
        status: "deactivated",
        createdAt: before?.createdAt,
        joinedAt: before?.joinedAt,
      });
      expectIsoTimestamp(deactivatedMember.updatedAt);

      // Every existing session is revoked immediately, for every data surface.
      for (const client of [alice.client, secondDevice]) {
        expect((await client.get("/api/auth/me")).status).toBe(401);
        expect((await client.get("/api/workspace")).status).toBe(401);
        expect((await client.get("/api/members")).status).toBe(401);
        expect((await client.get("/api/admin/members")).status).toBe(401);
        expect((await client.patch("/api/workspace", { json: { name: "Nope" } })).status).toBe(401);
      }

      // Sign-in is blocked with the same generic error as other bad credentials.
      const blockedLogin = await app.client().post("/api/auth/login", {
        json: { email: aliceEmail, password: alicePassword },
      });
      const wrongPassword = await app.client().post("/api/auth/login", {
        json: { email: aliceEmail, password: uniquePassword("wrong") },
      });
      const unknownEmail = await app.client().post("/api/auth/login", {
        json: { email: "nobody@example.test", password: alicePassword },
      });
      expect(blockedLogin.status).toBe(401);
      expect(blockedLogin.json<ApiErrorBody>().error.code).toBe("invalid_credentials");
      expect(blockedLogin.setCookies).toEqual([]);
      expect(blockedLogin.bodyText).toBe(wrongPassword.bodyText);
      expect(blockedLogin.bodyText).toBe(unknownEmail.bodyText);

      // Admins still see the deactivated Membership and email; pickers do not.
      const adminList = await listMembers(admin.client);
      expect(
        adminList.json<AdminMemberListResponse>().members.find((member) => member.id === aliceId),
      ).toMatchObject({ email: aliceEmail, role: "member", status: "deactivated" });
      const picker = await admin.client.get("/api/members");
      expect(picker.json<{ members: Array<{ handle: string }> }>().members.map((m) => m.handle)).toEqual([
        "admin",
      ]);
      expect(picker.bodyText).not.toContain(aliceEmail);

      // Deactivated identity stays reserved: email and Handle are never reused.
      const inviteSameEmail = await admin.client.post("/api/admin/invites", {
        json: { email: aliceEmail },
      });
      expect(inviteSameEmail.status).toBe(409);
      expect(inviteSameEmail.json<ApiErrorBody>().error.code).toBe("email_taken");
      const freshInvite = await createInvite(admin.client, "reuse-handle@example.test");
      const handleConflict = await acceptInvite(app.client(), freshInvite.token, {
        handle: aliceHandle,
        displayName: "Handle Reuse",
        password: uniquePassword("reuse"),
      });
      expect(handleConflict.status).toBe(409);
      expect(handleConflict.json<ApiErrorBody>().error.code).toBe("handle_taken");

      // Reactivation restores sign-in and access with the same User identity.
      const reactivated = await updateMember(admin.client, aliceId, { status: "active" });
      expect(reactivated.status).toBe(200);
      expect(reactivated.json<UpdateMemberResponse>().member).toMatchObject({
        id: aliceId,
        status: "active",
        role: "member",
        email: aliceEmail,
        handle: aliceHandle,
      });
      // Previously revoked sessions stay revoked; a fresh sign-in works.
      expect((await alice.client.get("/api/auth/me")).status).toBe(401);
      const freshSession = app.client();
      const loginAfter = await freshSession.post("/api/auth/login", {
        json: { email: aliceEmail, password: alicePassword },
      });
      expect(loginAfter.status).toBe(200);
      const loginBody = loginAfter.json<AuthSessionResponse>();
      expect(loginBody.user).toMatchObject({
        id: aliceId,
        email: aliceEmail,
        handle: aliceHandle,
        displayName: "Alice Deactivate",
      });
      expect(loginBody.membership).toMatchObject({ role: "member", status: "active" });
      expect(loginBody.generalChannel).toMatchObject({ slug: "general", joined: true });
      expect((await freshSession.get("/api/workspace")).status).toBe(200);
      expect((await freshSession.get("/api/members")).status).toBe(200);
      const reactivatedList = await listMembers(admin.client);
      expect(
        reactivatedList
          .json<AdminMemberListResponse>()
          .members.find((member) => member.id === aliceId),
      ).toMatchObject({ status: "active", email: aliceEmail });
    });
  });

  it("does not count deactivated Admins as active Admins and allows demoting a deactivated Admin", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-admin@example.test",
        handle: "bob-admin",
        displayName: "Bob Admin",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;

      // Promote Bob, then deactivate him; the original Admin is the last active Admin again.
      expect((await updateMember(admin.client, bobId, { role: "admin" })).status).toBe(200);
      expect((await updateMember(admin.client, bobId, { status: "deactivated" })).status).toBe(200);
      expect((await bob.client.get("/api/auth/me")).status).toBe(401);

      const guard = await updateMember(admin.client, admin.session.user.id, { role: "member" });
      expect(guard.status).toBe(409);
      expect(guard.json<ApiErrorBody>().error.code).toBe("last_admin");

      // A deactivated Admin can be demoted without affecting the active-Admin invariant.
      const demoted = await updateMember(admin.client, bobId, { role: "member" });
      expect(demoted.status).toBe(200);
      expect(demoted.json<UpdateMemberResponse>().member).toMatchObject({
        role: "member",
        status: "deactivated",
      });

      // Re-promoting and reactivating the deactivated Admin restores Admin access.
      expect((await updateMember(admin.client, bobId, { role: "admin" })).status).toBe(200);
      expect((await updateMember(admin.client, bobId, { status: "active" })).status).toBe(200);
      const bobLogin = app.client();
      const login = await bobLogin.post("/api/auth/login", {
        json: { email: "bob-admin@example.test", password: bob.password },
      });
      expect(login.status).toBe(200);
      expect(login.json<AuthSessionResponse>().membership).toMatchObject({ role: "admin", status: "active" });
      expect((await bobLogin.get("/api/admin/members")).status).toBe(200);
    });
  });

  it("allows an Admin to deactivate themselves when another active Admin remains", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-self-deactivate@example.test",
        handle: "alice-self-deactivate",
        displayName: "Alice Self Deactivate",
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      expect((await updateMember(admin.client, aliceId, { role: "admin" })).status).toBe(200);

      // The original Admin deactivates their own Membership: the response
      // succeeds, their sessions are revoked immediately, and Alice remains the
      // active Admin.
      const selfDeactivated = await updateMember(admin.client, admin.session.user.id, {
        status: "deactivated",
      });
      expect(selfDeactivated.status).toBe(200);
      expect(selfDeactivated.json<UpdateMemberResponse>().member).toMatchObject({
        id: admin.session.user.id,
        role: "admin",
        status: "deactivated",
      });
      expect((await admin.client.get("/api/auth/me")).status).toBe(401);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
          })
        ).status,
      ).toBe(401);

      const list = await alice.client.get("/api/admin/members");
      expect(list.status).toBe(200);
      expect(
        list
          .json<AdminMemberListResponse>()
          .members.map((member) => [member.handle, member.role, member.status]),
      ).toEqual([
        ["admin", "admin", "deactivated"],
        ["alice-self-deactivate", "admin", "active"],
      ]);

      // The remaining active Admin can reactivate the original Admin, who can
      // then sign in again with a fresh session.
      expect((await updateMember(alice.client, admin.session.user.id, { status: "active" })).status).toBe(
        200,
      );
      const reactivatedLogin = await app.client().post("/api/auth/login", {
        json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
      });
      expect(reactivatedLogin.status).toBe(200);
      expect(reactivatedLogin.json<AuthSessionResponse>().membership).toMatchObject({
        role: "admin",
        status: "active",
      });
    });
  });
});

describe("Admin member-management authorization and validation", () => {
  it("enforces Admin authority, Origin checks, input validation, paths, and methods", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-authz@example.test",
        handle: "alice-authz",
        displayName: "Alice Authz",
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      const adminId = admin.session.user.id;
      const resetPath = `/api/admin/members/${aliceId}/password-resets`;

      // Unauthenticated callers are rejected; Origin is checked first on mutations.
      const anonymous = app.client();
      expect((await listMembers(anonymous)).status).toBe(401);
      expect((await updateMember(anonymous, aliceId, { role: "admin" })).status).toBe(401);
      const anonNoOrigin = await updateMember(anonymous, aliceId, { role: "admin" }, { origin: null });
      expect(anonNoOrigin.status).toBe(403);
      expect(anonNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");
      expect(
        (await anonymous.post(resetPath)).status,
      ).toBe(401);
      const anonResetNoOrigin = await anonymous.post(resetPath, { origin: null });
      expect(anonResetNoOrigin.status).toBe(403);
      expect(anonResetNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");

      // Non-Admins cannot read or mutate member data, promote themselves, or
      // create reset links; Origin is checked before authorization.
      const aliceList = await listMembers(alice.client);
      expect(aliceList.status).toBe(403);
      expect(aliceList.json<ApiErrorBody>().error.code).toBe("forbidden");
      for (const secret of [
        ADMIN_INPUT.email,
        "alice-authz@example.test",
        ADMIN_INPUT.workspaceName,
      ]) {
        expect(aliceList.bodyText).not.toContain(secret);
      }
      for (const [userId, update] of [
        [adminId, { role: "member" }],
        [adminId, { status: "deactivated" }],
        [aliceId, { role: "admin" }],
        [aliceId, { status: "deactivated" }],
        ["usr_does_not_exist", { role: "admin" }],
      ] as const) {
        const forbidden = await updateMember(alice.client, userId, update);
        expect(forbidden.status, `${userId} ${JSON.stringify(update)}`).toBe(403);
        expect(forbidden.json<ApiErrorBody>().error.code).toBe("forbidden");
      }
      expect(
        (await updateMember(alice.client, adminId, { role: "member" }, { origin: null })).json<ApiErrorBody>()
          .error.code,
      ).toBe("origin_not_allowed");
      expect((await alice.client.post(resetPath)).status).toBe(403);
      expect((await alice.client.patch("/api/workspace", { json: { name: "Nope" } })).status).toBe(403);
      expect(
        (await alice.client.get("/api/auth/me")).json<AuthSessionResponse>().membership.role,
      ).toBe("member");

      // Origin matrix for member mutations: rejected before auth and state change.
      for (const [label, origin] of [
        ["missing", null],
        ["cross-origin", "http://evil.example"],
        ["opaque", "null"],
        ["wrong-port", `${app.baseUrl}:1`],
      ] as const) {
        const response = await updateMember(admin.client, aliceId, { role: "admin" }, { origin });
        expect(response.status, label).toBe(403);
        expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
        expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
        expect(response.setCookies, label).toEqual([]);
        const resetResponse = await admin.client.post(resetPath, { origin });
        expect(resetResponse.status, `reset ${label}`).toBe(403);
        expect(resetResponse.json<ApiErrorBody>().error.code, `reset ${label}`).toBe(
          "origin_not_allowed",
        );
      }
      expect(app.logs.combined.text).not.toContain("evil.example");

      // Validation: role/status only, explicit identity/password rejection.
      const invalidCases: Array<{ body: Record<string, unknown>; fields: string[] }> = [
        { body: {}, fields: ["update"] },
        { body: { role: "owner" }, fields: ["role"] },
        { body: { role: null }, fields: ["role"] },
        { body: { role: 1 }, fields: ["role"] },
        { body: { status: "inactive" }, fields: ["status"] },
        { body: { status: "deleted" }, fields: ["status"] },
        {
          body: {
            role: "member",
            email: "attacker@example.test",
            handle: "attacker",
            displayName: "Attacker",
            password: "new-password-value",
          },
          fields: ["displayName", "email", "handle", "password"],
        },
      ];
      for (const testCase of invalidCases) {
        const response = await updateMember(admin.client, aliceId, testCase.body);
        expect(response.status, JSON.stringify(testCase.body)).toBe(422);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, JSON.stringify(testCase.body)).toBe("validation_failed");
        expect(Object.keys(body.error.fields ?? {}).sort(), JSON.stringify(testCase.body)).toEqual(
          testCase.fields,
        );
        const serialized = response.bodyText;
        expect(serialized).not.toContain("attacker@example.test");
        expect(serialized).not.toContain("new-password-value");
        expect(serialized).not.toContain(alice.email);
      }

      const memberPath = `/api/admin/members/${aliceId}`;
      const malformed = await admin.client.patch(memberPath, {
        body: "not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");

      const arrayBody = await admin.client.patch(memberPath, { json: [aliceId] });
      expect(arrayBody.status).toBe(400);
      expect(arrayBody.json<ApiErrorBody>().error.code).toBe("invalid_json");

      const oversized = await admin.client.patch(memberPath, {
        body: JSON.stringify({ role: "admin", note: "x".repeat(20_000) }),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");

      // Wrong methods report the allowed method.
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const response = await admin.client.request(method, "/api/admin/members", { json: {} });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("GET");
      }
      for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
        const response = await admin.client.request(method, `/api/admin/members/${aliceId}`, {
          ...(method === "GET" || method === "DELETE" ? {} : { json: { role: "admin" } }),
        });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("PATCH");
      }
      for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
        const response = await admin.client.request(method, resetPath, {
          ...(method === "PATCH" ? { json: {} } : {}),
        });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("POST");
      }

      // Unknown ids and malformed paths: 404 without leaking anything; non-Admins
      // still receive 403 before any lookup.
      const missing = await updateMember(admin.client, "usr_missing_member", { role: "admin" });
      expect(missing.status).toBe(404);
      expect(missing.json<ApiErrorBody>().error.code).toBe("member_not_found");
      const missingReset = await admin.client.post("/api/admin/members/usr_missing_member/password-resets");
      expect(missingReset.status).toBe(404);
      expect(missingReset.json<ApiErrorBody>().error.code).toBe("member_not_found");
      for (const requestPath of [
        "/api/admin/members/",
        "/api/admin/members/a/b",
        `/api/admin/members/${aliceId}/password-resets/extra`,
        "/api/admin/members/%2F",
      ]) {
        const response = await admin.client.patch(requestPath, { json: { role: "admin" } });
        expect(response.status, requestPath).toBe(404);
        expect(response.json<ApiErrorBody>().error.code, requestPath).toBe("not_found");
      }

      // None of the rejected calls changed anything.
      const finalList = await listMembers(admin.client);
      expect(
        finalList.json<AdminMemberListResponse>().members.map((member) => [member.handle, member.role, member.status]),
      ).toEqual([
        ["admin", "admin", "active"],
        ["alice-authz", "member", "active"],
      ]);
      expect(
        finalList.json<AdminMemberListResponse>().members.find((member) => member.id === aliceId)
          ?.passwordReset,
      ).toBeNull();
    });
  });
});

describe("Admin member-management throttling", () => {
  it("throttles member mutations and reset-link creation per Admin, resets on success, and recovers after the window", async () => {
    const env = {
      ADMIN_MEMBER_RATE_LIMIT_MAX: "2",
      ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS: "1",
    };
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-member-throttle@example.test",
          handle: "alice-member-throttle",
          displayName: "Alice Member Throttle",
        });
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-member-throttle@example.test",
          handle: "bob-member-throttle",
          displayName: "Bob Member Throttle",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const bobId = bob.response.json<AuthSessionResponse>().user.id;

        // A successful mutation clears the Admin's window.
        expect((await updateMember(admin.client, aliceId, { role: "admin" })).status).toBe(200);

        // Rejected origins and validation failures consume no attempts.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          expect(
            (await updateMember(admin.client, bobId, { role: "admin" }, { origin: "http://evil.example" }))
              .status,
          ).toBe(403);
          expect((await updateMember(admin.client, bobId, {})).status).toBe(422);
        }

        // Two failed mutations consume the two-attempt window.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect((await updateMember(admin.client, "usr_missing", { role: "admin" })).status).toBe(404);
        }

        const limited = await updateMember(admin.client, bobId, { role: "admin" });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(2);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");

        // Reset-link creation shares the per-Admin member-mutation bucket.
        const blockedReset = await admin.client.post(
          `/api/admin/members/${bobId}/password-resets`,
        );
        expect(blockedReset.status).toBe(429);
        expect(blockedReset.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(
          (await listMembers(admin.client))
            .json<AdminMemberListResponse>()
            .members.find((member) => member.id === bobId)?.passwordReset,
        ).toBeNull();

        // The limit is per Admin: another Admin can still manage Members.
        const otherAdmin = await updateMember(alice.client, bobId, { role: "admin" });
        expect(otherAdmin.status).toBe(200);
        expect(otherAdmin.json<UpdateMemberResponse>().member.role).toBe("admin");

        // After the window passes the first Admin can mutate again.
        const recovered = await pollUntil(
          async () => {
            const response = await updateMember(admin.client, bobId, { status: "deactivated" });
            return response.status === 429 ? false : response;
          },
          {
            timeoutMs: 5_000,
            intervalMs: 50,
            description: "the Admin member-mutation throttle window to reset",
          },
        );
        if (recovered === false) {
          throw new Error("The Admin member-mutation throttle did not reset in time.");
        }
        expect(recovered.status).toBe(200);
        expect(recovered.json<UpdateMemberResponse>().member.status).toBe("deactivated");
      },
      { env },
    );

    // Successful mutations clear the window: sequential successes never consume it.
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-clear@example.test",
          handle: "alice-clear",
          displayName: "Alice Clear",
        });
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-clear@example.test",
          handle: "bob-clear",
          displayName: "Bob Clear",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const bobId = bob.response.json<AuthSessionResponse>().user.id;
        expect((await updateMember(admin.client, aliceId, { role: "admin" })).status).toBe(200);
        expect((await updateMember(admin.client, aliceId, { role: "member" })).status).toBe(200);
        expect((await updateMember(admin.client, aliceId, { role: "admin" })).status).toBe(200);

        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect((await updateMember(admin.client, "usr_missing", { role: "admin" })).status).toBe(404);
        }
        expect((await updateMember(admin.client, bobId, { role: "admin" })).status).toBe(429);
      },
      { env: { ADMIN_MEMBER_RATE_LIMIT_MAX: "2", ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS: "60" } },
    );

    // Documented default: 10 attempts per 15 minutes, per Admin.
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-default-limit@example.test",
        handle: "alice-default-limit",
        displayName: "Alice Default Limit",
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const blocked = await updateMember(admin.client, admin.session.user.id, { role: "member" });
        expect(blocked.status, `attempt ${attempt}`).toBe(409);
      }
      const limited = await updateMember(admin.client, aliceId, { role: "admin" });
      expect(limited.status).toBe(429);
      expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
      const retryAfter = Number(limited.headers.get("retry-after"));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(900);
    });
  });
});

describe("Member administration persistence", () => {
  it("persists roles and deactivation across restarts and keeps identity reserved", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-members-restart-"));
    try {
      const aliceEmail = "alice-persist@example.test";
      const aliceHandle = "alice-persist";
      const alicePassword = uniquePassword("alice-persist");
      const bobEmail = "bob-persist@example.test";
      const bobHandle = "bob-persist";
      const bobPassword = uniquePassword("bob-persist");
      let bobId = "";

      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        const alice = await joinViaInvite(first, admin.client, {
          email: aliceEmail,
          handle: aliceHandle,
          displayName: "Alice Persist",
          password: alicePassword,
        });
        const bob = await joinViaInvite(first, admin.client, {
          email: bobEmail,
          handle: bobHandle,
          displayName: "Bob Persist",
          password: bobPassword,
        });
        bobId = bob.response.json<AuthSessionResponse>().user.id;
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        expect((await updateMember(admin.client, aliceId, { role: "admin" })).status).toBe(200);
        expect((await updateMember(admin.client, bobId, { status: "deactivated" })).status).toBe(200);
      } finally {
        await first.stop();
      }

      const second = await startApp({ dataDir });
      try {
        const adminLogin = second.client();
        const login = await adminLogin.post("/api/auth/login", {
          json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
        });
        expect(login.status).toBe(200);

        const list = await adminLogin.get("/api/admin/members");
        expect(list.status).toBe(200);
        const members = list.json<AdminMemberListResponse>().members;
        expect(members.map((member) => [member.handle, member.role, member.status])).toEqual([
          ["admin", "admin", "active"],
          ["alice-persist", "admin", "active"],
          ["bob-persist", "member", "deactivated"],
        ]);
        expect(members[2]).toMatchObject({ id: bobId, email: bobEmail, handle: bobHandle });

        // Deactivated Member cannot sign in; promoted Member can administer.
        expect(
          (
            await second.client().post("/api/auth/login", {
              json: { email: bobEmail, password: bobPassword },
            })
          ).status,
        ).toBe(401);
        const aliceLogin = second.client();
        const aliceSession = await aliceLogin.post("/api/auth/login", {
          json: { email: aliceEmail, password: alicePassword },
        });
        expect(aliceSession.status).toBe(200);
        expect(aliceSession.json<AuthSessionResponse>().membership.role).toBe("admin");
        expect((await aliceLogin.get("/api/admin/members")).status).toBe(200);

        // Reserved email and Handle stay unusable for new accounts.
        const emailConflict = await adminLogin.post("/api/admin/invites", {
          json: { email: bobEmail },
        });
        expect(emailConflict.status).toBe(409);
        expect(emailConflict.json<ApiErrorBody>().error.code).toBe("email_taken");
        const freshInvite = await createInvite(adminLogin, "bob-handle-reuse@example.test");
        const handleConflict = await acceptInvite(second.client(), freshInvite.token, {
          handle: bobHandle,
          displayName: "Bob Reuse",
          password: uniquePassword("bob-reuse"),
        });
        expect(handleConflict.status).toBe(409);
        expect(handleConflict.json<ApiErrorBody>().error.code).toBe("handle_taken");

        // Reactivation after restart restores sign-in and `#general` membership.
        const reactivated = await updateMember(adminLogin, bobId, { status: "active" });
        expect(reactivated.status).toBe(200);
        const bobLogin = second.client();
        const bobSession = await bobLogin.post("/api/auth/login", {
          json: { email: bobEmail, password: bobPassword },
        });
        expect(bobSession.status).toBe(200);
        expect(bobSession.json<AuthSessionResponse>()).toMatchObject({
          user: { id: bobId, email: bobEmail, handle: bobHandle },
          membership: { role: "member", status: "active" },
          generalChannel: { slug: "general", joined: true },
        });
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
