import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  acceptInvite,
  completeFirstRunSetup,
  createInvite,
  extractInviteToken,
  joinViaInvite,
  parseSetCookie,
  pollUntil,
  startApp,
  uniqueDisplayName,
  uniqueEmail,
  uniqueHandle,
  uniquePassword,
  waitForSetupInfo,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { findDataDirBytes } from "./data-dir";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  CreateInviteResponse,
  InviteInspectResponse,
  InviteListResponse,
  InviteSummary,
  RevokeInviteResponse,
  SetupStatusResponse,
} from "../../src/shared/api";

const INVITE_TOKEN_PATTERN = /^inv_[A-Za-z0-9_-]{43}$/;
const INVITE_ID_PATTERN = /^inv_[A-Za-z0-9_-]{16}$/;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const ADMIN_INPUT = {
  workspaceName: "Invite Test Workspace",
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
  app: RunningApp;
  client: HttpClient;
  session: AuthSessionResponse;
}

async function setupAdmin(app: RunningApp): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
  expect(setup.response.status).toBe(201);
  return { app, client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function tokenFromInviteUrl(inviteUrl: string): string {
  return extractInviteToken(inviteUrl);
}

function inspectInvite(
  client: HttpClient,
  token: string,
  options: { origin?: string | null } = {},
): Promise<Awaited<ReturnType<HttpClient["post"]>>> {
  return client.post("/api/invites/inspect", { json: { token }, ...options });
}

describe("Admin invitation management", () => {
  it("creates an invite with a one-time fragment link, lists metadata, and revokes a pending invite", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);

      const created = await admin.client.post("/api/admin/invites", {
        json: { email: "  Invitee@Example.Test  " },
      });
      expect(created.status).toBe(201);
      expect(created.headers.get("content-type")).toContain("application/json");
      expect(created.headers.get("cache-control")).toBe("no-store");
      expect(created.setCookies).toEqual([]);

      const body = created.json<CreateInviteResponse>();
      expect(Object.keys(body).sort()).toEqual(["invite", "inviteUrl"]);
      expect(body.invite.id).toMatch(INVITE_ID_PATTERN);
      expect(body.invite).toMatchObject({
        email: "invitee@example.test",
        status: "pending",
        createdBy: {
          id: admin.session.user.id,
          handle: "admin",
          displayName: "Admin User",
        },
        usedAt: null,
        usedBy: null,
        revokedAt: null,
      });
      expect(Object.keys(body.invite).sort()).toEqual([
        "createdAt",
        "createdBy",
        "email",
        "expiresAt",
        "id",
        "revokedAt",
        "status",
        "usedAt",
        "usedBy",
      ]);
      expect(Number.isFinite(Date.parse(body.invite.createdAt))).toBe(true);
      expect(new Date(body.invite.createdAt).toISOString()).toBe(body.invite.createdAt);
      expect(Date.parse(body.invite.expiresAt) - Date.parse(body.invite.createdAt)).toBe(SEVEN_DAYS_MS);

      // The raw token is returned once, in the URL fragment only.
      expect(body.inviteUrl.startsWith(`${app.baseUrl}/invite#`)).toBe(true);
      const link = new URL(body.inviteUrl);
      expect(link.origin).toBe(app.baseUrl);
      expect(link.pathname).toBe("/invite");
      expect(link.search).toBe("");
      const token = tokenFromInviteUrl(body.inviteUrl);
      expect(token).toMatch(INVITE_TOKEN_PATTERN);
      expect(link.hash).toBe(`#${token}`);
      const tokenHash = sha256Hex(token);
      expect(created.bodyText).not.toContain(tokenHash);
      expect(created.bodyText).not.toContain("tokenHash");
      expect(created.bodyText).not.toContain("token_hash");

      // Listing returns metadata and derived status only: no raw token, hash, or link.
      const list = await admin.client.get("/api/admin/invites");
      expect(list.status).toBe(200);
      expect(list.headers.get("cache-control")).toBe("no-store");
      expect(list.json<InviteListResponse>()).toEqual({ invites: [body.invite] });
      for (const forbidden of [token, tokenHash, "inviteUrl", "tokenHash", "token_hash"]) {
        expect(list.bodyText).not.toContain(forbidden);
      }

      // The token is not accepted in a GET query; only metadata is returned.
      const queryAttempt = await admin.client.get(`/api/admin/invites?token=${token}`);
      expect(queryAttempt.status).toBe(200);
      expect(queryAttempt.bodyText).not.toContain(token);
      expect(queryAttempt.bodyText).not.toContain(tokenHash);

      // Revoking a pending invite records revocation metadata and reflects in the list.
      const revoked = await admin.client.delete(`/api/admin/invites/${body.invite.id}`);
      expect(revoked.status).toBe(200);
      expect(revoked.headers.get("cache-control")).toBe("no-store");
      const revokedBody = revoked.json<RevokeInviteResponse>();
      expect(revokedBody.invite).toMatchObject({
        id: body.invite.id,
        email: "invitee@example.test",
        status: "revoked",
        usedAt: null,
        usedBy: null,
      });
      expect(typeof revokedBody.invite.revokedAt).toBe("string");
      expect(Number.isFinite(Date.parse(revokedBody.invite.revokedAt ?? ""))).toBe(true);
      expect(revoked.bodyText).not.toContain(token);
      expect(revoked.bodyText).not.toContain(tokenHash);

      const listAfter = await admin.client.get("/api/admin/invites");
      expect(listAfter.json<InviteListResponse>()).toEqual({ invites: [revokedBody.invite] });

      // Only pending invites can be revoked; unknown ids are not found.
      const again = await admin.client.delete(`/api/admin/invites/${body.invite.id}`);
      expect(again.status).toBe(409);
      expect(again.headers.get("cache-control")).toBe("no-store");
      expect(again.json<ApiErrorBody>().error.code).toBe("invite_not_pending");
      expect(again.bodyText).not.toContain(token);

      const missing = await admin.client.delete("/api/admin/invites/inv_missing_invite_id");
      expect(missing.status).toBe(404);
      expect(missing.json<ApiErrorBody>().error.code).toBe("invite_not_found");
    });
  });

  it("lists invites newest first and each created link is independent", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);

      const first = await createInvite(admin.client, "first-invitee@example.test");
      const second = await createInvite(admin.client, "second-invitee@example.test");
      expect(first.token).not.toBe(second.token);

      const list = await admin.client.get("/api/admin/invites");
      expect(list.status).toBe(200);
      const invites = list.json<InviteListResponse>().invites;
      expect(invites.map((invite) => invite.email)).toEqual([
        "second-invitee@example.test",
        "first-invitee@example.test",
      ]);
      expect(invites.map((invite) => invite.id)).toEqual([
        second.response.json<CreateInviteResponse>().invite.id,
        first.response.json<CreateInviteResponse>().invite.id,
      ]);
      expect(invites.every((invite) => invite.status === "pending")).toBe(true);
      expect(list.bodyText).not.toContain(first.token);
      expect(list.bodyText).not.toContain(second.token);
    });
  });

  it("validates the bound email, rejects emails that already belong to a User, and bounds request bodies", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);

        const invalidCases: Array<Record<string, unknown>> = [
          {},
          { email: "" },
          { email: "   " },
          { email: "not-an-email" },
          { email: "invitee@" },
          { email: 42 },
          { email: null },
          { email: ["invitee@example.test"] },
        ];
        for (const payload of invalidCases) {
          const response = await admin.client.post("/api/admin/invites", { json: payload });
          expect(response.status, JSON.stringify(payload)).toBe(422);
          expect(response.headers.get("cache-control")).toBe("no-store");
          const body = response.json<ApiErrorBody>();
          expect(body.error.code, JSON.stringify(payload)).toBe("validation_failed");
          expect(Object.keys(body.error.fields ?? {}), JSON.stringify(payload)).toEqual(["email"]);
          expect(response.bodyText).not.toContain("pbkdf2");
        }

        // The Admin's own email and email case variants already belong to a User.
        for (const email of [ADMIN_INPUT.email, `  ${ADMIN_INPUT.email.toUpperCase()}  `]) {
          const response = await admin.client.post("/api/admin/invites", { json: { email } });
          expect(response.status, email).toBe(409);
          const body = response.json<ApiErrorBody>();
          expect(body.error.code, email).toBe("email_taken");
          expect(body.error.fields?.email).toMatch(/already in use/i);
          expect(response.bodyText).not.toContain(ADMIN_INPUT.email);
        }

        const malformed = await admin.client.post("/api/admin/invites", {
          body: "not json",
          headers: { "content-type": "application/json" },
        });
        expect(malformed.status).toBe(400);
        expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");

        const arrayBody = await admin.client.post("/api/admin/invites", {
          json: ["invitee@example.test"],
        });
        expect(arrayBody.status).toBe(400);
        expect(arrayBody.json<ApiErrorBody>().error.code).toBe("invalid_json");

        const oversized = await admin.client.post("/api/admin/invites", {
          body: JSON.stringify({ email: `${"a".repeat(20_000)}@example.test` }),
          headers: { "content-type": "application/json" },
        });
        expect(oversized.status).toBe(413);
        expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");

        for (const method of ["PUT", "PATCH"] as const) {
          const response = await admin.client.request(method, "/api/admin/invites", { json: {} });
          expect(response.status, method).toBe(405);
          expect(response.headers.get("allow"), method).toBe("GET, POST");
          expect(response.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
        }

        // Failed creations created nothing.
        const list = await admin.client.get("/api/admin/invites");
        expect(list.json<InviteListResponse>().invites).toEqual([]);
      },
      { env: { ADMIN_INVITE_RATE_LIMIT_MAX: "100" } },
    );
  });

  it("requires an Admin session for listing, creating, and revoking invites", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const created = await createInvite(admin.client, "auth-check@example.test");
      const inviteId = created.response.json<CreateInviteResponse>().invite.id;
      const anonymous = app.client();

      const list = await anonymous.get("/api/admin/invites");
      expect(list.status).toBe(401);
      expect(list.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(list.headers.get("access-control-allow-origin")).toBeNull();

      const create = await anonymous.post("/api/admin/invites", {
        json: { email: "anonymous@example.test" },
      });
      expect(create.status).toBe(401);
      expect(create.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(create.setCookies).toEqual([]);

      const revoke = await anonymous.delete(`/api/admin/invites/${inviteId}`);
      expect(revoke.status).toBe(401);
      expect(revoke.json<ApiErrorBody>().error.code).toBe("unauthenticated");

      // An invalid session cookie is treated exactly like no session.
      const stale = app.client({
        defaultHeaders: { cookie: `team_chat_session=sess_${"A".repeat(43)}` },
      });
      expect((await stale.get("/api/admin/invites")).status).toBe(401);
      expect((await stale.delete(`/api/admin/invites/${inviteId}`)).status).toBe(401);

      // Nothing was created or revoked by the rejected calls.
      const listAsAdmin = await admin.client.get("/api/admin/invites");
      expect(listAsAdmin.json<InviteListResponse>().invites).toHaveLength(1);
      expect(listAsAdmin.json<InviteListResponse>().invites[0]?.status).toBe("pending");
    });
  });

  it("rejects missing and cross-origin Admin invite mutations without CORS or throttling side effects", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const created = await createInvite(admin.client, "origin-check@example.test");
        const inviteId = created.response.json<CreateInviteResponse>().invite.id;

        for (const [label, origin] of [
          ["missing", null],
          ["cross-origin", "http://evil.example"],
          ["opaque", "null"],
          ["wrong-port", `${app.baseUrl}:1`],
        ] as const) {
          const createResponse = await admin.client.post("/api/admin/invites", {
            json: { email: "other@example.test" },
            origin,
          });
          expect(createResponse.status, `create ${label}`).toBe(403);
          expect(createResponse.json<ApiErrorBody>().error.code, `create ${label}`).toBe(
            "origin_not_allowed",
          );
          expect(createResponse.headers.get("access-control-allow-origin"), label).toBeNull();
          expect(createResponse.setCookies, label).toEqual([]);

          const revokeResponse = await admin.client.delete(
            `/api/admin/invites/${inviteId}`,
            { origin },
          );
          expect(revokeResponse.status, `revoke ${label}`).toBe(403);
          expect(revokeResponse.json<ApiErrorBody>().error.code, `revoke ${label}`).toBe(
            "origin_not_allowed",
          );
        }
        expect(app.logs.combined.text).not.toContain("evil.example");

        // Rejected origins neither created nor revoked invites and did not consume throttle.
        const list = await admin.client.get("/api/admin/invites");
        expect(list.json<InviteListResponse>().invites).toHaveLength(1);
        expect(list.json<InviteListResponse>().invites[0]?.status).toBe("pending");
      },
      { env: { ADMIN_INVITE_RATE_LIMIT_MAX: "1", ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS: "60" } },
    );
  });

  it("throttles Admin invite mutations per Admin by deployment config and clears on success", async () => {
    const env = { ADMIN_INVITE_RATE_LIMIT_MAX: "2", ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS: "60" };

    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        // Two failed creations (email already belongs to a User) consume the window.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const conflict = await admin.client.post("/api/admin/invites", {
            json: { email: ADMIN_INPUT.email },
          });
          expect(conflict.status).toBe(409);
        }
        const limited = await admin.client.post("/api/admin/invites", {
          json: { email: "blocked@example.test" },
        });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(60);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(limited.bodyText).not.toContain("blocked@example.test");

        const recovered = await pollUntil(
          async () => {
            const response = await admin.client.post("/api/admin/invites", {
              json: { email: "recovered@example.test" },
            });
            return response.status === 429 ? false : response;
          },
          { timeoutMs: 5_000, intervalMs: 50, description: "the Admin invite throttle window to reset" },
        );
        if (recovered === false) {
          throw new Error("The Admin invite throttle did not reset in time.");
        }
        expect(recovered.status).toBe(201);
      },
      { env: { ...env, ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS: "1" } },
    );

    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const first = await createInvite(admin.client, "first@example.test");
        const second = await createInvite(admin.client, "second@example.test");
        const third = await createInvite(admin.client, "third@example.test");
        expect(first.response.status).toBe(201);
        expect(second.response.status).toBe(201);
        expect(third.response.status).toBe(201);

        // A successful mutation clears the window, so sequential revokes succeed.
        const firstRevoke = await admin.client.delete(
          `/api/admin/invites/${first.response.json<CreateInviteResponse>().invite.id}`,
        );
        expect(firstRevoke.status).toBe(200);
        const secondRevoke = await admin.client.delete(
          `/api/admin/invites/${second.response.json<CreateInviteResponse>().invite.id}`,
        );
        expect(secondRevoke.status).toBe(200);

        // Two failures consume the window again; both create and revoke are blocked.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const conflict = await admin.client.post("/api/admin/invites", {
            json: { email: ADMIN_INPUT.email },
          });
          expect(conflict.status).toBe(409);
        }
        const blockedCreate = await admin.client.post("/api/admin/invites", {
          json: { email: "blocked@example.test" },
        });
        expect(blockedCreate.status).toBe(429);
        const blockedRevoke = await admin.client.delete(
          `/api/admin/invites/${third.response.json<CreateInviteResponse>().invite.id}`,
        );
        expect(blockedRevoke.status).toBe(429);
        expect(
          (await admin.client.get("/api/admin/invites")).json<InviteListResponse>().invites.find(
            (invite) => invite.email === "third@example.test",
          )?.status,
        ).toBe("pending");
      },
      { env },
    );
  });
});

