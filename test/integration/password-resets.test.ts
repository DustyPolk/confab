import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  acceptPasswordReset,
  completeFirstRunSetup,
  createPasswordReset,
  extractResetToken,
  inspectPasswordReset,
  joinViaInvite,
  parseSetCookie,
  pollUntil,
  startApp,
  uniquePassword,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { findDataDirBytes } from "./data-dir";
import type {
  AdminMemberListResponse,
  ApiErrorBody,
  AuthSessionResponse,
  CreatePasswordResetResponse,
  PasswordResetAcceptResponse,
  PasswordResetInspectResponse,
} from "../../src/shared/api";

const RESET_TOKEN_PATTERN = /^rst_[A-Za-z0-9_-]{43}$/;
const RESET_ID_PATTERN = /^pwr_[A-Za-z0-9_-]{16}$/;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const ADMIN_INPUT = {
  workspaceName: "Reset Workspace",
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

async function setupAdmin(app: RunningApp): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function resetPath(userId: string): string {
  return `/api/admin/members/${encodeURIComponent(userId)}/password-resets`;
}

function acceptReset(
  client: HttpClient,
  token: string,
  password: string,
  options: { origin?: string | null; extraFields?: Record<string, unknown> } = {},
): Promise<HttpResponse> {
  return acceptPasswordReset(client, token, password, options);
}

function expectIsoTimestamp(value: unknown): void {
  expect(typeof value).toBe("string");
  const text = value as string;
  expect(Number.isFinite(Date.parse(text))).toBe(true);
  expect(new Date(text).toISOString()).toBe(text);
}

describe("Admin password-reset link creation", () => {
  it("creates a single-use 7-day reset link returned once with the raw token in the fragment", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const aliceEmail = "alice-reset@example.test";
      const alice = await joinViaInvite(app, admin.client, {
        email: aliceEmail,
        handle: "alice-reset",
        displayName: "Alice Reset",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const aliceId = aliceSession.user.id;

      const created = await admin.client.post(resetPath(aliceId));
      expect(created.status).toBe(201);
      expect(created.headers.get("content-type")).toContain("application/json");
      expect(created.headers.get("cache-control")).toBe("no-store");
      expect(created.setCookies).toEqual([]);

      const body = created.json<CreatePasswordResetResponse>();
      expect(Object.keys(body).sort()).toEqual(["reset", "resetUrl"]);
      expect(Object.keys(body.reset).sort()).toEqual([
        "createdAt",
        "createdBy",
        "expiresAt",
        "id",
        "revokedAt",
        "status",
        "usedAt",
        "userId",
      ]);
      expect(body.reset.id).toMatch(RESET_ID_PATTERN);
      expect(body.reset).toMatchObject({
        userId: aliceId,
        status: "pending",
        createdBy: {
          id: admin.session.user.id,
          handle: admin.session.user.handle,
          displayName: admin.session.user.displayName,
        },
        usedAt: null,
        revokedAt: null,
      });
      expectIsoTimestamp(body.reset.createdAt);
      expectIsoTimestamp(body.reset.expiresAt);
      expect(Date.parse(body.reset.expiresAt) - Date.parse(body.reset.createdAt)).toBe(SEVEN_DAYS_MS);

      // The raw token appears once, in the URL fragment only.
      expect(body.resetUrl.startsWith(`${app.baseUrl}/reset#`)).toBe(true);
      const link = new URL(body.resetUrl);
      expect(link.origin).toBe(app.baseUrl);
      expect(link.pathname).toBe("/reset");
      expect(link.search).toBe("");
      const token = extractResetToken(body.resetUrl);
      expect(token).toMatch(RESET_TOKEN_PATTERN);
      expect(link.hash).toBe(`#${token}`);
      const tokenHash = sha256Hex(token);
      // The raw token appears only inside the one-time resetUrl fragment.
      expect(created.bodyText.split(token).length - 1).toBe(1);
      for (const secret of [
        tokenHash,
        "tokenHash",
        "token_hash",
        "pbkdf2",
        ADMIN_INPUT.password,
        alice.password,
        aliceSession.user.email,
      ]) {
        expect(created.bodyText).not.toContain(secret);
      }

      // Admin member list shows only metadata and derived status, never the raw
      // token, hash, or one-time link.
      const list = await admin.client.get("/api/admin/members");
      expect(list.status).toBe(200);
      const members = list.json<AdminMemberListResponse>().members;
      const aliceListed = members.find((member) => member.id === aliceId);
      expect(aliceListed?.passwordReset).toEqual(body.reset);
      expect(members.find((member) => member.id === admin.session.user.id)?.passwordReset).toBeNull();
      for (const secret of [token, tokenHash, "resetUrl", "tokenHash", "token_hash"]) {
        expect(list.bodyText).not.toContain(secret);
      }

      // A second reset link for the same Member supersedes the first: the older
      // raw token is revoked and rejected, and the newest link works.
      const second = await createPasswordReset(admin.client, aliceId);
      expect(second.response.status).toBe(201);
      expect(second.token).not.toBe(token);
      const firstInspect = await inspectPasswordReset(app.client(), token);
      expect(firstInspect.status).toBe(404);
      expect(firstInspect.json<ApiErrorBody>().error.code).toBe("password_reset_unavailable");
      const secondInspect = await inspectPasswordReset(app.client(), second.token);
      expect(secondInspect.status).toBe(200);
      const listAfterSecond = await admin.client.get("/api/admin/members");
      const aliceAfterSecond = listAfterSecond
        .json<AdminMemberListResponse>()
        .members.find((member) => member.id === aliceId);
      expect(aliceAfterSecond?.passwordReset).toMatchObject({
        id: second.response.json<CreatePasswordResetResponse>().reset.id,
        status: "pending",
      });
      expect(listAfterSecond.bodyText).not.toContain(second.token);
      expect(listAfterSecond.bodyText).not.toContain(sha256Hex(second.token));

      // No reset link is ever returned by picker or Workspace reads.
      for (const requestPath of ["/api/members", "/api/workspace"]) {
        const response = await admin.client.get(requestPath);
        expect(response.status, requestPath).toBe(200);
        expect(response.bodyText, requestPath).not.toContain(second.token);
        expect(response.bodyText, requestPath).not.toContain(tokenHash);
      }
    });
  });

  it("surfaces createdBy issuer metadata to peer Admins on creation and member listing", async () => {
    await withApp(async (app) => {
      const adminA = await setupAdmin(app);
      const alice = await joinViaInvite(app, adminA.client, {
        email: "alice-peer-issuer@example.test",
        handle: "alice-peer-issuer",
        displayName: "Alice Target",
      });
      const bob = await joinViaInvite(app, adminA.client, {
        email: "bob-peer-admin@example.test",
        handle: "bob-peer-admin",
        displayName: "Bob Peer Admin",
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      const bobSession = bob.response.json<AuthSessionResponse>();
      const bobId = bobSession.user.id;

      // Promote Bob so two peer Admins exist.
      const promote = await adminA.client.patch(`/api/admin/members/${encodeURIComponent(bobId)}`, {
        json: { role: "admin" },
      });
      expect(promote.status).toBe(200);

      // Peer Admin Bob creates a reset link for Alice.
      const createdByBob = await createPasswordReset(bob.client, aliceId);
      const bobReset = createdByBob.response.json<CreatePasswordResetResponse>().reset;
      expect(bobReset.createdBy).toEqual({
        id: bobId,
        handle: "bob-peer-admin",
        displayName: "Bob Peer Admin",
      });
      expect(Object.keys(bobReset.createdBy).sort()).toEqual(["displayName", "handle", "id"]);

      // Admin A immediately sees Bob as the issuer on Alice's active pending reset.
      const adminAList = await adminA.client.get("/api/admin/members");
      expect(adminAList.status).toBe(200);
      const aliceSeenByAdminA = adminAList
        .json<AdminMemberListResponse>()
        .members.find((member) => member.id === aliceId);
      expect(aliceSeenByAdminA?.passwordReset).toEqual(bobReset);

      // Admin A supersedes the link; Bob sees Admin A as the new issuer,
      // and attribution persists once Alice consumes the link.
      const createdByAdminA = await createPasswordReset(adminA.client, aliceId);
      const adminAReset = createdByAdminA.response.json<CreatePasswordResetResponse>().reset;
      expect(adminAReset.createdBy).toEqual({
        id: adminA.session.user.id,
        handle: adminA.session.user.handle,
        displayName: adminA.session.user.displayName,
      });

      const bobListBeforeUse = await bob.client.get("/api/admin/members");
      expect(bobListBeforeUse.status).toBe(200);
      expect(
        bobListBeforeUse
          .json<AdminMemberListResponse>()
          .members.find((member) => member.id === aliceId)?.passwordReset,
      ).toEqual(adminAReset);

      const accept = await acceptReset(
        app.client(),
        createdByAdminA.token,
        uniquePassword("alice-peer-issuer-new"),
      );
      expect(accept.status).toBe(200);

      const bobListAfterUse = await bob.client.get("/api/admin/members");
      expect(bobListAfterUse.status).toBe(200);
      expect(
        bobListAfterUse
          .json<AdminMemberListResponse>()
          .members.find((member) => member.id === aliceId)?.passwordReset,
      ).toMatchObject({
        id: adminAReset.id,
        status: "used",
        createdBy: {
          id: adminA.session.user.id,
          handle: adminA.session.user.handle,
          displayName: adminA.session.user.displayName,
        },
      });
    });
  });

  it("requires an Admin and same-origin Origin, rejects deactivated or unknown Members, and validates paths", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-reset-authz@example.test",
          handle: "alice-reset-authz",
          displayName: "Alice Reset Authz",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const pathForAlice = resetPath(aliceId);

        // Unauthenticated and non-Admin callers cannot create reset links.
        const anonymous = app.client();
        const anon = await anonymous.post(pathForAlice);
        expect(anon.status).toBe(401);
        expect(anon.json<ApiErrorBody>().error.code).toBe("unauthenticated");
        expect(anon.setCookies).toEqual([]);
        const anonNoOrigin = await anonymous.post(pathForAlice, { origin: null });
        expect(anonNoOrigin.status).toBe(403);
        expect(anonNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");

        const member = await alice.client.post(pathForAlice);
        expect(member.status).toBe(403);
        expect(member.json<ApiErrorBody>().error.code).toBe("forbidden");
        expect(member.bodyText).not.toContain("alice-reset-authz@example.test");
        const memberNoOrigin = await alice.client.post(pathForAlice, { origin: null });
        expect(memberNoOrigin.status).toBe(403);
        expect(memberNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");

        // Origin matrix: rejected before authentication or creation.
        for (const [label, origin] of [
          ["missing", null],
          ["cross-origin", "http://evil.example"],
          ["opaque", "null"],
          ["wrong-port", `${app.baseUrl}:1`],
        ] as const) {
          const response = await admin.client.post(pathForAlice, { origin });
          expect(response.status, label).toBe(403);
          expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
          expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
          expect(response.setCookies, label).toEqual([]);
        }
        expect(app.logs.combined.text).not.toContain("evil.example");
        expect(
          (await admin.client.get("/api/admin/members"))
            .json<AdminMemberListResponse>()
            .members.find((memberEntry) => memberEntry.id === aliceId)?.passwordReset,
        ).toBeNull();

        // Unknown targets and malformed paths are 404.
        const missing = await admin.client.post(resetPath("usr_missing_member"));
        expect(missing.status).toBe(404);
        expect(missing.json<ApiErrorBody>().error.code).toBe("member_not_found");
        for (const badPath of [
          `/api/admin/members/${aliceId}/password-resets/extra`,
          "/api/admin/members//password-resets",
          "/api/admin/members/%2F/password-resets",
        ]) {
          const response = await admin.client.post(badPath);
          expect(response.status, badPath).toBe(404);
          expect(response.json<ApiErrorBody>().error.code, badPath).toBe("not_found");
        }

        // Methods: POST only.
        for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
          const response = await admin.client.request(
            method,
            pathForAlice,
            method === "GET" ? {} : { json: {} },
          );
          expect(response.status, method).toBe(405);
          expect(response.headers.get("allow"), method).toBe("POST");
        }

        // Deactivated Members cannot receive reset links.
        expect(
          (
            await admin.client.patch(`/api/admin/members/${aliceId}`, {
              json: { status: "deactivated" },
            })
          ).status,
        ).toBe(200);
        const deactivatedAttempt = await admin.client.post(pathForAlice);
        expect(deactivatedAttempt.status).toBe(409);
        const deactivatedError = deactivatedAttempt.json<ApiErrorBody>();
        expect(deactivatedError.error.code).toBe("member_deactivated");
        expect(deactivatedError.error.message).toMatch(/reactivate/i);
        expect(deactivatedAttempt.bodyText).not.toContain("alice-reset-authz@example.test");
        expect(
          (await admin.client.get("/api/admin/members"))
            .json<AdminMemberListResponse>()
            .members.find((memberEntry) => memberEntry.id === aliceId)?.passwordReset,
        ).toBeNull();

        // Reactivation allows creating a fresh reset link again.
        expect(
          (
            await admin.client.patch(`/api/admin/members/${aliceId}`, {
              json: { status: "active" },
            })
          ).status,
        ).toBe(200);
        const afterReactivation = await createPasswordReset(admin.client, aliceId);
        expect(afterReactivation.response.status).toBe(201);
      },
      { env: { ADMIN_MEMBER_RATE_LIMIT_MAX: "100" } },
    );
  });
});

