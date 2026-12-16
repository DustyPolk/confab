import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  parseSetCookie,
  startApp,
  uniquePassword,
  type RunningApp,
  type SetupInput,
} from "../harness";
import type { ApiErrorBody, SessionBody, SetupStatusBody } from "./api-types";

async function withApp<T>(fn: (app: RunningApp) => Promise<T>): Promise<T> {
  const app = await startApp();
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

function setupInput(overrides: Partial<SetupInput> = {}): Partial<SetupInput> {
  return {
    workspaceName: "Auth Test Workspace",
    email: "auth-admin@example.test",
    handle: "auth-admin",
    displayName: "Auth Admin",
    password: uniquePassword("auth-password"),
    ...overrides,
  };
}

describe("protected routes and session authentication", () => {
  it("rejects unauthenticated and invalid-session requests without leaking data", async () => {
    await withApp(async (app) => {
      const client = app.client();

      const anonymous = await client.get("/api/auth/me");
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("content-type")).toContain("application/json");
      expect(anonymous.headers.get("cache-control")).toBe("no-store");
      expect(anonymous.setCookies).toEqual([]);
      expect(anonymous.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(anonymous.bodyText).not.toContain("example.test");
      expect(anonymous.bodyText).not.toContain("setupToken");

      for (const cookie of [
        "team_chat_session=sess_" + "A".repeat(43),
        "team_chat_session=not-a-session-token",
        "team_chat_session=",
        "other=1",
        "team_chat_session=sess_" + "A".repeat(43) + "; extra=1",
      ]) {
        const response = await client.get("/api/auth/me", { headers: { cookie } });
        expect(response.status, cookie).toBe(401);
        expect(response.json<ApiErrorBody>().error.code, cookie).toBe("unauthenticated");
        expect(response.setCookies, cookie).toEqual([]);
      }
    });
  });

  it("returns the signed-in User, Membership, Workspace, and #general and refreshes the session cookie", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const setupBody = setup.response.json<SessionBody>();

      const me = await setup.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.headers.get("content-type")).toContain("application/json");
      expect(me.headers.get("cache-control")).toBe("no-store");
      expect(me.json<SessionBody>()).toEqual(setupBody);

      // The rolling session cookie is re-issued with the same opaque token and
      // the same protective attributes.
      expect(me.setCookies).toHaveLength(1);
      const refreshed = parseSetCookie(me.setCookies[0] ?? "");
      expect(refreshed).not.toBeNull();
      expect(refreshed).toMatchObject({
        name: "team_chat_session",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 2_592_000,
      });
      expect(refreshed?.value).toBe(setup.client.jar.get("team_chat_session"));
      expect(refreshed?.value).toMatch(/^sess_[A-Za-z0-9_-]{43}$/);

      // The raw session token appears only in the cookie, never in JSON or logs.
      const rawToken = refreshed?.value ?? "";
      expect(me.bodyText).not.toContain(rawToken);
      expect(me.bodyText).not.toContain(setup.input.password);
      expect(me.bodyText).not.toContain(setup.info.setupToken);
      expect(me.bodyText).not.toContain("pbkdf2");
      expect(me.bodyText).not.toContain("passwordHash");
      expect(me.bodyText).not.toContain("tokenHash");
      expect(app.logs.combined.text).not.toContain(setup.input.password);
      expect(app.logs.combined.text).not.toContain(rawToken);

      // Setup status stays closed and reveals nothing about the Workspace/Admin.
      const setupStatus = await setup.client.get("/api/setup");
      expect(setupStatus.json<SetupStatusBody>()).toEqual({ setupRequired: false });
      expect(setupStatus.bodyText).not.toContain(setupBody.workspace.name);
      expect(setupStatus.bodyText).not.toContain(setupBody.user.email);
    });
  });

  it("authenticates only from the session cookie, not from an Authorization header", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const rawToken = setup.client.jar.get("team_chat_session") ?? "";
      expect(rawToken).toMatch(/^sess_/);

      const headerOnly = await app.client().get("/api/auth/me", {
        headers: { authorization: `Bearer ${rawToken}` },
      });
      expect(headerOnly.status).toBe(401);
      expect(headerOnly.setCookies).toEqual([]);

      const cookieClient = app.client({ defaultHeaders: { authorization: `Bearer ${rawToken}` } });
      cookieClient.jar.store(setup.response.setCookies);
      const withCookie = await cookieClient.get("/api/auth/me");
      expect(withCookie.status).toBe(200);
      expect(withCookie.json<SessionBody>().user.handle).toBe("auth-admin");
    });
  });

  it("rejects unsupported methods on protected endpoints", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);

      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const response = await setup.client.request(method, "/api/auth/me", { json: {} });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("GET");
        expect(response.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }
    });
  });
});