describe("Public invite inspection", () => {
  it("returns validity, bound email, and Workspace name for a valid pending invite", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const created = await createInvite(admin.client, "  Inspect.Me@Example.Test ");
      const invite = created.response.json<CreateInviteResponse>().invite;
      const anonymous = app.client();

      const response = await anonymous.post("/api/invites/inspect", {
        json: { token: `  ${created.token}  ` },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.setCookies).toEqual([]);
      expect(response.json<InviteInspectResponse>()).toEqual({
        valid: true,
        email: "inspect.me@example.test",
        workspaceName: ADMIN_INPUT.workspaceName,
        expiresAt: invite.expiresAt,
      });
      expect(Object.keys(response.json<InviteInspectResponse>()).sort()).toEqual([
        "email",
        "expiresAt",
        "valid",
        "workspaceName",
      ]);

      // Inspection is public and starts no session.
      expect((await anonymous.get("/api/auth/me")).status).toBe(401);

      // The response never echoes the raw token, its hash, or admin metadata.
      for (const secret of [
        created.token,
        sha256Hex(created.token),
        "tokenHash",
        "token_hash",
        "createdBy",
        "inviteUrl",
        ADMIN_INPUT.email,
      ]) {
        expect(response.bodyText).not.toContain(secret);
      }
    });
  });

  it("rejects unknown, malformed, revoked, and used invites with the same generic failure and no email", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);

        const revokedInvite = await createInvite(admin.client, "revoked-inspect@example.test");
        const revokedId = revokedInvite.response.json<CreateInviteResponse>().invite.id;
        expect((await admin.client.delete(`/api/admin/invites/${revokedId}`)).status).toBe(200);

        const usedInvite = await createInvite(admin.client, "used-inspect@example.test");
        const accepted = await acceptInvite(app.client(), usedInvite.token, {
          handle: "used-inspect",
          displayName: "Used Inspect",
          password: uniquePassword("used-inspect"),
        });
        expect(accepted.status).toBe(201);

        const anonymous = app.client();
        const responses = [
          await inspectInvite(anonymous, `inv_${"Q".repeat(43)}`),
          await inspectInvite(anonymous, "not-even-a-token"),
          await inspectInvite(anonymous, revokedInvite.token),
          await inspectInvite(anonymous, usedInvite.token),
        ];
        for (const response of responses) {
          expect(response.status).toBe(404);
          expect(response.headers.get("content-type")).toContain("application/json");
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(response.setCookies).toEqual([]);
          const body = response.json<ApiErrorBody>();
          expect(body.error.code).toBe("invite_unavailable");
          expect(body.error.fields).toBeUndefined();
          expect(body.error.message).not.toContain("@");
        }
        // Every unavailable state is indistinguishable to the client.
        expect(new Set(responses.map((response) => response.bodyText)).size).toBe(1);
        for (const response of responses) {
          for (const secret of [
            "revoked-inspect@example.test",
            "used-inspect@example.test",
            ADMIN_INPUT.workspaceName,
            revokedInvite.token,
            usedInvite.token,
            "revoked_at",
            "used_at",
          ]) {
            expect(response.bodyText).not.toContain(secret);
          }
        }

        // A missing or empty token is a request-validation error, still without invite data.
        for (const payload of [{}, { token: "" }, { token: "   " }, { token: 42 }, { token: null }]) {
          const response = await anonymous.post("/api/invites/inspect", { json: payload });
          expect(response.status, JSON.stringify(payload)).toBe(422);
          const body = response.json<ApiErrorBody>();
          expect(body.error.code).toBe("validation_failed");
          expect(Object.keys(body.error.fields ?? {})).toEqual(["token"]);
          expect(response.bodyText).not.toContain(ADMIN_INPUT.workspaceName);
        }
      },
      { env: { INVITE_INSPECT_RATE_LIMIT_MAX: "100" } },
    );
  });

  it("enforces same-origin Origin and throttles inspection per client IP without clearing failed-guess budgets", async () => {
    const env = {
      INVITE_INSPECT_RATE_LIMIT_MAX: "2",
      INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS: "1",
      INVITE_ACCEPT_RATE_LIMIT_MAX: "100",
    };
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const created = await createInvite(admin.client, "throttle-inspect@example.test");
        const anonymous = app.client();

        for (const [label, origin] of [
          ["missing", null],
          ["cross-origin", "http://evil.example"],
          ["opaque", "null"],
          ["wrong-port", `${app.baseUrl}:1`],
        ] as const) {
          const response = await inspectInvite(anonymous, created.token, { origin });
          expect(response.status, label).toBe(403);
          expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
          expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
        }
        expect(app.logs.combined.text).not.toContain("evil.example");

        // Rejected origins did not consume the two-attempt window.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect((await inspectInvite(anonymous, `inv_${"W".repeat(43)}`)).status).toBe(404);
        }
        const limited = await inspectInvite(anonymous, created.token);
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.setCookies).toEqual([]);
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(2);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(limited.bodyText).not.toContain(created.token);

        // The rate-limited inspection did not invalidate the invite; once the
        // window passes, the valid invite inspects normally.
        const recovered = await pollUntil(
          async () => {
            const response = await inspectInvite(anonymous, created.token);
            return response.status === 200 ? response : false;
          },
          {
            timeoutMs: 5_000,
            intervalMs: 50,
            description: "the invite inspection throttle window to reset",
          },
        );
        if (recovered === false) {
          throw new Error("The invite inspection throttle did not reset in time.");
        }
        expect(recovered.status).toBe(200);
        expect(recovered.json<InviteInspectResponse>().email).toBe("throttle-inspect@example.test");
      },
      { env },
    );

    // Partitioned by trusted client IP; a valid inspection never clears prior
    // failed-guess budgets on the same IP, and one throttled IP never blocks another IP.
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const invited = await createInvite(admin.client, "reset-inspect@example.test");
        const ipA = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.31" },
        });
        const ipB = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.32" },
        });

        expect((await inspectInvite(ipA, `inv_${"R".repeat(43)}`)).status).toBe(404);
        expect((await inspectInvite(ipA, invited.token)).status).toBe(200);
        // Valid inspection did not clear IP A's budget: the 3rd attempt is throttled.
        const blockedA = await inspectInvite(ipA, `inv_${"R".repeat(43)}`);
        expect(blockedA.status).toBe(429);
        expect(blockedA.json<ApiErrorBody>().error.code).toBe("rate_limited");
        // Another IP retains its own independent budget.
        expect((await inspectInvite(ipB, invited.token)).status).toBe(200);
      },
      {
        env: {
          ...env,
          TRUST_PROXY_CLIENT_IP: "true",
          INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      },
    );
  });

  it("applies the documented default inspection limit of 10 attempts per 15 minutes", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const invited = await createInvite(admin.client, "default-inspect@example.test");
      const anonymous = app.client();
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const response = await inspectInvite(anonymous, `inv_${"D".repeat(43)}`);
        expect(response.status, `attempt ${attempt}`).toBe(404);
      }
      const limited = await inspectInvite(anonymous, invited.token);
      expect(limited.status).toBe(429);
      expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
      const retryAfter = Number(limited.headers.get("retry-after"));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(900);
    });
  });
});