describe("Public password-reset inspection", () => {
  it("returns validity, bound email, and Workspace name for a valid pending reset link", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const aliceEmail = "alice-inspect-reset@example.test";
      const alice = await joinViaInvite(app, admin.client, {
        email: aliceEmail,
        handle: "alice-inspect-reset",
        displayName: "Alice Inspect Reset",
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      const created = await createPasswordReset(admin.client, aliceId);
      const reset = created.response.json<CreatePasswordResetResponse>().reset;
      const anonymous = app.client();

      const response = await inspectPasswordReset(anonymous, `  ${created.token}  `);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.setCookies).toEqual([]);
      expect(response.json<PasswordResetInspectResponse>()).toEqual({
        valid: true,
        email: aliceEmail,
        workspaceName: ADMIN_INPUT.workspaceName,
        expiresAt: reset.expiresAt,
      });
      expect(Object.keys(response.json<PasswordResetInspectResponse>()).sort()).toEqual([
        "email",
        "expiresAt",
        "valid",
        "workspaceName",
      ]);

      // Inspection is public and starts no session.
      expect((await anonymous.get("/api/auth/me")).status).toBe(401);

      // The response never echoes the raw token, its hash, or actor metadata.
      for (const secret of [
        created.token,
        sha256Hex(created.token),
        "tokenHash",
        "token_hash",
        "createdBy",
        "resetUrl",
        ADMIN_INPUT.email,
      ]) {
        expect(response.bodyText).not.toContain(secret);
      }

      // Tokens are accepted only in POST bodies: query parameters are ignored.
      const queryInspect = await anonymous.post(
        `/api/password-resets/inspect?token=${created.token}`,
        { json: {} },
      );
      expect(queryInspect.status).toBe(422);
      expect(queryInspect.json<ApiErrorBody>().error.fields?.token).toMatch(/required/i);
      expect(queryInspect.bodyText).not.toContain(created.token);

      const getInspect = await anonymous.get(
        `/api/password-resets/inspect?token=${created.token}`,
      );
      expect(getInspect.status).toBe(405);
      expect(getInspect.headers.get("allow")).toBe("POST");
      expect(getInspect.bodyText).not.toContain(created.token);
      expect(app.logs.combined.text).not.toContain(created.token);
    });
  });

  it("rejects unknown, malformed, revoked, used, deactivated-Member, and pre-setup reset links with one generic failure", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-unavailable@example.test",
          handle: "alice-unavailable",
          displayName: "Alice Unavailable",
        });
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-unavailable@example.test",
          handle: "bob-unavailable",
          displayName: "Bob Unavailable",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const bobId = bob.response.json<AuthSessionResponse>().user.id;

        // Superseded link: creating a new link revokes the previous pending one.
        const superseded = await createPasswordReset(admin.client, aliceId);
        const active = await createPasswordReset(admin.client, aliceId);

        // Deactivation revokes a pending reset link; reactivation does not revive it.
        const deactivatedLink = await createPasswordReset(admin.client, bobId);
        expect(
          (
            await admin.client.patch(`/api/admin/members/${bobId}`, {
              json: { status: "deactivated" },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await admin.client.patch(`/api/admin/members/${bobId}`, {
              json: { status: "active" },
            })
          ).status,
        ).toBe(200);

        // Used link: accept the currently active reset link for Alice.
        const accepted = await acceptReset(app.client(), active.token, uniquePassword("used"));
        expect(accepted.status).toBe(200);

        const anonymous = app.client();
        const uninspectable = [
          await inspectPasswordReset(anonymous, superseded.token),
          await inspectPasswordReset(anonymous, active.token),
          await inspectPasswordReset(anonymous, deactivatedLink.token),
          await inspectPasswordReset(anonymous, `rst_${"Q".repeat(43)}`),
          await inspectPasswordReset(anonymous, "not-even-a-token"),
        ];
        for (const response of uninspectable) {
          expect(response.status).toBe(404);
          expect(response.headers.get("content-type")).toContain("application/json");
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(response.setCookies).toEqual([]);
          const body = response.json<ApiErrorBody>();
          expect(body.error.code).toBe("password_reset_unavailable");
          expect(body.error.fields).toBeUndefined();
          expect(body.error.message).not.toContain("@");
        }
        // Every unavailable state is indistinguishable to the client.
        expect(new Set(uninspectable.map((response) => response.bodyText)).size).toBe(1);
        for (const response of uninspectable) {
          for (const secret of [
            "alice-unavailable@example.test",
            "bob-unavailable@example.test",
            ADMIN_INPUT.email,
            ADMIN_INPUT.workspaceName,
            superseded.token,
            active.token,
            deactivatedLink.token,
            "token_hash",
            "revoked_at",
            "used_at",
          ]) {
            expect(response.bodyText).not.toContain(secret);
          }
        }

        const unacceptable = [
          await acceptReset(app.client(), superseded.token, uniquePassword("superseded")),
          await acceptReset(app.client(), active.token, uniquePassword("used-again")),
          await acceptReset(app.client(), deactivatedLink.token, uniquePassword("deactivated")),
          await acceptReset(app.client(), `rst_${"Q".repeat(43)}`, uniquePassword("forged")),
          await acceptReset(app.client(), "not-even-a-token", uniquePassword("malformed")),
        ];
        for (const response of unacceptable) {
          expect(response.status).toBe(404);
          expect(response.json<ApiErrorBody>().error.code).toBe("password_reset_unavailable");
          expect(response.setCookies).toEqual([]);
        }
        expect(new Set(unacceptable.map((response) => response.bodyText)).size).toBe(1);

        // No account was created or changed by the rejected attempts; the
        // previously used reset link stays spent and the Workspace is unchanged.
        const list = await admin.client.get("/api/admin/members");
        const listed = list.json<AdminMemberListResponse>().members;
        expect(listed.map((member) => member.handle)).toEqual([
          "admin",
          "alice-unavailable",
          "bob-unavailable",
        ]);
        expect(listed.find((member) => member.handle === "alice-unavailable")?.passwordReset).toMatchObject({
          status: "used",
          revokedAt: null,
        });
        const bobReset = listed.find((member) => member.handle === "bob-unavailable")?.passwordReset;
        expect(bobReset).toMatchObject({ status: "revoked", usedAt: null });
        expectIsoTimestamp(bobReset?.revokedAt);
        expect((await anonymous.get("/api/auth/me")).status).toBe(401);
      },
      {
        env: {
          PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: "100",
          PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: "100",
          ADMIN_MEMBER_RATE_LIMIT_MAX: "100",
        },
      },
    );

    // Before first-run setup, reset links are unavailable like any other token.
    await withApp(async (app) => {
      const token = `rst_${"P".repeat(43)}`;
      const anonymous = app.client();
      const inspect = await inspectPasswordReset(anonymous, token);
      expect(inspect.status).toBe(404);
      expect(inspect.json<ApiErrorBody>().error.code).toBe("password_reset_unavailable");
      expect(inspect.bodyText).not.toContain(token);
      const accept = await acceptReset(anonymous, token, uniquePassword("pre-setup"));
      expect(accept.status).toBe(404);
      expect(accept.json<ApiErrorBody>().error.code).toBe("password_reset_unavailable");
      expect(accept.setCookies).toEqual([]);
      expect((await anonymous.get("/api/auth/me")).status).toBe(401);
    });
  });
});

