import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  parseSetCookie,
  pollUntil,
  startApp,
  uniquePassword,
  waitForSetupInfo,
  type HttpClient,
  type RunningApp,
  type SetupInfo,
  type StartAppOptions,
} from "../harness";
import type { ApiErrorBody, AuthSessionResponse, SetupStatusResponse } from "../../src/shared/api";
import { findDataDirBytes } from "./data-dir";

const VALID_SETUP = {
  workspaceName: "Test Workspace",
  email: "admin@example.test",
  handle: "admin",
  displayName: "Admin User",
  password: "correct-horse-battery",
} as const;

function setupPayload(setupToken?: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...VALID_SETUP,
    ...(setupToken !== undefined ? { setupToken } : {}),
    ...overrides,
  };
}

function wrongToken(character: string): string {
  return `setup_${character.repeat(43)}`;
}

async function withApp<T>(fn: (app: RunningApp) => Promise<T>, options?: StartAppOptions): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

async function postSetup(
  client: HttpClient,
  payload: Record<string, unknown>,
  options: { origin?: string | null } = {},
): Promise<Awaited<ReturnType<HttpClient["post"]>>> {
  return client.post("/api/setup", { json: payload, ...options });
}

describe("first-run setup state", () => {
  it("reports setup required and logs the APP_URL-based setup URL and token on a fresh start", async () => {
    await withApp(async (app) => {
      const info = await waitForSetupInfo(app);

      expect(info.setupUrl).toBe(`${app.baseUrl}/setup`);
      expect(info.setupToken).toMatch(/^setup_[A-Za-z0-9_-]{43}$/);
      expect(app.logs.stdout.text).toContain(info.setupToken);
      expect(app.logs.combined.text).toContain(info.logLine);

      // Application log lines are timestamped JSON events on stdout.
      const logPayload = JSON.parse(info.logLine) as Record<string, unknown>;
      expect(logPayload).toMatchObject({
        level: "info",
        event: "setup",
        msg: "first-run setup required",
        setupUrl: `${app.baseUrl}/setup`,
        setupToken: info.setupToken,
      });
      expect(Number.isFinite(Date.parse(String(logPayload.ts)))).toBe(true);

      const response = await app.client().get("/api/setup");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.json<SetupStatusResponse>()).toEqual({ setupRequired: true, emailEnabled: false });
      // The status endpoint never reveals the token or its hash.
      expect(response.bodyText).not.toContain(info.setupToken);
      expect(response.bodyText).not.toContain("setupToken");
      expect(response.bodyText).not.toContain("tokenHash");
    });
  });

  it("rotates the setup token on restart while no Workspace exists", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-setup-restart-"));
    try {
      let firstInfo: SetupInfo | undefined;
      const first = await startApp({ dataDir });
      try {
        firstInfo = await waitForSetupInfo(first);
        expect((await first.client().get("/api/setup")).json<SetupStatusResponse>()).toEqual({
          setupRequired: true,
          emailEnabled: false,
        });
      } finally {
        await first.stop();
      }
      if (firstInfo === undefined) {
        throw new Error("The first app did not log setup information.");
      }

      const second = await startApp({ dataDir });
      try {
        const secondInfo = await waitForSetupInfo(second);

        expect(secondInfo.setupToken).not.toBe(firstInfo.setupToken);
        expect(secondInfo.setupUrl).toBe(`${second.baseUrl}/setup`);
        expect(second.logs.stdout.text).not.toContain(firstInfo.setupToken);
        expect((await second.client().get("/api/setup")).json<SetupStatusResponse>()).toEqual({
          setupRequired: true,
          emailEnabled: false,
        });
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("stores no plaintext copy of the setup token in the data directory", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-setup-hash-"));
    try {
      let token = "";
      const app = await startApp({ dataDir });
      try {
        token = (await waitForSetupInfo(app)).setupToken;
        expect((await app.client().get("/api/setup")).status).toBe(200);
      } finally {
        await app.stop();
      }

      expect(token).not.toBe("");
      expect(findDataDirBytes(dataDir, token)).toBe(false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("setup request protection", () => {
  it("rejects missing and cross-origin requests without enabling CORS", async () => {
    await withApp(async (app) => {
      const info = await waitForSetupInfo(app);
      const client = app.client();
      const payload = setupPayload(info.setupToken);

      for (const [label, origin] of [
        ["missing", null],
        ["cross-origin", "http://evil.example"],
        ["opaque", "null"],
        ["wrong-port", `${app.baseUrl}:1`],
      ] as const) {
        const response = await client.post("/api/setup", { json: payload, origin });
        expect(response.status, label).toBe(403);
        expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
        expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
        expect(response.setCookies, label).toEqual([]);
      }

      expect((await client.get("/api/setup")).headers.get("access-control-allow-origin")).toBeNull();
      expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({ setupRequired: true, emailEnabled: false });
      expect(app.logs.stdout.text).not.toContain("evil.example");
    });
  });

  it("does not consume setup throttling for rejected origins", async () => {
    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        const client = app.client();

        for (let attempt = 0; attempt < 5; attempt += 1) {
          const rejected = await postSetup(client, setupPayload(info.setupToken), {
            origin: "http://evil.example",
          });
          expect(rejected.status).toBe(403);
          expect(rejected.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");
        }

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const invalid = await postSetup(client, setupPayload(wrongToken("A")));
          expect(invalid.status).toBe(403);
          expect(invalid.json<ApiErrorBody>().error.code).toBe("invalid_setup_token");
        }

        const limited = await postSetup(client, setupPayload(info.setupToken));
        expect(limited.status).toBe(429);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
      },
      { env: { SETUP_RATE_LIMIT_MAX: "2", SETUP_RATE_LIMIT_WINDOW_SECONDS: "60" } },
    );
  });
});

describe("setup token and input validation", () => {
  it("requires the setup token and never reveals setup secrets", async () => {
    await withApp(async (app) => {
      const info = await waitForSetupInfo(app);
      const client = app.client();

      const missing = await postSetup(client, setupPayload());
      expect(missing.status).toBe(422);
      expect(missing.headers.get("cache-control")).toBe("no-store");
      expect(missing.setCookies).toEqual([]);
      const missingBody = missing.json<ApiErrorBody>();
      expect(missingBody.error.code).toBe("validation_failed");
      expect(missingBody.error.fields?.setupToken).toMatch(/required/i);
      expect(missing.bodyText).not.toContain(info.setupToken);
      expect(missing.bodyText).not.toContain("pbkdf2");
      expect(missing.bodyText).not.toContain("tokenHash");

      for (const blank of ["", "   "]) {
        const response = await postSetup(client, setupPayload(blank));
        expect(response.status).toBe(422);
        expect(response.json<ApiErrorBody>().error.fields?.setupToken).toMatch(/required/i);
      }

      const nonString = await postSetup(client, setupPayload("ignored", { setupToken: 42 }));
      expect(nonString.status).toBe(422);
      expect(nonString.json<ApiErrorBody>().error.fields?.setupToken).toMatch(/required/i);

      expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({ setupRequired: true, emailEnabled: false });
    });
  });

  it("rejects an invalid setup token with a clear error and accepts the rotated token after restart", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-setup-stale-"));
    try {
      let firstInfo: SetupInfo | undefined;
      const first = await startApp({ dataDir });
      try {
        firstInfo = await waitForSetupInfo(first);
      } finally {
        await first.stop();
      }
      if (firstInfo === undefined) {
        throw new Error("The first app did not log setup information.");
      }

      const second = await startApp({ dataDir });
      try {
        const secondInfo = await waitForSetupInfo(second);
        const client = second.client();
        expect(secondInfo.setupToken).not.toBe(firstInfo.setupToken);

        // The previous token is stale after restart.
        const stale = await postSetup(client, setupPayload(firstInfo.setupToken));
        expect(stale.status).toBe(403);
        expect(stale.json<ApiErrorBody>().error.code).toBe("invalid_setup_token");
        expect(stale.json<ApiErrorBody>().error.message).toMatch(/invalid|expired/i);
        expect(stale.setCookies).toEqual([]);

        // A well-formed but unrelated token is equally rejected and never logged.
        const guessed = wrongToken("C");
        const wrong = await postSetup(client, setupPayload(guessed));
        expect(wrong.status).toBe(403);
        expect(wrong.json<ApiErrorBody>().error.code).toBe("invalid_setup_token");
        expect(wrong.bodyText).not.toContain(guessed);
        expect(second.logs.combined.text).not.toContain(guessed);

        // The rotated token passes the token check: only a field error remains.
        const rotated = await postSetup(client, setupPayload(secondInfo.setupToken, { password: "short" }));
        expect(rotated.status).toBe(422);
        expect(rotated.json<ApiErrorBody>().error.code).toBe("validation_failed");
        expect(rotated.json<ApiErrorBody>().error.fields?.password).toMatch(/at least 12/i);

        expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({
          setupRequired: true,
          emailEnabled: false,
        });
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("validates every setup field with per-field errors and echoes no submitted secrets", async () => {
    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        const client = app.client();

        const cases: Array<{ field: string; overrides: Record<string, unknown>; forbidden?: string }> = [
          { field: "workspaceName", overrides: { workspaceName: "" } },
          { field: "workspaceName", overrides: { workspaceName: "x".repeat(81) } },
          { field: "email", overrides: { email: "not-an-email", forbidden: "not-an-email" } },
          { field: "handle", overrides: { handle: "Admin", forbidden: "Admin" } },
          { field: "handle", overrides: { handle: "a" } },
          { field: "handle", overrides: { handle: "bad handle" } },
          { field: "displayName", overrides: { displayName: "" } },
          { field: "displayName", overrides: { displayName: "x".repeat(81) } },
          { field: "password", overrides: { password: "short-pw", forbidden: "short-pw" } },
          { field: "password", overrides: { password: "x".repeat(257), forbidden: "x".repeat(257) } },
        ];

        for (const testCase of cases) {
          const response = await postSetup(
            client,
            setupPayload(info.setupToken, testCase.overrides),
          );
          expect(response.status, JSON.stringify(testCase.overrides)).toBe(422);
          const body = response.json<ApiErrorBody>();
          expect(body.error.code).toBe("validation_failed");
          expect(Object.keys(body.error.fields ?? {}), JSON.stringify(testCase.overrides)).toEqual([
            testCase.field,
          ]);
          expect(response.setCookies).toEqual([]);
          if (testCase.forbidden !== undefined) {
            expect(response.bodyText).not.toContain(testCase.forbidden);
          }
        }

        const allInvalid = await postSetup(
          client,
          setupPayload(info.setupToken, {
            workspaceName: "",
            email: "bad",
            handle: "Bad Handle",
            displayName: "",
            password: "short",
          }),
        );
        expect(allInvalid.status).toBe(422);
        expect(Object.keys(allInvalid.json<ApiErrorBody>().error.fields ?? {}).sort()).toEqual([
          "displayName",
          "email",
          "handle",
          "password",
          "workspaceName",
        ]);

        // Failed validation leaves setup open.
        expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({
          setupRequired: true,
          emailEnabled: false,
        });
      },
      { env: { SETUP_RATE_LIMIT_MAX: "100" } },
    );
  });

  it("rejects malformed, non-object, and oversized JSON bodies", async () => {
    await withApp(async (app) => {
      const info = await waitForSetupInfo(app);
      const client = app.client();

      const malformed = await client.post("/api/setup", {
        body: "not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
      expect(malformed.setCookies).toEqual([]);

      for (const body of [[], "a string", null, 42]) {
        const response = await client.post("/api/setup", { json: body });
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(response.json<ApiErrorBody>().error.code).toBe("invalid_json");
      }

      const oversized = await client.post("/api/setup", {
        body: JSON.stringify(setupPayload(info.setupToken, { password: "p".repeat(20_000) })),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");
      expect(oversized.setCookies).toEqual([]);

      // Origin checks run before body parsing.
      const crossOriginMalformed = await client.post("/api/setup", {
        body: "not json",
        headers: { "content-type": "application/json" },
        origin: "http://evil.example",
      });
      expect(crossOriginMalformed.status).toBe(403);
      expect(crossOriginMalformed.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");

      expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({
        setupRequired: true,
        emailEnabled: false,
      });
    });
  });

  it("rejects unsupported methods on /api/setup", async () => {
    await withApp(async (app) => {
      const client = app.client();
      for (const method of ["PUT", "PATCH", "DELETE"] as const) {
        const response = await client.request(method, "/api/setup", { json: { setupToken: "x" } });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("GET, POST");
        expect(response.json<ApiErrorBody>().error.code).toBe("method_not_allowed");
      }
    });
  });
});

describe("setup throttling", () => {
  it("throttles repeated attempts with configured limits and recovers after the window", async () => {
    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        const client = app.client();

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const invalid = await postSetup(client, setupPayload(wrongToken("D")));
          expect(invalid.status, `attempt ${attempt + 1}`).toBe(403);
          expect(invalid.json<ApiErrorBody>().error.code).toBe("invalid_setup_token");
        }

        const limited = await postSetup(client, setupPayload(info.setupToken));
        expect(limited.status).toBe(429);
        const limitedBody = limited.json<ApiErrorBody>();
        expect(limitedBody.error.code).toBe("rate_limited");
        expect(limitedBody.error.message).toMatch(/too many/i);
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(2);
        expect(limited.setCookies).toEqual([]);
        expect(limited.bodyText).not.toContain(info.setupToken);

        // The window passes; attempts are accepted again without a restart.
        const recovered = await pollUntil(
          async () => {
            const response = await postSetup(client, setupPayload(wrongToken("D")));
            return response.status === 429 ? false : response;
          },
          { timeoutMs: 5_000, intervalMs: 50, description: "the setup throttle window to reset" },
        );
        if (recovered === false) {
          throw new Error("The setup throttle did not reset in time.");
        }
        expect(recovered.status).toBe(403);
        expect(recovered.json<ApiErrorBody>().error.code).toBe("invalid_setup_token");
        expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({
          setupRequired: true,
          emailEnabled: false,
        });
      },
      { env: { SETUP_RATE_LIMIT_MAX: "2", SETUP_RATE_LIMIT_WINDOW_SECONDS: "1" } },
    );
  });

  it("applies the documented default limit of 10 attempts per 15 minutes", async () => {
    await withApp(async (app) => {
      const info = await waitForSetupInfo(app);
      const client = app.client();

      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const invalid = await postSetup(client, setupPayload(wrongToken("E")));
        expect(invalid.status, `attempt ${attempt}`).toBe(403);
      }

      const limited = await postSetup(client, setupPayload(info.setupToken));
      expect(limited.status).toBe(429);
      expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
      const retryAfter = Number(limited.headers.get("retry-after"));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(900);
      expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({
        setupRequired: true,
        emailEnabled: false,
      });
    });
  });

  it("partitions setup throttling by trusted client IP and ignores spoofed headers when untrusted", async () => {
    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        const attackerIpA = app.client({
          defaultHeaders: { "x-confab-client-ip": "198.51.100.10" },
        });
        const adminIpB = app.client({
          defaultHeaders: { "x-confab-client-ip": "198.51.100.20" },
        });

        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect((await postSetup(attackerIpA, setupPayload(wrongToken("F")))).status).toBe(403);
        }
        expect((await postSetup(attackerIpA, setupPayload(info.setupToken))).status).toBe(429);

        // Another client IP is unaffected and can complete first-run setup.
        const completed = await postSetup(adminIpB, setupPayload(info.setupToken));
        expect(completed.status).toBe(201);
      },
      {
        env: {
          TRUST_PROXY_CLIENT_IP: "true",
          SETUP_RATE_LIMIT_MAX: "2",
          SETUP_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      },
    );

    // Without TRUST_PROXY_CLIENT_IP=true, changing X-Confab-Client-Ip cannot evade throttling.
    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const spoofed = app.client({
            defaultHeaders: { "x-confab-client-ip": `198.51.100.${attempt}` },
          });
          const response = await postSetup(spoofed, setupPayload(wrongToken("G")));
          expect(response.status).toBe(403);
        }
        const spoofedFinal = app.client({
          defaultHeaders: { "x-confab-client-ip": "198.51.100.99" },
        });
        const limited = await postSetup(spoofedFinal, setupPayload(info.setupToken));
        expect(limited.status).toBe(429);
      },
      { env: { SETUP_RATE_LIMIT_MAX: "2", SETUP_RATE_LIMIT_WINDOW_SECONDS: "60" } },
    );
  });
});

describe("setup completion", () => {
  it("creates the Workspace, Admin, session, and #general atomically and closes setup", async () => {
    await withApp(async (app) => {
      const info = await waitForSetupInfo(app);
      const client = app.client();
      const password = uniquePassword("admin-pass");
      const response = await postSetup(
        client,
        setupPayload(info.setupToken, {
          workspaceName: "  Acme Team  ",
          email: "  Admin@Example.Test ",
          handle: "  admin-user  ",
          displayName: "  Ada Lovelace  ",
          password,
        }),
      );

      expect(response.status).toBe(201);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");

      // Session cookie: opaque 256-bit token, HttpOnly, SameSite=Lax, 30 days, not Secure on plain HTTP tests.
      expect(response.setCookies).toHaveLength(1);
      const cookie = parseSetCookie(response.setCookies[0] ?? "");
      expect(cookie).not.toBeNull();
      expect(cookie).toMatchObject({
        name: "confab_session",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 2_592_000,
      });
      const sessionToken = cookie?.value ?? "";
      expect(sessionToken).toMatch(/^sess_[A-Za-z0-9_-]{43}$/);
      expect(client.jar.get("confab_session")).toBe(sessionToken);

      const body = response.json<AuthSessionResponse>();
      expect(Object.keys(body).sort()).toEqual([
        "capabilities",
        "emailEnabled",
        "generalChannel",
        "membership",
        "user",
        "workspace",
      ]);
      expect(Object.keys(body.user).sort()).toEqual([
        "avatar",
        "createdAt",
        "displayName",
        "email",
        "handle",
        "id",
      ]);
      expect(body.user).toMatchObject({
        email: "admin@example.test",
        handle: "admin-user",
        displayName: "Ada Lovelace",
        avatar: { initials: "AL" },
      });
      expect(body.user.id).toMatch(/^usr_[A-Za-z0-9_-]{16}$/);
      expect(body.user.avatar.color).toMatch(/^#[0-9a-f]{6}$/);
      expect(body.membership).toMatchObject({ role: "admin", status: "active" });
      expect(body.workspace).toMatchObject({ name: "Acme Team" });
      expect(body.workspace.id).toMatch(/^wsp_[A-Za-z0-9_-]{16}$/);
      expect(body.generalChannel).toMatchObject({
        slug: "general",
        visibility: "public",
        isGeneral: true,
        joined: true,
      });
      expect(body.generalChannel.id).toMatch(/^cnv_[A-Za-z0-9_-]{16}$/);
      expect(body.capabilities).toEqual({
        manageWorkspace: true,
        manageInvites: true,
        manageMembers: true,
        moderatePublicChannels: true,
        createChannels: true,
        joinPublicChannels: true,
        startDirectMessages: true,
        manageOwnProfile: true,
      });
      for (const timestamp of [body.user.createdAt, body.membership.createdAt, body.workspace.createdAt]) {
        expect(Number.isFinite(Date.parse(timestamp)), timestamp).toBe(true);
        expect(new Date(timestamp).toISOString()).toBe(timestamp);
      }

      // No response ever exposes passwords, hashes, or raw tokens other than the cookie.
      for (const secret of [
        password,
        info.setupToken,
        sessionToken,
        "pbkdf2",
        "passwordHash",
        "tokenHash",
        "setupToken",
      ]) {
        expect(response.bodyText).not.toContain(secret);
      }

      // Setup is closed and cannot be replayed, with the old token or any other.
      expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({
        setupRequired: false,
        emailEnabled: false,
      });
      const replay = await postSetup(
        client,
        setupPayload(info.setupToken, { email: "second@example.test", handle: "second-admin" }),
      );
      expect(replay.status).toBe(409);
      expect(replay.json<ApiErrorBody>().error.code).toBe("setup_already_completed");
      expect(replay.setCookies).toEqual([]);

      const replayWithWrongToken = await postSetup(
        client,
        setupPayload(wrongToken("G"), { email: "third@example.test", handle: "third-admin" }),
      );
      expect(replayWithWrongToken.status).toBe(409);
      expect(replayWithWrongToken.json<ApiErrorBody>().error.code).toBe("setup_already_completed");
      expect(replayWithWrongToken.setCookies).toEqual([]);

      // The Admin is signed in: the session cookie authenticates /api/auth/me.
      const me = await client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>()).toEqual({ ...body, adminReset: null });
    });
  });

  it("lets exactly one of two concurrent setup requests succeed", async () => {
    await withApp(async (app) => {
      const info = await waitForSetupInfo(app);
      const clients = [app.client(), app.client()];

      const responses = await Promise.all(
        clients.map((client, index) =>
          postSetup(
            client,
            setupPayload(info.setupToken, {
              workspaceName: `Race Workspace ${index}`,
              email: `race-${index}@example.test`,
              handle: `race-admin-${index}`,
              displayName: `Race Admin ${index}`,
              password: uniquePassword("race-pass"),
            }),
          ),
        ),
      );

      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      const winnerIndex = responses.findIndex((response) => response.status === 201);
      const winner = responses[winnerIndex];
      const loser = responses[1 - winnerIndex];
      if (winner === undefined || loser === undefined) {
        throw new Error("Expected one winning and one losing setup response.");
      }

      expect(winner.setCookies).toHaveLength(1);
      expect(loser.setCookies).toEqual([]);
      expect(loser.json<ApiErrorBody>().error.code).toBe("setup_already_completed");

      const winnerBody = winner.json<AuthSessionResponse>();
      const winnerClient = clients[winnerIndex];
      const loserClient = clients[1 - winnerIndex];
      if (winnerClient === undefined || loserClient === undefined) {
        throw new Error("Expected two setup clients.");
      }

      const me = await winnerClient.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>()).toEqual({ ...winnerBody, adminReset: null });
      expect((await loserClient.get("/api/auth/me")).status).toBe(401);

      // Only the winning Workspace/Admin exists: one completion log, closed setup.
      const completionLogs = app.logs.stdout.lines.filter((line) =>
        line.includes("workspace setup completed"),
      );
      expect(completionLogs).toHaveLength(1);
      expect(completionLogs[0]).toContain(winnerBody.workspace.id);
      const completionLog = JSON.parse(completionLogs[0] ?? "{}") as Record<string, unknown>;
      expect(completionLog).toMatchObject({
        level: "info",
        event: "setup",
        msg: "workspace setup completed",
        workspaceId: winnerBody.workspace.id,
      });
      expect(Number.isFinite(Date.parse(String(completionLog.ts)))).toBe(true);
      expect((await app.client().get("/api/setup")).json<SetupStatusResponse>()).toEqual({
        setupRequired: false,
        emailEnabled: false,
      });
    });
  });

  it("creates #general with the Admin as a member and keeps setup closed across restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-setup-persist-"));
    try {
      const first = await startApp({ dataDir });
      let setup: Awaited<ReturnType<typeof completeFirstRunSetup>> | undefined;
      try {
        setup = await completeFirstRunSetup(first, {
          workspaceName: "Persisted Workspace",
          email: "persist@example.test",
          handle: "persist-admin",
          displayName: "Persist Admin",
          password: uniquePassword("persist-pass"),
        });
        expect(setup.response.status).toBe(201);
        expect(setup.response.json<AuthSessionResponse>().generalChannel).toMatchObject({
          slug: "general",
          visibility: "public",
          isGeneral: true,
          joined: true,
        });
      } finally {
        await first.stop();
      }
      if (setup === undefined) {
        throw new Error("Setup did not complete.");
      }
      const setupBody = setup.response.json<AuthSessionResponse>();

      const second = await startApp({ dataDir });
      try {
        // A configured deployment neither rotates nor logs a setup token.
        expect(second.logs.stdout.text).not.toContain("setupToken");
        expect(second.logs.stdout.text).not.toContain("first-run setup required");
        expect(second.logs.combined.text).not.toContain(setup.info.setupToken);

        const client = second.client({ jar: setup.client.jar });
        expect((await client.get("/api/setup")).json<SetupStatusResponse>()).toEqual({
          setupRequired: false,
          emailEnabled: false,
        });

        const replay = await postSetup(client, setupPayload(setup.info.setupToken));
        expect(replay.status).toBe(409);
        expect(replay.json<ApiErrorBody>().error.code).toBe("setup_already_completed");

        // The persisted session, Workspace, Admin, and #general survive the restart.
        const me = await client.get("/api/auth/me");
        expect(me.status).toBe(200);
        expect(me.json<AuthSessionResponse>()).toEqual({ ...setupBody, adminReset: null });
        expect(me.setCookies[0]).toContain("confab_session=");
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("accepts boundary-length and unicode setup values", async () => {
    await withApp(async (app) => {
      const info = await waitForSetupInfo(app);
      const workspaceName = `${"W".repeat(79)}🙂`;
      const displayName = `${"D".repeat(79)}🙂`;
      const handle = `h${"x".repeat(31)}`;
      const email = `${"e".repeat(64)}@example.test`;
      const password = "p".repeat(256);

      const response = await postSetup(
        app.client(),
        setupPayload(info.setupToken, { workspaceName, displayName, handle, email, password }),
      );

      expect(response.status).toBe(201);
      const body = response.json<AuthSessionResponse>();
      expect(body.workspace.name).toBe(workspaceName);
      expect(body.user.displayName).toBe(displayName);
      expect(body.user.handle).toBe(handle);
      expect(body.user.email).toBe(email);
    });
  });

  it("does not log passwords or session tokens and stores only hashes", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-setup-secrets-"));
    try {
      const password = uniquePassword("super-secret-pw");
      let setupToken = "";
      let sessionToken = "";
      const app = await startApp({ dataDir });
      try {
        setupToken = (await waitForSetupInfo(app)).setupToken;
        const client = app.client();
        const response = await postSetup(
          client,
          setupPayload(setupToken, {
            email: "leak@example.test",
            handle: "leak-admin",
            displayName: "Leak Admin",
            password,
          }),
        );
        expect(response.status).toBe(201);
        sessionToken = client.jar.get("confab_session") ?? "";
        expect(sessionToken).toMatch(/^sess_/);
        expect((await client.get("/api/auth/me")).status).toBe(200);
      } finally {
        await app.stop();
      }

      const logs = app.logs.combined.text;
      expect(logs).not.toContain(password);
      expect(logs).not.toContain(sessionToken);
      // The setup token is the one deliberate secret in startup logs.
      expect(logs).toContain(setupToken);

      expect(findDataDirBytes(dataDir, password)).toBe(false);
      expect(findDataDirBytes(dataDir, sessionToken)).toBe(false);
      expect(findDataDirBytes(dataDir, setupToken)).toBe(false);
      // The password is stored as a PBKDF2 hash with the recorded parameters.
      expect(findDataDirBytes(dataDir, "pbkdf2-sha256$600000$")).toBe(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("marks the session cookie Secure in production and honors SESSION_COOKIE_SECURE", async () => {
    const productionEnv = { ENVIRONMENT: "production", APP_URL: "https://chat.example.test" };

    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        expect(info.setupUrl).toBe("https://chat.example.test/setup");

        const client = app.client();
        const response = await postSetup(
          client,
          setupPayload(info.setupToken, {
            email: "prod@example.test",
            handle: "prod-admin",
            displayName: "Prod Admin",
            password: uniquePassword("prod"),
          }),
          { origin: "https://chat.example.test" },
        );
        expect(response.status).toBe(201);
        const cookieHeader = response.setCookies[0] ?? "";
        expect(cookieHeader).toContain("; Secure");
        expect(parseSetCookie(cookieHeader)).toMatchObject({
          name: "__Host-confab_session",
          httpOnly: true,
          sameSite: "lax",
          secure: true,
          maxAge: 2_592_000,
        });

        const me = await client.get("/api/auth/me");
        expect(me.status).toBe(200);
        expect(me.setCookies.some((header) => header.includes("; Secure"))).toBe(true);
      },
      { env: productionEnv },
    );

    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        const response = await postSetup(
          app.client(),
          setupPayload(info.setupToken, {
            email: "http-prod@example.test",
            handle: "http-prod-admin",
            displayName: "HTTP Prod Admin",
            password: uniquePassword("prod"),
          }),
          { origin: "https://chat.example.test" },
        );
        expect(response.status).toBe(201);
        const cookieHeader = response.setCookies[0] ?? "";
        expect(cookieHeader).not.toContain("Secure");
        expect(parseSetCookie(cookieHeader)).toMatchObject({
          name: "confab_session",
          secure: false,
          httpOnly: true,
          sameSite: "lax",
        });
      },
      { env: { ...productionEnv, SESSION_COOKIE_SECURE: "false" } },
    );
  });
});