describe("Invite acceptance", () => {
  it("accepts a valid invite: creates the bound User, active Member Membership, #general membership, and session", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const adminBody = admin.session;
      const inviteEmail = "  New.Member@Example.Test ";
      const created = await createInvite(admin.client, inviteEmail);
      const invite = created.response.json<CreateInviteResponse>().invite;
      const handle = "new-member";
      const displayName = "New Member";
      const password = uniquePassword("new-member");

      const invitee = app.client();
      const accepted = await acceptInvite(invitee, created.token, { handle, displayName, password });
      expect(accepted.status).toBe(201);
      expect(accepted.headers.get("content-type")).toContain("application/json");
      expect(accepted.headers.get("cache-control")).toBe("no-store");

      // A fresh HttpOnly/SameSite=Lax session cookie is issued for the new Member.
      expect(accepted.setCookies).toHaveLength(1);
      const cookie = parseSetCookie(accepted.setCookies[0] ?? "");
      expect(cookie).not.toBeNull();
      expect(cookie).toMatchObject({
        name: "team_chat_session",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 2_592_000,
      });
      const sessionToken = cookie?.value ?? "";
      expect(sessionToken).toMatch(/^sess_[A-Za-z0-9_-]{43}$/);
      expect(sessionToken).not.toBe(admin.client.jar.get("team_chat_session"));
      expect(invitee.jar.get("team_chat_session")).toBe(sessionToken);

      const body = accepted.json<AuthSessionResponse>();
      expect(Object.keys(body).sort()).toEqual([
        "capabilities",
        "generalChannel",
        "membership",
        "user",
        "workspace",
      ]);
      expect(body.user).toMatchObject({
        email: "new.member@example.test",
        handle,
        displayName,
        avatar: { initials: "NM" },
      });
      expect(body.user.id).toMatch(/^usr_[A-Za-z0-9_-]{16}$/);
      expect(body.membership).toMatchObject({ role: "member", status: "active" });
      expect(body.workspace).toEqual(adminBody.workspace);
      expect(body.generalChannel).toEqual(adminBody.generalChannel);
      expect(body.generalChannel).toMatchObject({
        slug: "general",
        visibility: "public",
        isGeneral: true,
        joined: true,
      });
      // Member capabilities exclude every Admin authority.
      expect(body.capabilities).toEqual({
        manageWorkspace: false,
        manageInvites: false,
        manageMembers: false,
        moderatePublicChannels: false,
        createChannels: true,
        joinPublicChannels: true,
        startDirectMessages: true,
        manageOwnProfile: true,
      });

      // The session authenticates protected endpoints and survives a re-read.
      const me = await invitee.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>()).toEqual(body);

      // The invite is consumed and lists the new User as its consumer.
      const list = await admin.client.get("/api/admin/invites");
      const listed = list.json<InviteListResponse>().invites.find((entry) => entry.id === invite.id);
      expect(listed).toMatchObject({
        email: "new.member@example.test",
        status: "used",
        usedBy: { id: body.user.id, handle, displayName },
      });
      expect(listed?.usedAt).not.toBeNull();
      expect(Number.isFinite(Date.parse(listed?.usedAt ?? ""))).toBe(true);

      // The invite can no longer be inspected or accepted.
      expect((await inspectInvite(app.client(), created.token)).status).toBe(404);
      const replayClient = app.client();
      const replay = await acceptInvite(replayClient, created.token, {
        handle: "replay-handle",
        displayName: "Replay",
        password: uniquePassword("replay"),
      });
      expect(replay.status).toBe(404);
      expect(replay.json<ApiErrorBody>().error.code).toBe("invite_unavailable");
      expect(replay.setCookies).toEqual([]);
      expect((await replayClient.get("/api/auth/me")).status).toBe(401);

      // The new Member can sign in with the bound email and chosen password.
      const loginClient = app.client();
      const login = await loginClient.post("/api/auth/login", {
        json: { email: inviteEmail, password },
      });
      expect(login.status).toBe(200);
      expect(login.json<AuthSessionResponse>().user.handle).toBe(handle);
      expect(login.json<AuthSessionResponse>().membership.role).toBe("member");

      // No response after creation or log leaks the token, password, or token
      // hash (only the one-time creation response carried the raw token).
      const serialized = [
        accepted.bodyText,
        me.bodyText,
        list.bodyText,
        app.logs.combined.text,
      ].join("\n");
      for (const secret of [
        created.token,
        sha256Hex(created.token),
        password,
        sessionToken,
        "pbkdf2",
        "passwordHash",
        "tokenHash",
      ]) {
        expect(serialized).not.toContain(secret);
      }
    });
  });

  it("keeps the bound email immutable and rejects email override attempts", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const boundEmail = "bound-invitee@example.test";
      const created = await createInvite(admin.client, boundEmail);
      const anonymous = app.client();

      for (const email of ["attacker@example.test", "", null]) {
        const response = await anonymous.post("/api/invites/accept", {
          json: {
            token: created.token,
            handle: "bound-attempt",
            displayName: "Bound Attempt",
            password: uniquePassword("bound"),
            email,
          },
        });
        expect(response.status, String(email)).toBe(422);
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, String(email)).toBe("validation_failed");
        expect(Object.keys(body.error.fields ?? {}), String(email)).toEqual(["email"]);
        expect(body.error.fields?.email).toMatch(/invite|cannot be changed/i);
        if (typeof email === "string" && email.length > 0) {
          expect(response.bodyText).not.toContain(email);
        }
        expect(response.setCookies).toEqual([]);
      }
      expect((await anonymous.get("/api/auth/me")).status).toBe(401);

      // The invite is untouched and accepts only the bound email.
      expect((await inspectInvite(app.client(), created.token)).status).toBe(200);
      const accepted = await acceptInvite(app.client(), created.token, {
        handle: "bound-invitee",
        displayName: "Bound Invitee",
        password: uniquePassword("bound"),
      });
      expect(accepted.status).toBe(201);
      expect(accepted.json<AuthSessionResponse>().user.email).toBe(boundEmail);
    });
  });

  it("rejects a taken Handle with a clear error and leaves the invite usable", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const created = await createInvite(admin.client, "handle-conflict@example.test");

      // Conflicts with the Admin's Handle.
      const adminConflict = await acceptInvite(app.client(), created.token, {
        handle: ADMIN_INPUT.handle,
        displayName: "Handle Conflict",
        password: uniquePassword("conflict"),
      });
      expect(adminConflict.status).toBe(409);
      expect(adminConflict.headers.get("cache-control")).toBe("no-store");
      expect(adminConflict.json<ApiErrorBody>().error.code).toBe("handle_taken");
      expect(adminConflict.json<ApiErrorBody>().error.fields?.handle).toMatch(/already in use/i);
      expect(adminConflict.setCookies).toEqual([]);

      // Conflicts with an existing Member's Handle.
      const existingMember = await joinViaInvite(app, admin.client, { handle: "existing-member" });
      expect(existingMember.invite.response.status).toBe(201);
      const memberConflict = await acceptInvite(app.client(), created.token, {
        handle: "existing-member",
        displayName: "Second Conflict",
        password: uniquePassword("conflict"),
      });
      expect(memberConflict.status).toBe(409);
      expect(memberConflict.json<ApiErrorBody>().error.code).toBe("handle_taken");
      expect(memberConflict.setCookies).toEqual([]);

      // No account was created for the conflicting attempts, and the invite is
      // still pending and usable with a free Handle.
      const accepted = await acceptInvite(app.client(), created.token, {
        handle: "handle-conflict",
        displayName: "Handle Conflict",
        password: uniquePassword("conflict"),
      });
      expect(accepted.status).toBe(201);
      expect(accepted.json<AuthSessionResponse>().user.handle).toBe("handle-conflict");
      const list = await admin.client.get("/api/admin/invites");
      expect(
        list
          .json<InviteListResponse>()
          .invites.filter((entry) => entry.email === "handle-conflict@example.test")
          .map((entry) => entry.status),
      ).toEqual(["used"]);
    });
  });

  it("rejects an invite whose bound email became taken and rechecks email conflicts atomically", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const email = "shared-email@example.test";
      const firstInvite = await createInvite(admin.client, email);
      const secondInvite = await createInvite(admin.client, email);

      const firstAccept = await acceptInvite(app.client(), firstInvite.token, {
        handle: "shared-first",
        displayName: "Shared First",
        password: uniquePassword("shared"),
      });
      expect(firstAccept.status).toBe(201);

      // The second invite is still pending but its bound email now belongs to a User.
      const secondAccept = await acceptInvite(app.client(), secondInvite.token, {
        handle: "shared-second",
        displayName: "Shared Second",
        password: uniquePassword("shared"),
      });
      expect(secondAccept.status).toBe(409);
      expect(secondAccept.json<ApiErrorBody>().error.code).toBe("email_taken");
      expect(secondAccept.json<ApiErrorBody>().error.fields?.email).toMatch(/already exists/i);
      expect(secondAccept.setCookies).toEqual([]);
      expect((await inspectInvite(app.client(), secondInvite.token)).status).toBe(200);

      // Two pending invites for the same email accepted concurrently: exactly
      // one creates the User, the other is rejected atomically.
      const raceEmail = "race-email@example.test";
      const raceInviteA = await createInvite(admin.client, raceEmail);
      const raceInviteB = await createInvite(admin.client, raceEmail);
      const racePassword = uniquePassword("race-email");
      const clients = [app.client(), app.client()];
      const results = await Promise.all([
        acceptInvite(clients[0]!, raceInviteA.token, {
          handle: "race-email-a",
          displayName: "Race Email A",
          password: racePassword,
        }),
        acceptInvite(clients[1]!, raceInviteB.token, {
          handle: "race-email-b",
          displayName: "Race Email B",
          password: racePassword,
        }),
      ]);
      expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
      const winnerIndex = results.findIndex((response) => response.status === 201);
      const winner = results[winnerIndex]!;
      const loser = results[1 - winnerIndex]!;
      expect(loser.json<ApiErrorBody>().error.code).toBe("email_taken");
      expect(winner.setCookies).toHaveLength(1);
      expect(loser.setCookies).toEqual([]);
      expect((await clients[winnerIndex]!.get("/api/auth/me")).status).toBe(200);
      expect((await clients[1 - winnerIndex]!.get("/api/auth/me")).status).toBe(401);

      // Exactly one User owns the race email: the winner's chosen password signs in.
      const login = await app.client().post("/api/auth/login", {
        json: { email: raceEmail, password: racePassword },
      });
      expect(login.status).toBe(200);
      expect(["race-email-a", "race-email-b"]).toContain(login.json<AuthSessionResponse>().user.handle);
    });
  });

  it("accepts a single-use invite exactly once under concurrent attempts", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const created = await createInvite(admin.client, "single-use@example.test");
      const password = uniquePassword("single-use");
      const clients = [app.client(), app.client()];
      const attempts = await Promise.all(
        clients.map((client) =>
          acceptInvite(client, created.token, {
            handle: "single-use",
            displayName: "Single Use",
            password,
          }),
        ),
      );
      expect(attempts.map((response) => response.status).sort()).toEqual([201, 404]);
      const winnerIndex = attempts.findIndex((response) => response.status === 201);
      const winner = attempts[winnerIndex]!;
      const loser = attempts[1 - winnerIndex]!;
      expect(loser.json<ApiErrorBody>().error.code).toBe("invite_unavailable");
      expect(winner.setCookies).toHaveLength(1);
      expect(loser.setCookies).toEqual([]);
      expect((await clients[winnerIndex]!.get("/api/auth/me")).status).toBe(200);
      expect((await clients[1 - winnerIndex]!.get("/api/auth/me")).status).toBe(401);

      const list = await admin.client.get("/api/admin/invites");
      const listed = list
        .json<InviteListResponse>()
        .invites.filter((entry) => entry.email === "single-use@example.test");
      expect(listed).toHaveLength(1);
      expect(listed[0]?.status).toBe("used");
      expect(listed[0]?.usedBy?.handle).toBe("single-use");
    });
  });

  it("rejects a taken Handle atomically when two invites are accepted concurrently", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const inviteA = await createInvite(admin.client, "race-handle-a@example.test");
      const inviteB = await createInvite(admin.client, "race-handle-b@example.test");
      const clients = [app.client(), app.client()];
      const results = await Promise.all([
        acceptInvite(clients[0]!, inviteA.token, {
          handle: "race-handle",
          displayName: "Race Handle A",
          password: uniquePassword("race-handle"),
        }),
        acceptInvite(clients[1]!, inviteB.token, {
          handle: "race-handle",
          displayName: "Race Handle B",
          password: uniquePassword("race-handle"),
        }),
      ]);
      expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
      const winnerIndex = results.findIndex((response) => response.status === 201);
      const winner = results[winnerIndex]!;
      const loser = results[1 - winnerIndex]!;
      expect(loser.json<ApiErrorBody>().error.code).toBe("handle_taken");
      expect(loser.json<ApiErrorBody>().error.fields?.handle).toMatch(/already in use/i);
      expect(loser.setCookies).toEqual([]);
      expect(winner.json<AuthSessionResponse>().user.handle).toBe("race-handle");

      // The losing invite remains pending and can be accepted with a free Handle.
      const loserInvite = winnerIndex === 0 ? inviteB : inviteA;
      const retry = await acceptInvite(app.client(), loserInvite.token, {
        handle: "race-handle-retry",
        displayName: "Race Handle Retry",
        password: uniquePassword("race-handle"),
      });
      expect(retry.status).toBe(201);
      expect(retry.json<AuthSessionResponse>().user.handle).toBe("race-handle-retry");
    });
  });

  it("rejects used, revoked, and forged invites without creating accounts or sessions and has no self-signup path", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);

        // Used invite.
        const usedInvite = await createInvite(admin.client, "used-reject@example.test");
        const first = await acceptInvite(app.client(), usedInvite.token, {
          handle: "used-reject",
          displayName: "Used Reject",
          password: uniquePassword("used"),
        });
        expect(first.status).toBe(201);
        const replayClient = app.client();
        const replay = await acceptInvite(replayClient, usedInvite.token, {
          handle: "used-replay",
          displayName: "Used Replay",
          password: uniquePassword("replay"),
        });

        // Revoked invite.
        const revokedInvite = await createInvite(admin.client, "revoked-reject@example.test");
        const revokedId = revokedInvite.response.json<CreateInviteResponse>().invite.id;
        expect((await admin.client.delete(`/api/admin/invites/${revokedId}`)).status).toBe(200);
        const revokedClient = app.client();
        const revoked = await acceptInvite(revokedClient, revokedInvite.token, {
          handle: "revoked-reject",
          displayName: "Revoked Reject",
          password: uniquePassword("revoked"),
        });

        // Forged token.
        const forgedClient = app.client();
        const forged = await acceptInvite(forgedClient, `inv_${"F".repeat(43)}`, {
          handle: "forged-token",
          displayName: "Forged",
          password: uniquePassword("forged"),
        });

        for (const [label, response, client] of [
          ["used", replay, replayClient],
          ["revoked", revoked, revokedClient],
          ["forged", forged, forgedClient],
        ] as const) {
          expect(response.status, label).toBe(404);
          expect(response.headers.get("cache-control"), label).toBe("no-store");
          expect(response.json<ApiErrorBody>().error.code, label).toBe("invite_unavailable");
          expect(response.setCookies, label).toEqual([]);
          expect((await client.get("/api/auth/me")).status, label).toBe(401);
        }
        // All three failures are indistinguishable.
        expect(new Set([replay.bodyText, revoked.bodyText, forged.bodyText]).size).toBe(1);
        for (const response of [replay, revoked, forged]) {
          for (const secret of [
            "used-reject@example.test",
            "revoked-reject@example.test",
            usedInvite.token,
            revokedInvite.token,
            ADMIN_INPUT.workspaceName,
          ]) {
            expect(response.bodyText).not.toContain(secret);
          }
        }

        // There is no self-signup endpoint outside a valid invite.
        for (const requestPath of ["/api/register", "/api/signup", "/api/auth/register"]) {
          const response = await app.client().post(requestPath, {
            json: {
              email: "self-signup@example.test",
              handle: "self-signup",
              displayName: "Self Signup",
              password: uniquePassword("self"),
            },
          });
          expect(response.status, requestPath).toBe(404);
          expect(response.setCookies, requestPath).toEqual([]);
        }
        expect(
          (await app.client().post("/api/auth/login", {
            json: { email: "self-signup@example.test", password: uniquePassword("self") },
          })).status,
        ).toBe(401);

        // The forged attempt created no User: its attempted Handle is still free.
        const handleCheck = await createInvite(admin.client, "handle-free@example.test");
        const accepted = await acceptInvite(app.client(), handleCheck.token, {
          handle: "forged-token",
          displayName: "Forged Token",
          password: uniquePassword("forged"),
        });
        expect(accepted.status).toBe(201);
        expect(accepted.json<AuthSessionResponse>().user.handle).toBe("forged-token");
      },
      { env: { INVITE_ACCEPT_RATE_LIMIT_MAX: "100", ADMIN_INVITE_RATE_LIMIT_MAX: "100" } },
    );
  });

  it("rejects invite inspection and acceptance before first-run setup with the generic failure", async () => {
    await withApp(async (app) => {
      const token = `inv_${"P".repeat(43)}`;
      const publicClient = app.client();

      const inspect = await inspectInvite(publicClient, token);
      expect(inspect.status).toBe(404);
      expect(inspect.headers.get("cache-control")).toBe("no-store");
      expect(inspect.json<ApiErrorBody>().error.code).toBe("invite_unavailable");
      expect(inspect.bodyText).not.toContain(token);

      const acceptClient = app.client();
      const accept = await acceptInvite(acceptClient, token, {
        handle: "pre-setup",
        displayName: "Pre Setup",
        password: uniquePassword("pre-setup"),
      });
      expect(accept.status).toBe(404);
      expect(accept.json<ApiErrorBody>().error.code).toBe("invite_unavailable");
      expect(accept.setCookies).toEqual([]);
      expect((await acceptClient.get("/api/auth/me")).status).toBe(401);
      expect((await app.client().get("/api/setup")).json<SetupStatusResponse>()).toEqual({
        setupRequired: true,
      });
    });
  });

  it("validates acceptance input, bounds bodies, handles methods, and enforces Origin", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const created = await createInvite(admin.client, "input-check@example.test");
        const anonymous = app.client();

        const invalidAcceptCases: Array<{ body: Record<string, unknown>; fields: string[] }> = [
          { body: {}, fields: ["displayName", "handle", "password", "token"] },
          {
            body: { token: created.token, handle: "Bad Handle", displayName: "", password: "short" },
            fields: ["displayName", "handle", "password"],
          },
          {
            body: { token: "   ", handle: "ok-handle", displayName: "Ok Name", password: uniquePassword("ok") },
            fields: ["token"],
          },
          {
            body: { token: 42, handle: 1, displayName: null, password: [] },
            fields: ["displayName", "handle", "password", "token"],
          },
          {
            body: { token: created.token, handle: "ok-handle", displayName: "Ok Name", password: "x".repeat(257) },
            fields: ["password"],
          },
        ];
        for (const testCase of invalidAcceptCases) {
          const response = await anonymous.post("/api/invites/accept", { json: testCase.body });
          expect(response.status, JSON.stringify(testCase.body)).toBe(422);
          expect(response.headers.get("cache-control")).toBe("no-store");
          const body = response.json<ApiErrorBody>();
          expect(body.error.code, JSON.stringify(testCase.body)).toBe("validation_failed");
          expect(
            Object.keys(body.error.fields ?? {}).sort(),
            JSON.stringify(testCase.body),
          ).toEqual(testCase.fields);
          expect(response.setCookies, JSON.stringify(testCase.body)).toEqual([]);
          const serialized = JSON.stringify(body);
          if (typeof testCase.body.password === "string" && testCase.body.password.length > 0) {
            expect(serialized).not.toContain(testCase.body.password);
          }
          expect(serialized).not.toContain("Bad Handle");
          expect(response.bodyText).not.toContain(created.token);
        }
        expect((await anonymous.get("/api/auth/me")).status).toBe(401);
        expect((await inspectInvite(app.client(), created.token)).status).toBe(200);

        for (const requestPath of ["/api/invites/inspect", "/api/invites/accept"]) {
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
            body: JSON.stringify({ token: created.token, handle: "big", displayName: "Big", password: "p".repeat(20_000) }),
            headers: { "content-type": "application/json" },
          });
          expect(oversized.status, requestPath).toBe(413);
          expect(oversized.json<ApiErrorBody>().error.code, requestPath).toBe("payload_too_large");
          expect(oversized.setCookies, requestPath).toEqual([]);
        }

        for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
          for (const requestPath of ["/api/invites/inspect", "/api/invites/accept"]) {
            const response = await anonymous.request(
              method,
              requestPath,
              method === "GET" ? {} : { json: { token: created.token } },
            );
            expect(response.status, `${method} ${requestPath}`).toBe(405);
            expect(response.headers.get("allow"), `${method} ${requestPath}`).toBe("POST");
            expect(response.json<ApiErrorBody>().error.code, `${method} ${requestPath}`).toBe(
              "method_not_allowed",
            );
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
          const inspectResponse = await inspectInvite(anonymous, created.token, { origin });
          expect(inspectResponse.status, `inspect ${label}`).toBe(403);
          expect(inspectResponse.json<ApiErrorBody>().error.code, `inspect ${label}`).toBe(
            "origin_not_allowed",
          );
          expect(inspectResponse.headers.get("access-control-allow-origin"), label).toBeNull();

          const acceptResponse = await acceptInvite(
            anonymous,
            created.token,
            { handle: "origin-attempt", displayName: "Origin Attempt", password: uniquePassword("origin") },
            { origin },
          );
          expect(acceptResponse.status, `accept ${label}`).toBe(403);
          expect(acceptResponse.json<ApiErrorBody>().error.code, `accept ${label}`).toBe(
            "origin_not_allowed",
          );
          expect(acceptResponse.headers.get("access-control-allow-origin"), label).toBeNull();
          expect(acceptResponse.setCookies, label).toEqual([]);
        }
        expect(app.logs.combined.text).not.toContain("evil.example");
        expect((await anonymous.get("/api/auth/me")).status).toBe(401);
        expect((await inspectInvite(app.client(), created.token)).status).toBe(200);
      },
      { env: { INVITE_INSPECT_RATE_LIMIT_MAX: "100", INVITE_ACCEPT_RATE_LIMIT_MAX: "100" } },
    );
  });

  it("throttles invite acceptance per client IP without clearing failed-guess budgets, ignoring validation/origin failures", async () => {
    const env = {
      INVITE_ACCEPT_RATE_LIMIT_MAX: "2",
      INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS: "60",
      INVITE_INSPECT_RATE_LIMIT_MAX: "100",
      ADMIN_INVITE_RATE_LIMIT_MAX: "100",
    };

    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const created = await createInvite(admin.client, "throttle-accept@example.test");
        const handle = "throttle-accept";
        const displayName = "Throttle Accept";
        const password = uniquePassword("throttle");
        const anonymous = app.client();

        // Validation failures and rejected origins do not consume the window.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const invalid = await anonymous.post("/api/invites/accept", {
            json: { token: created.token, handle: "short", displayName: "x", password: "short" },
          });
          expect(invalid.status).toBe(422);
          const rejectedOrigin = await acceptInvite(
            anonymous,
            created.token,
            { handle, displayName, password },
            { origin: "http://evil.example" },
          );
          expect(rejectedOrigin.status).toBe(403);
        }

        // Two unavailable-token attempts consume the window.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const invalid = await acceptInvite(anonymous, `inv_${"T".repeat(43)}`, {
            handle,
            displayName,
            password,
          });
          expect(invalid.status).toBe(404);
        }

        const limited = await acceptInvite(anonymous, created.token, {
          handle,
          displayName,
          password,
        });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.setCookies).toEqual([]);
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(2);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(limited.bodyText).not.toContain(created.token);

        // The rate-limited attempt did not consume the invite; once the window
        // passes, acceptance succeeds.
        const recovered = await pollUntil(
          async () => {
            const client = app.client();
            const response = await acceptInvite(client, created.token, {
              handle,
              displayName,
              password,
            });
            return response.status === 429 ? false : { client, response };
          },
          {
            timeoutMs: 5_000,
            intervalMs: 50,
            description: "the invite acceptance throttle window to reset",
          },
        );
        if (recovered === false) {
          throw new Error("The invite acceptance throttle did not reset in time.");
        }
        expect(recovered.response.status).toBe(201);
        expect((await recovered.client.get("/api/auth/me")).status).toBe(200);
      },
      { env: { ...env, INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS: "1" } },
    );

    // Partitioned by trusted client IP; accepting one invite does not clear
    // prior failed guesses on the same IP, and one throttled IP never blocks another IP.
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const first = await createInvite(admin.client, "accept-reset-one@example.test");
        const second = await createInvite(admin.client, "accept-reset-two@example.test");
        const firstPassword = uniquePassword("reset-one");
        const secondPassword = uniquePassword("reset-two");
        const ipA = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.41" },
        });
        const ipB = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.42" },
        });

        expect(
          (
            await acceptInvite(ipA, `inv_${"X".repeat(43)}`, {
              handle: "accept-reset-one",
              displayName: "Reset One",
              password: firstPassword,
            })
          ).status,
        ).toBe(404);
        expect(
          (
            await acceptInvite(ipA, first.token, {
              handle: "accept-reset-one",
              displayName: "Reset One",
              password: firstPassword,
            })
          ).status,
        ).toBe(201);

        // Accepting did not reset IP A's budget: a 3rd attempt from IP A hits 429.
        const blockedA = await acceptInvite(ipA, `inv_${"X".repeat(43)}`, {
          handle: "accept-reset-two",
          displayName: "Reset Two",
          password: secondPassword,
        });
        expect(blockedA.status).toBe(429);
        expect(blockedA.json<ApiErrorBody>().error.code).toBe("rate_limited");

        // Another IP retains its own independent budget and accepts cleanly.
        expect(
          (
            await acceptInvite(ipB, second.token, {
              handle: "accept-reset-two",
              displayName: "Reset Two",
              password: secondPassword,
            })
          ).status,
        ).toBe(201);
      },
      { env: { ...env, TRUST_PROXY_CLIENT_IP: "true" } },
    );
  });

  it("rotates out any session presented on the accepting request", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const adminToken = admin.client.jar.get("team_chat_session") ?? "";
      const created = await createInvite(admin.client, "rotate-invitee@example.test");

      // A failed acceptance leaves the presented session untouched.
      const failed = await acceptInvite(admin.client, `inv_${"Z".repeat(43)}`, {
        handle: "rotate-fail",
        displayName: "Rotate Fail",
        password: uniquePassword("rotate"),
      });
      expect(failed.status).toBe(404);
      expect((await admin.client.get("/api/auth/me")).status).toBe(200);

      // A successful acceptance from the same browser rotates the old session out.
      const accepted = await acceptInvite(admin.client, created.token, {
        handle: "rotate-invitee",
        displayName: "Rotate Invitee",
        password: uniquePassword("rotate"),
      });
      expect(accepted.status).toBe(201);
      const memberToken = admin.client.jar.get("team_chat_session") ?? "";
      expect(memberToken).toMatch(/^sess_[A-Za-z0-9_-]{43}$/);
      expect(memberToken).not.toBe(adminToken);

      const oldSession = app.client({
        defaultHeaders: { cookie: `team_chat_session=${adminToken}` },
      });
      expect((await oldSession.get("/api/auth/me")).status).toBe(401);
      const me = await admin.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>().user.email).toBe("rotate-invitee@example.test");
      expect(me.json<AuthSessionResponse>().membership.role).toBe("member");
    });
  });

  it("keeps raw invite tokens out of storage, logs, GET paths, and query parameters", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-invite-privacy-"));
    try {
      const email = "privacy-invitee@example.test";
      const handle = "privacy-invitee";
      const password = uniquePassword("privacy");
      let token = "";
      let inviteUrl = "";
      let adminToken = "";
      let memberToken = "";
      const app = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(app);
        adminToken = admin.client.jar.get("team_chat_session") ?? "";
        const created = await createInvite(admin.client, email);
        token = created.token;
        inviteUrl = created.inviteUrl;

        // Tokens are accepted only in POST bodies: query parameters are ignored.
        const queryInspect = await app.client().post(`/api/invites/inspect?token=${token}`, {
          json: {},
        });
        expect(queryInspect.status).toBe(422);
        expect(queryInspect.json<ApiErrorBody>().error.fields?.token).toMatch(/required/i);

        const queryAccept = await app.client().post(`/api/invites/accept?token=${token}`, {
          json: { handle, displayName: "Privacy Invitee", password },
        });
        expect(queryAccept.status).toBe(422);
        expect(queryAccept.json<ApiErrorBody>().error.fields?.token).toMatch(/required/i);
        expect(queryAccept.setCookies).toEqual([]);

        // GET requests never inspect or accept; the query token is not logged.
        const getInspect = await app.client().get(`/api/invites/inspect?token=${token}`);
        expect(getInspect.status).toBe(405);
        expect(getInspect.headers.get("allow")).toBe("POST");
        expect(getInspect.bodyText).not.toContain(token);
        const getAccept = await app.client().get(`/api/invites/accept?token=${token}`);
        expect(getAccept.status).toBe(405);
        expect(getAccept.headers.get("allow")).toBe("POST");
        expect(getAccept.bodyText).not.toContain(token);

        // The SPA route receives the fragment client-side only; HTTP never sends
        // the fragment to the server.
        const invitePage = await app.client().get(`/invite#${token}`);
        expect(invitePage.status).toBe(200);
        expect(invitePage.headers.get("content-type")).toContain("text/html");
        expect(invitePage.bodyText).toContain('<div id="root">');
        expect(invitePage.bodyText).not.toContain(token);
        const adminPage = await app.client().get("/admin/invites");
        expect(adminPage.status).toBe(200);
        expect(adminPage.headers.get("content-type")).toContain("text/html");
        expect(adminPage.bodyText).not.toContain(token);

        const inspected = await inspectInvite(app.client(), token);
        expect(inspected.status).toBe(200);
        expect(inspected.bodyText).not.toContain(token);

        const memberClient = app.client();
        const accepted = await acceptInvite(memberClient, token, {
          handle,
          displayName: "Privacy Invitee",
          password,
        });
        expect(accepted.status).toBe(201);
        memberToken = memberClient.jar.get("team_chat_session") ?? "";
        expect(memberToken).toMatch(/^sess_/);
        expect(accepted.bodyText).not.toContain(token);
        expect(accepted.bodyText).not.toContain(password);

        // Request logs record only the route pathname, never tokens or bodies.
        const logs = app.logs.combined.text;
        for (const secret of [
          token,
          sha256Hex(token),
          password,
          adminToken,
          memberToken,
          email,
          inviteUrl,
        ]) {
          expect(logs).not.toContain(secret);
        }
        expect(logs).toContain('"path":"/api/invites/inspect"');
        expect(logs).toContain('"path":"/api/invites/accept"');
        // The SPA paths are served by the static-assets fallback and are not
        // logged by the Worker; the fragment never reaches any server anyway.
        expect(logs).not.toContain("/invite#");
      } finally {
        await app.stop();
      }

      // At rest: only the SHA-256 hash of the invite token is stored, never the raw token.
      expect(token).not.toBe("");
      expect(findDataDirBytes(dataDir, token)).toBe(false);
      expect(findDataDirBytes(dataDir, sha256Hex(token))).toBe(true);
      expect(findDataDirBytes(dataDir, password)).toBe(false);
      expect(findDataDirBytes(dataDir, memberToken)).toBe(false);
      expect(findDataDirBytes(dataDir, adminToken)).toBe(false);
      expect(findDataDirBytes(dataDir, "pbkdf2-sha256$600000$")).toBe(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("persists used invites and reserved email/handle identities across restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-invite-restart-"));
    try {
      const email = "persist-invitee@example.test";
      const handle = "persist-invitee";
      const password = uniquePassword("persist-invitee");
      let token = "";
      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        const created = await createInvite(admin.client, email);
        token = created.token;
        const accepted = await acceptInvite(first.client(), token, {
          handle,
          displayName: "Persist Invitee",
          password,
        });
        expect(accepted.status).toBe(201);
        expect(accepted.json<AuthSessionResponse>().user.email).toBe(email);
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

        const list = await adminLogin.get("/api/admin/invites");
        const invites = list.json<InviteListResponse>().invites;
        expect(invites).toHaveLength(1);
        const usedInvite: InviteSummary | undefined = invites[0];
        expect(usedInvite).toMatchObject({
          email,
          status: "used",
          usedBy: { handle, displayName: "Persist Invitee" },
        });
        expect(usedInvite?.usedAt).not.toBeNull();

        // The consumed invite stays rejected after restart.
        const fresh = second.client();
        const inspect = await inspectInvite(fresh, token);
        expect(inspect.status).toBe(404);
        expect(inspect.json<ApiErrorBody>().error.code).toBe("invite_unavailable");
        const replay = await acceptInvite(fresh, token, {
          handle: "other-handle",
          displayName: "Other",
          password: uniquePassword("other"),
        });
        expect(replay.status).toBe(404);
        expect(replay.setCookies).toEqual([]);

        // The bound email and Handle remain reserved and are never reused.
        const emailConflict = await adminLogin.post("/api/admin/invites", {
          json: { email },
        });
        expect(emailConflict.status).toBe(409);
        expect(emailConflict.json<ApiErrorBody>().error.code).toBe("email_taken");

        const another = await createInvite(adminLogin, "another-invitee@example.test");
        const handleConflict = await acceptInvite(second.client(), another.token, {
          handle,
          displayName: "Takeover",
          password: uniquePassword("takeover"),
        });
        expect(handleConflict.status).toBe(409);
        expect(handleConflict.json<ApiErrorBody>().error.code).toBe("handle_taken");

        // The accepted Member can still sign in after the restart.
        const memberLogin = second.client();
        expect(
          (
            await memberLogin.post("/api/auth/login", {
              json: { email, password },
            })
          ).status,
        ).toBe(200);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("marks the acceptance session cookie Secure in production configuration", async () => {
    const env = { ENVIRONMENT: "production", APP_URL: "https://chat.example.test" };
    const origin = "https://chat.example.test";
    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        const admin = app.client();
        const setup = await admin.post("/api/setup", {
          json: { setupToken: info.setupToken, ...ADMIN_INPUT },
          origin,
        });
        expect(setup.status).toBe(201);

        const email = "prod-invitee@example.test";
        const create = await admin.post("/api/admin/invites", { json: { email }, origin });
        expect(create.status).toBe(201);
        const token = tokenFromInviteUrl(create.json<CreateInviteResponse>().inviteUrl);
        expect(create.json<CreateInviteResponse>().inviteUrl).toBe(
          `https://chat.example.test/invite#${token}`,
        );

        const member = app.client();
        const accepted = await member.post("/api/invites/accept", {
          json: {
            token,
            handle: "prod-invitee",
            displayName: "Prod Invitee",
            password: uniquePassword("prod-invitee"),
          },
          origin,
        });
        expect(accepted.status).toBe(201);
        expect(accepted.setCookies).toHaveLength(1);
        const cookieHeader = accepted.setCookies[0] ?? "";
        expect(cookieHeader).toContain("; Secure");
        expect(parseSetCookie(cookieHeader)).toMatchObject({
          name: "team_chat_session",
          httpOnly: true,
          sameSite: "lax",
          secure: true,
          maxAge: 2_592_000,
        });
        const me = await member.get("/api/auth/me");
        expect(me.status).toBe(200);
        expect(me.json<AuthSessionResponse>().membership.role).toBe("member");
        expect(me.setCookies.some((header) => header.includes("; Secure"))).toBe(true);

        const adminList = await admin.get("/api/admin/invites");
        expect(adminList.status).toBe(200);
        expect(adminList.json<InviteListResponse>().invites[0]?.status).toBe("used");
      },
      { env },
    );
  });
});