describe("Password-reset acceptance", () => {
  it("sets a new password, consumes the link, revokes all sessions, and makes old credentials stop working", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const aliceEmail = "alice-accept-reset@example.test";
      const aliceHandle = "alice-accept-reset";
      const oldPassword = uniquePassword("alice-old");
      const newPassword = uniquePassword("alice-new");
      const alice = await joinViaInvite(app, admin.client, {
        email: aliceEmail,
        handle: aliceHandle,
        displayName: "Alice Accept Reset",
        password: oldPassword,
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      const secondDevice = app.client();
      expect(
        (
          await secondDevice.post("/api/auth/login", {
            json: { email: aliceEmail, password: oldPassword },
          })
        ).status,
      ).toBe(200);
      const oldAdminToken = admin.client.jar.get("team_chat_session") ?? "";

      const created = await createPasswordReset(admin.client, aliceId);
      const reset = created.response.json<CreatePasswordResetResponse>().reset;

      // Accepting is public and starts no new session.
      const accepter = app.client();
      const accepted = await acceptReset(accepter, created.token, newPassword);
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get("content-type")).toContain("application/json");
      expect(accepted.headers.get("cache-control")).toBe("no-store");
      expect(accepted.setCookies).toEqual([]);
      const body = accepted.json<PasswordResetAcceptResponse>();
      expect(Object.keys(body)).toEqual(["passwordReset"]);
      expect(body.passwordReset).toBe(true);
      expect((await accepter.get("/api/auth/me")).status).toBe(401);

      // Every existing session of the User is revoked immediately.
      for (const client of [alice.client, secondDevice]) {
        expect((await client.get("/api/auth/me")).status).toBe(401);
        expect((await client.get("/api/workspace")).status).toBe(401);
        expect((await client.get("/api/members")).status).toBe(401);
      }
      // Other Users' sessions are unaffected.
      expect((await admin.client.get("/api/auth/me")).status).toBe(200);

      // The old password stops working; the new password signs in.
      const oldLogin = await app.client().post("/api/auth/login", {
        json: { email: aliceEmail, password: oldPassword },
      });
      expect(oldLogin.status).toBe(401);
      expect(oldLogin.json<ApiErrorBody>().error.code).toBe("invalid_credentials");
      expect(oldLogin.setCookies).toEqual([]);

      const newLoginClient = app.client();
      const newLogin = await newLoginClient.post("/api/auth/login", {
        json: { email: aliceEmail, password: newPassword },
      });
      expect(newLogin.status).toBe(200);
      const session = newLogin.json<AuthSessionResponse>();
      expect(session.user).toMatchObject({
        id: aliceId,
        email: aliceEmail,
        handle: aliceHandle,
        displayName: "Alice Accept Reset",
      });
      expect(session.membership).toMatchObject({ role: "member", status: "active" });
      expect(session.generalChannel).toMatchObject({ slug: "general", joined: true });
      expect((await newLoginClient.get("/api/auth/me")).status).toBe(200);

      // The link is spent: inspection and replay both fail generically, and the
      // replay attempt does not change the newly installed password.
      const replayInspect = await inspectPasswordReset(app.client(), created.token);
      expect(replayInspect.status).toBe(404);
      expect(replayInspect.json<ApiErrorBody>().error.code).toBe("password_reset_unavailable");
      const replayClient = app.client();
      const replay = await acceptReset(replayClient, created.token, uniquePassword("replay"));
      expect(replay.status).toBe(404);
      expect(replay.json<ApiErrorBody>().error.code).toBe("password_reset_unavailable");
      expect(replay.setCookies).toEqual([]);
      expect((await replayClient.get("/api/auth/me")).status).toBe(401);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: aliceEmail, password: newPassword },
          })
        ).status,
      ).toBe(200);

      // The Admin list shows the reset link as used with metadata only.
      const list = await admin.client.get("/api/admin/members");
      const aliceListed = list
        .json<AdminMemberListResponse>()
        .members.find((member) => member.id === aliceId);
      expect(aliceListed?.passwordReset).toMatchObject({
        id: reset.id,
        status: "used",
        revokedAt: null,
      });
      expectIsoTimestamp(aliceListed?.passwordReset?.usedAt);
      expect(aliceListed?.passwordReset?.expiresAt).toBe(reset.expiresAt);
      for (const secret of [
        created.token,
        sha256Hex(created.token),
        oldPassword,
        newPassword,
        "pbkdf2",
        "passwordHash",
      ]) {
        expect(list.bodyText).not.toContain(secret);
        expect(accepted.bodyText).not.toContain(secret);
        expect(newLogin.bodyText).not.toContain(secret);
      }
      expect(app.logs.combined.text).not.toContain(created.token);
      expect(app.logs.combined.text).not.toContain(newPassword);
      expect(app.logs.combined.text).not.toContain(oldPassword);
      expect(app.logs.combined.text).not.toContain(aliceEmail);
      // The Admin's own session token never leaks either.
      expect(app.logs.combined.text).not.toContain(oldAdminToken);
    });
  });

  it("accepts a single-use reset link exactly once under concurrent attempts", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const aliceEmail = "alice-race-reset@example.test";
      const alice = await joinViaInvite(app, admin.client, {
        email: aliceEmail,
        handle: "alice-race-reset",
        displayName: "Alice Race Reset",
        password: uniquePassword("alice-race-old"),
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      const created = await createPasswordReset(admin.client, aliceId);
      const passwordA = uniquePassword("race-a");
      const passwordB = uniquePassword("race-b");
      const clients = [app.client(), app.client()];
      const results = await Promise.all([
        acceptReset(clients[0]!, created.token, passwordA),
        acceptReset(clients[1]!, created.token, passwordB),
      ]);
      expect(results.map((response) => response.status).sort()).toEqual([200, 404]);
      const winnerIndex = results.findIndex((response) => response.status === 200);
      const loser = results[1 - winnerIndex]!;
      expect(loser.json<ApiErrorBody>().error.code).toBe("password_reset_unavailable");
      expect(loser.setCookies).toEqual([]);

      // Exactly one of the two proposed passwords is installed.
      const winnerPassword = winnerIndex === 0 ? passwordA : passwordB;
      const loserPassword = winnerIndex === 0 ? passwordB : passwordA;
      const winnerLogin = await app.client().post("/api/auth/login", {
        json: { email: aliceEmail, password: winnerPassword },
      });
      expect(winnerLogin.status).toBe(200);
      const loserLogin = await app.client().post("/api/auth/login", {
        json: { email: aliceEmail, password: loserPassword },
      });
      expect(loserLogin.status).toBe(401);

      // The link is spent for inspection as well.
      expect((await inspectPasswordReset(app.client(), created.token)).status).toBe(404);
    });
  });

  it("allows an authenticated visitor to complete their own reset and clears only the target's session cookie", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const aliceEmail = "alice-signed-in-reset@example.test";
      const alicePassword = uniquePassword("alice-signed-in");
      const alice = await joinViaInvite(app, admin.client, {
        email: aliceEmail,
        handle: "alice-signed-in-reset",
        displayName: "Alice Signed In Reset",
        password: alicePassword,
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      const newPassword = uniquePassword("alice-signed-in-new");

      // The target accepts the link from a browser that currently holds their
      // own session: the session is revoked and the stale cookie is cleared.
      const ownReset = await createPasswordReset(admin.client, aliceId);
      const acceptedOwn = await acceptReset(alice.client, ownReset.token, newPassword);
      expect(acceptedOwn.status).toBe(200);
      expect(acceptedOwn.setCookies).toHaveLength(1);
      const cleared = parseSetCookie(acceptedOwn.setCookies[0] ?? "");
      expect(cleared).toMatchObject({
        name: "team_chat_session",
        value: "",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        maxAge: 0,
      });
      expect((await alice.client.get("/api/auth/me")).status).toBe(401);

      // Another User's session can also open the reset link without losing
      // their own session; only the target's sessions are revoked.
      const adminTokenBefore = admin.client.jar.get("team_chat_session") ?? "";
      const secondReset = await createPasswordReset(admin.client, aliceId);
      const acceptedByOther = await acceptReset(
        admin.client,
        secondReset.token,
        uniquePassword("alice-other-accepted"),
      );
      expect(acceptedByOther.status).toBe(200);
      expect(acceptedByOther.setCookies).toEqual([]);
      expect(admin.client.jar.get("team_chat_session")).toBe(adminTokenBefore);
      expect((await admin.client.get("/api/auth/me")).status).toBe(200);
      expect((await admin.client.get("/api/admin/members")).status).toBe(200);
    });
  });

  it("validates acceptance input, bounds bodies, rejects identity overrides, and checks Origin", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-input-reset@example.test",
          handle: "alice-input-reset",
          displayName: "Alice Input Reset",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const created = await createPasswordReset(admin.client, aliceId);
        const anonymous = app.client();
        const validPassword = uniquePassword("valid-input");

        const invalidAcceptCases: Array<{ body: Record<string, unknown>; fields: string[] }> = [
          { body: {}, fields: ["password", "token"] },
          { body: { token: created.token, password: "short" }, fields: ["password"] },
          { body: { token: "   ", password: validPassword }, fields: ["token"] },
          {
            body: { token: created.token, password: "x".repeat(257) },
            fields: ["password"],
          },
          {
            body: { token: created.token, password: validPassword, email: "attacker@example.test" },
            fields: ["email"],
          },
          {
            body: {
              token: created.token,
              password: validPassword,
              handle: "attacker",
              displayName: "Attacker",
            },
            fields: ["displayName", "handle"],
          },
          {
            body: { token: 42, password: null, email: null },
            fields: ["email", "password", "token"],
          },
        ];
        for (const testCase of invalidAcceptCases) {
          const response = await anonymous.post("/api/password-resets/accept", {
            json: testCase.body,
          });
          expect(response.status, JSON.stringify(testCase.body)).toBe(422);
          expect(response.headers.get("cache-control")).toBe("no-store");
          const body = response.json<ApiErrorBody>();
          expect(body.error.code, JSON.stringify(testCase.body)).toBe("validation_failed");
          expect(
            Object.keys(body.error.fields ?? {}).sort(),
            JSON.stringify(testCase.body),
          ).toEqual(testCase.fields);
          expect(response.setCookies, JSON.stringify(testCase.body)).toEqual([]);
          const serialized = response.bodyText;
          expect(serialized).not.toContain(created.token);
          expect(serialized).not.toContain("attacker@example.test");
          if (typeof testCase.body.password === "string" && testCase.body.password.length > 0) {
            expect(serialized).not.toContain(testCase.body.password);
          }
        }
        // Validation failures did not consume or invalidate the link.
        expect((await inspectPasswordReset(app.client(), created.token)).status).toBe(200);

        for (const payload of [{}, { token: "" }, { token: "   " }, { token: 42 }, { token: null }]) {
          const response = await anonymous.post("/api/password-resets/inspect", { json: payload });
          expect(response.status, JSON.stringify(payload)).toBe(422);
          expect(Object.keys(response.json<ApiErrorBody>().error.fields ?? {})).toEqual(["token"]);
          expect(response.bodyText).not.toContain(ADMIN_INPUT.workspaceName);
        }

        for (const requestPath of [
          "/api/password-resets/inspect",
          "/api/password-resets/accept",
        ]) {
          const malformed = await anonymous.post(requestPath, {
            body: "not json",
            headers: { "content-type": "application/json" },
          });
          expect(malformed.status, requestPath).toBe(400);
          expect(malformed.json<ApiErrorBody>().error.code, requestPath).toBe("invalid_json");

          const arrayBody = await anonymous.post(requestPath, { json: [created.token] });
          expect(arrayBody.status, requestPath).toBe(400);
          expect(arrayBody.json<ApiErrorBody>().error.code, requestPath).toBe("invalid_json");

          const oversized = await anonymous.post(requestPath, {
            body: JSON.stringify({ token: created.token, password: "p".repeat(20_000) }),
            headers: { "content-type": "application/json" },
          });
          expect(oversized.status, requestPath).toBe(413);
          expect(oversized.json<ApiErrorBody>().error.code, requestPath).toBe("payload_too_large");
          expect(oversized.setCookies, requestPath).toEqual([]);
        }

        for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
          for (const requestPath of [
            "/api/password-resets/inspect",
            "/api/password-resets/accept",
          ]) {
            const response = await anonymous.request(method, requestPath, {
              ...(method === "GET" ? {} : { json: { token: created.token } }),
            });
            expect(response.status, `${method} ${requestPath}`).toBe(405);
            expect(response.headers.get("allow"), `${method} ${requestPath}`).toBe("POST");
            expect(response.bodyText, `${method} ${requestPath}`).not.toContain(created.token);
          }
        }

        // Origin checks run before parsing or throttling; rejected origins never mutate.
        for (const [label, origin] of [
          ["missing", null],
          ["cross-origin", "http://evil.example"],
          ["opaque", "null"],
          ["wrong-port", `${app.baseUrl}:1`],
        ] as const) {
          const inspectResponse = await inspectPasswordReset(anonymous, created.token, { origin });
          expect(inspectResponse.status, `inspect ${label}`).toBe(403);
          expect(inspectResponse.json<ApiErrorBody>().error.code, `inspect ${label}`).toBe(
            "origin_not_allowed",
          );
          expect(inspectResponse.headers.get("access-control-allow-origin"), label).toBeNull();

          const acceptResponse = await acceptReset(anonymous, created.token, validPassword, {
            origin,
          });
          expect(acceptResponse.status, `accept ${label}`).toBe(403);
          expect(acceptResponse.json<ApiErrorBody>().error.code, `accept ${label}`).toBe(
            "origin_not_allowed",
          );
          expect(acceptResponse.headers.get("access-control-allow-origin"), label).toBeNull();
          expect(acceptResponse.setCookies, label).toEqual([]);
        }
        expect(app.logs.combined.text).not.toContain("evil.example");
        expect((await anonymous.get("/api/auth/me")).status).toBe(401);
        // Rejected attempts did not change the password or consume the link.
        expect((await inspectPasswordReset(app.client(), created.token)).status).toBe(200);
        expect(
          (
            await anonymous.post("/api/password-resets/accept?token=" + created.token, {
              json: { password: validPassword },
            })
          ).status,
        ).toBe(422);
        expect((await inspectPasswordReset(app.client(), created.token)).status).toBe(200);
      },
      {
        env: {
          PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: "100",
          PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: "100",
          ADMIN_MEMBER_RATE_LIMIT_MAX: "100",
        },
      },
    );
  });

  it("throttles reset inspection and acceptance per client IP without clearing failed-guess budgets", async () => {
    // Inspection throttling: configurable window, recovery, and reset on success.
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-inspect-throttle@example.test",
          handle: "alice-inspect-throttle",
          displayName: "Alice Inspect Throttle",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const created = await createPasswordReset(admin.client, aliceId);
        const anonymous = app.client();

        // Rejected origins and validation errors consume no attempts.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          expect(
            (await inspectPasswordReset(anonymous, created.token, { origin: "http://evil.example" }))
              .status,
          ).toBe(403);
          expect((await anonymous.post("/api/password-resets/inspect", { json: {} })).status).toBe(422);
        }

        // Two unavailable-token inspections consume the two-attempt window.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect((await inspectPasswordReset(anonymous, `rst_${"W".repeat(43)}`)).status).toBe(404);
        }
        const limited = await inspectPasswordReset(anonymous, created.token);
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.setCookies).toEqual([]);
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(2);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(limited.bodyText).not.toContain(created.token);

        // The rate-limited inspection did not invalidate the link.
        const recovered = await pollUntil(
          async () => {
            const response = await inspectPasswordReset(anonymous, created.token);
            return response.status === 200 ? response : false;
          },
          {
            timeoutMs: 5_000,
            intervalMs: 50,
            description: "the reset inspection throttle window to reset",
          },
        );
        if (recovered === false) {
          throw new Error("The reset inspection throttle did not reset in time.");
        }
        expect(recovered.status).toBe(200);
      },
      {
        env: {
          PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: "2",
          PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS: "1",
          PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: "100",
        },
      },
    );

    // Inspection is partitioned by trusted client IP and valid inspection never
    // clears prior failed-guess budgets on the same IP.
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-inspect-partition@example.test",
          handle: "alice-inspect-part",
          displayName: "Alice Inspect Part",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const created = await createPasswordReset(admin.client, aliceId);
        const ipA = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.51" },
        });
        const ipB = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.52" },
        });

        expect((await inspectPasswordReset(ipA, `rst_${"R".repeat(43)}`)).status).toBe(404);
        expect((await inspectPasswordReset(ipA, created.token)).status).toBe(200);
        // Valid inspection did not clear IP A's budget: 3rd attempt hits 429.
        expect((await inspectPasswordReset(ipA, `rst_${"R".repeat(43)}`)).status).toBe(429);
        // Another IP retains its own independent budget.
        expect((await inspectPasswordReset(ipB, created.token)).status).toBe(200);
      },
      {
        env: {
          TRUST_PROXY_CLIENT_IP: "true",
          PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: "2",
          PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS: "60",
          PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: "100",
        },
      },
    );

    // Acceptance throttling: configurable window, recovery, and reset on success.
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-accept-throttle@example.test",
          handle: "alice-accept-throttle",
          displayName: "Alice Accept Throttle",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const created = await createPasswordReset(admin.client, aliceId);
        const anonymous = app.client();
        const password = uniquePassword("accept-throttle");

        // Validation failures and rejected origins consume no attempts.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          expect(
            (await acceptReset(anonymous, created.token, "short", { origin: "http://evil.example" }))
              .status,
          ).toBe(403);
          expect((await acceptReset(anonymous, created.token, "short")).status).toBe(422);
        }

        // Two unavailable-token acceptances consume the window.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect((await acceptReset(anonymous, `rst_${"T".repeat(43)}`, password)).status).toBe(404);
        }
        const limited = await acceptReset(anonymous, created.token, password);
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.setCookies).toEqual([]);
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(2);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(limited.bodyText).not.toContain(created.token);

        // The rate-limited attempt did not consume the link; it works once the
        // window passes.
        const recovered = await pollUntil(
          async () => {
            const response = await acceptReset(app.client(), created.token, password);
            return response.status === 429 ? false : response;
          },
          {
            timeoutMs: 5_000,
            intervalMs: 50,
            description: "the reset acceptance throttle window to reset",
          },
        );
        if (recovered === false) {
          throw new Error("The reset acceptance throttle did not reset in time.");
        }
        expect(recovered.status).toBe(200);
        expect(recovered.json<PasswordResetAcceptResponse>().passwordReset).toBe(true);
        expect(
          (
            await app.client().post("/api/auth/login", {
              json: { email: "alice-accept-throttle@example.test", password },
            })
          ).status,
        ).toBe(200);
      },
      {
        env: {
          PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: "2",
          PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS: "1",
          PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: "100",
          ADMIN_MEMBER_RATE_LIMIT_MAX: "100",
        },
      },
    );

    // Acceptance is partitioned by trusted client IP and does not clear prior
    // failed guesses on the same IP.
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-accept-clear@example.test",
          handle: "alice-accept-clear",
          displayName: "Alice Accept Clear",
        });
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-accept-clear@example.test",
          handle: "bob-accept-clear",
          displayName: "Bob Accept Clear",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const bobId = bob.response.json<AuthSessionResponse>().user.id;
        const aliceReset = await createPasswordReset(admin.client, aliceId);
        const bobReset = await createPasswordReset(admin.client, bobId);
        const ipA = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.61" },
        });
        const ipB = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.62" },
        });

        // Failure then success exhausts IP A's 2-attempt budget without resetting it.
        expect(
          (await acceptReset(ipA, `rst_${"X".repeat(43)}`, uniquePassword("x"))).status,
        ).toBe(404);
        expect(
          (await acceptReset(ipA, aliceReset.token, uniquePassword("alice-clear"))).status,
        ).toBe(200);
        expect(
          (await acceptReset(ipA, `rst_${"X".repeat(43)}`, uniquePassword("x"))).status,
        ).toBe(429);

        // Another IP retains its own independent budget and accepts cleanly.
        expect(
          (await acceptReset(ipB, bobReset.token, uniquePassword("bob-clear"))).status,
        ).toBe(200);
      },
      {
        env: {
          TRUST_PROXY_CLIENT_IP: "true",
          PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: "2",
          PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS: "60",
          PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: "100",
          ADMIN_MEMBER_RATE_LIMIT_MAX: "100",
        },
      },
    );

    // Documented defaults: 10 inspection and 10 acceptance attempts per 15 minutes.
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-default-reset@example.test",
        handle: "alice-default-reset",
        displayName: "Alice Default Reset",
      });
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      const created = await createPasswordReset(admin.client, aliceId);
      const anonymous = app.client();

      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const response = await inspectPasswordReset(anonymous, `rst_${"D".repeat(43)}`);
        expect(response.status, `inspect attempt ${attempt}`).toBe(404);
      }
      const inspectLimited = await inspectPasswordReset(anonymous, created.token);
      expect(inspectLimited.status).toBe(429);
      expect(inspectLimited.json<ApiErrorBody>().error.code).toBe("rate_limited");
      const inspectRetryAfter = Number(inspectLimited.headers.get("retry-after"));
      expect(Number.isInteger(inspectRetryAfter)).toBe(true);
      expect(inspectRetryAfter).toBeGreaterThan(0);
      expect(inspectRetryAfter).toBeLessThanOrEqual(900);

      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const response = await acceptReset(anonymous, `rst_${"D".repeat(43)}`, uniquePassword("d"));
        expect(response.status, `accept attempt ${attempt}`).toBe(404);
      }
      const acceptLimited = await acceptReset(anonymous, created.token, uniquePassword("d"));
      expect(acceptLimited.status).toBe(429);
      expect(acceptLimited.json<ApiErrorBody>().error.code).toBe("rate_limited");
      const acceptRetryAfter = Number(acceptLimited.headers.get("retry-after"));
      expect(Number.isInteger(acceptRetryAfter)).toBe(true);
      expect(acceptRetryAfter).toBeGreaterThan(0);
      expect(acceptRetryAfter).toBeLessThanOrEqual(900);

      // The throttled link remains pending in metadata.
      const list = await admin.client.get("/api/admin/members");
      expect(
        list.json<AdminMemberListResponse>().members.find((member) => member.id === aliceId)
          ?.passwordReset?.status,
      ).toBe("pending");
    });
  });

  it("throttles reset-link creation per Admin and clears the window on success", async () => {
    const env = { ADMIN_MEMBER_RATE_LIMIT_MAX: "1", ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS: "60" };
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-create-throttle@example.test",
          handle: "alice-create-throttle",
          displayName: "Alice Create Throttle",
        });
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-create-throttle@example.test",
          handle: "bob-create-throttle",
          displayName: "Bob Create Throttle",
        });
        const aliceId = alice.response.json<AuthSessionResponse>().user.id;
        const bobId = bob.response.json<AuthSessionResponse>().user.id;

        // Sequential successes each clear the one-attempt window.
        expect((await createPasswordReset(admin.client, aliceId)).response.status).toBe(201);
        expect((await createPasswordReset(admin.client, bobId)).response.status).toBe(201);
        expect((await createPasswordReset(admin.client, aliceId)).response.status).toBe(201);

        // A failed mutation consumes the window and blocks reset creation.
        expect((await admin.client.post(resetPath("usr_missing_member"))).status).toBe(404);
        const blocked = await admin.client.post(resetPath(bobId));
        expect(blocked.status).toBe(429);
        expect(blocked.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(blocked.bodyText).not.toContain("bob-create-throttle@example.test");
      },
      { env },
    );
  });
});