describe("Admin-only enforcement for Members", () => {
  it("forbids non-Admins from listing, creating, and revoking invites", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const pendingInvite = await createInvite(admin.client, "pending-invite@example.test");
      const pendingInviteId = pendingInvite.response.json<CreateInviteResponse>().invite.id;
      const member = await joinViaInvite(app, admin.client, {
        email: "member-check@example.test",
        handle: "member-check",
        displayName: "Member Check",
      });
      expect(member.response.json<AuthSessionResponse>().capabilities.manageInvites).toBe(false);
      expect(member.response.json<AuthSessionResponse>().membership.role).toBe("member");

      const list = await member.client.get("/api/admin/invites");
      expect(list.status).toBe(403);
      expect(list.headers.get("access-control-allow-origin")).toBeNull();
      const listBody = list.json<ApiErrorBody>();
      expect(listBody.error.code).toBe("forbidden");
      expect(listBody.error.message).toMatch(/admin/i);
      for (const secret of [
        "pending-invite@example.test",
        "member-check@example.test",
        ADMIN_INPUT.email,
        pendingInvite.token,
        ADMIN_INPUT.workspaceName,
      ]) {
        expect(list.bodyText).not.toContain(secret);
      }

      const create = await member.client.post("/api/admin/invites", {
        json: { email: "member-created@example.test" },
      });
      expect(create.status).toBe(403);
      expect(create.json<ApiErrorBody>().error.code).toBe("forbidden");
      expect(create.setCookies).toEqual([]);

      // Origin is checked before authorization for state-changing calls.
      const createNoOrigin = await member.client.post("/api/admin/invites", {
        json: { email: "member-created@example.test" },
        origin: null,
      });
      expect(createNoOrigin.status).toBe(403);
      expect(createNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");

      const revoke = await member.client.delete(`/api/admin/invites/${pendingInviteId}`);
      expect(revoke.status).toBe(403);
      expect(revoke.json<ApiErrorBody>().error.code).toBe("forbidden");

      // Non-Admin calls created and revoked nothing.
      const adminList = await admin.client.get("/api/admin/invites");
      const invites = adminList.json<InviteListResponse>().invites;
      expect(invites.map((invite) => invite.email).sort()).toEqual([
        "member-check@example.test",
        "pending-invite@example.test",
      ]);
      expect(invites.find((invite) => invite.id === pendingInviteId)?.status).toBe("pending");
      expect(invites.find((invite) => invite.email === "member-created@example.test")).toBeUndefined();
    });
  });
});