describe("Password-reset token privacy", () => {
  it("keeps raw reset tokens out of storage, logs, GET paths, and query parameters", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-reset-privacy-"));
    try {
      const email = "privacy-reset@example.test";
      const handle = "privacy-reset";
      const oldPassword = uniquePassword("privacy-old");
      const newPassword = uniquePassword("privacy-new");
      let token = "";
      let tokenHash = "";
      let resetUrl = "";
      let adminToken = "";
      let memberToken = "";
      const app = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(app);
        adminToken = admin.client.jar.get("team_chat_session") ?? "";
        const member = await joinViaInvite(app, admin.client, {
          email,
          handle,
          displayName: "Privacy Reset",
          password: oldPassword,
        });
        const memberId = member.response.json<AuthSessionResponse>().user.id;
        memberToken = member.client.jar.get("team_chat_session") ?? "";
        const created = await createPasswordReset(admin.client, memberId);
        token = created.token;
        resetUrl = created.resetUrl;
        tokenHash = sha256Hex(token);

        // Tokens are accepted only in POST bodies: query parameters are ignored.
        const queryInspect = await app.client().post(
          `/api/password-resets/inspect?token=${token}`,
          { json: {} },
        );
        expect(queryInspect.status).toBe(422);
        expect(queryInspect.json<ApiErrorBody>().error.fields?.token).toMatch(/required/i);
        const queryAccept = await app.client().post(
          `/api/password-resets/accept?token=${token}`,
          { json: { password: newPassword } },
        );
        expect(queryAccept.status).toBe(422);
        expect(queryAccept.json<ApiErrorBody>().error.fields?.token).toMatch(/required/i);
        expect(queryAccept.setCookies).toEqual([]);

        // GET requests never inspect or accept; the query token is not logged.
        for (const requestPath of [
          `/api/password-resets/inspect?token=${token}`,
          `/api/password-resets/accept?token=${token}`,
        ]) {
          const get = await app.client().get(requestPath);
          expect(get.status, requestPath).toBe(405);
          expect(get.headers.get("allow"), requestPath).toBe("POST");
          expect(get.bodyText, requestPath).not.toContain(token);
        }

        // The SPA routes receive only fragments client-side; HTTP never sends
        // the fragment to the server.
        for (const webPath of ["/reset", "/admin/members"]) {
          const page = await app.client().get(webPath);
          expect(page.status, webPath).toBe(200);
          expect(page.headers.get("content-type"), webPath).toContain("text/html");
          expect(page.bodyText, webPath).toContain('<div id="root">');
          expect(page.bodyText, webPath).not.toContain(token);
        }

        const inspected = await inspectPasswordReset(app.client(), token);
        expect(inspected.status).toBe(200);
        expect(inspected.bodyText).not.toContain(token);
        expect(inspected.bodyText).not.toContain(tokenHash);

        const accepted = await acceptReset(app.client(), token, newPassword);
        expect(accepted.status).toBe(200);
        expect(accepted.bodyText).not.toContain(token);
        expect(accepted.bodyText).not.toContain(tokenHash);
        expect(accepted.bodyText).not.toContain(newPassword);
        expect(accepted.bodyText).not.toContain(oldPassword);

        // Request logs record only route pathnames, never tokens, hashes,
        // emails, passwords, session cookies, or reset URLs.
        const logs = app.logs.combined.text;
        for (const secret of [
          token,
          tokenHash,
          oldPassword,
          newPassword,
          adminToken,
          memberToken,
          email,
          resetUrl,
        ]) {
          expect(logs).not.toContain(secret);
        }
        expect(logs).toContain('"path":"/api/password-resets/inspect"');
        expect(logs).toContain('"path":"/api/password-resets/accept"');
        expect(logs).toContain(
          `"path":"/api/admin/members/${memberId}/password-resets"`,
        );
        expect(logs).not.toContain("/reset#");
      } finally {
        await app.stop();
      }

      // At rest: only the SHA-256 hash of the reset token is stored, never the
      // raw token, reset URL, or either plaintext password.
      expect(token).not.toBe("");
      expect(findDataDirBytes(dataDir, token)).toBe(false);
      expect(findDataDirBytes(dataDir, tokenHash)).toBe(true);
      expect(findDataDirBytes(dataDir, resetUrl)).toBe(false);
      expect(findDataDirBytes(dataDir, oldPassword)).toBe(false);
      expect(findDataDirBytes(dataDir, newPassword)).toBe(false);
      expect(findDataDirBytes(dataDir, memberToken)).toBe(false);
      expect(findDataDirBytes(dataDir, adminToken)).toBe(false);
      expect(findDataDirBytes(dataDir, "pbkdf2-sha256$600000$")).toBe(true);
      expect(token).toMatch(RESET_TOKEN_PATTERN);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
