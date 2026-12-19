import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  joinViaInvite,
  parseSetCookie,
  startApp,
  uniquePassword,
  waitForSetupInfo,
  type RunningApp,
  type SetupInput,
  type StartAppOptions,
} from "../harness";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  LogoutResponse,
  SetupStatusResponse,
} from "../../src/shared/api";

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
      const setupBody = setup.response.json<AuthSessionResponse>();

      const me = await setup.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.headers.get("content-type")).toContain("application/json");
      expect(me.headers.get("cache-control")).toBe("no-store");
      expect(me.json<AuthSessionResponse>()).toEqual(setupBody);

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
      expect(setupStatus.json<SetupStatusResponse>()).toEqual({ setupRequired: false });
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
      expect(withCookie.json<AuthSessionResponse>().user.handle).toBe("auth-admin");
    });
  });

  it("rejects unsupported methods on protected endpoints and advertises GET/PATCH", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);

      for (const method of ["POST", "PUT", "DELETE"] as const) {
        const response = await setup.client.request(method, "/api/auth/me", { json: {} });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("GET, PATCH");
        expect(response.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }

      // PATCH is routed to the profile update handler (and still requires a session).
      const patchAnonymous = await app.client().patch("/api/auth/me", { json: { displayName: "X" } });
      expect(patchAnonymous.status).toBe(401);
      expect(patchAnonymous.json<ApiErrorBody>().error.code).toBe("unauthenticated");
    });
  });
});

describe("sign-in", () => {
  it("signs in an active Member with email and password and issues a fresh session cookie", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const setupBody = setup.response.json<AuthSessionResponse>();
      const setupToken = setup.client.jar.get("team_chat_session") ?? "";

      const signInClient = app.client();
      const response = await signInClient.post("/api/auth/login", {
        json: { email: setup.input.email, password: setup.input.password },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.json<AuthSessionResponse>()).toEqual(setupBody);

      // Login issues a fresh opaque server-side session in the protected cookie.
      expect(response.setCookies).toHaveLength(1);
      const cookie = parseSetCookie(response.setCookies[0] ?? "");
      expect(cookie).not.toBeNull();
      expect(cookie).toMatchObject({
        name: "team_chat_session",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 2_592_000,
      });
      const loginToken = cookie?.value ?? "";
      expect(loginToken).toMatch(/^sess_[A-Za-z0-9_-]{43}$/);
      expect(loginToken).not.toBe(setupToken);
      expect(signInClient.jar.get("team_chat_session")).toBe(loginToken);

      // The new session accesses the profile and survives as its own session.
      const me = await signInClient.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>()).toEqual(setupBody);
      expect((await setup.client.get("/api/auth/me")).status).toBe(200);

      // Raw tokens and passwords never appear in JSON or logs.
      expect(response.bodyText).not.toContain(loginToken);
      expect(response.bodyText).not.toContain(setup.input.password);
      expect(response.bodyText).not.toContain(setupToken);
      expect(app.logs.combined.text).not.toContain(setup.input.password);
      expect(app.logs.combined.text).not.toContain(loginToken);
      expect(app.logs.combined.text).not.toContain(setup.input.email);
    });
  });

  it("normalizes the email case and surrounding whitespace on sign-in", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);

      const response = await app.client().post("/api/auth/login", {
        json: {
          email: `  ${setup.input.email.toUpperCase()}  `,
          password: setup.input.password,
        },
      });
      expect(response.status).toBe(200);
      expect(response.json<AuthSessionResponse>().user.email).toBe(setup.input.email);
    });
  });

  it("rotates out the session presented on the sign-in request", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const firstToken = setup.client.jar.get("team_chat_session") ?? "";
      expect(firstToken).toMatch(/^sess_/);

      // Repeating sign-in from the same browser presents the old cookie and
      // receives a fresh session; the superseded session is revoked.
      const response = await setup.client.post("/api/auth/login", {
        json: { email: setup.input.email, password: setup.input.password },
      });
      expect(response.status).toBe(200);
      const secondToken = setup.client.jar.get("team_chat_session") ?? "";
      expect(secondToken).toMatch(/^sess_/);
      expect(secondToken).not.toBe(firstToken);

      const stale = app.client({ defaultHeaders: { cookie: `team_chat_session=${firstToken}` } });
      expect((await stale.get("/api/auth/me")).status).toBe(401);
      expect((await setup.client.get("/api/auth/me")).status).toBe(200);
    });
  });

  it("rejects wrong passwords and unknown emails with the same generic failure and no session", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);

      const wrongPassword = await app.client().post("/api/auth/login", {
        json: { email: setup.input.email, password: uniquePassword("wrong") },
      });
      const unknownEmail = await app.client().post("/api/auth/login", {
        json: { email: "nobody-here@example.test", password: setup.input.password },
      });

      for (const [label, response] of [
        ["wrong password", wrongPassword],
        ["unknown email", unknownEmail],
      ] as const) {
        expect(response.status, label).toBe(401);
        expect(response.headers.get("content-type"), label).toContain("application/json");
        expect(response.headers.get("cache-control"), label).toBe("no-store");
        expect(response.setCookies, label).toEqual([]);
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, label).toBe("invalid_credentials");
        expect(body.error.fields, label).toBeUndefined();
        expect(response.bodyText, label).not.toContain(setup.input.password);
        expect(response.bodyText, label).not.toContain("nobody-here@example.test");
      }
      // The two failure modes are indistinguishable to the client.
      expect(unknownEmail.status).toBe(wrongPassword.status);
      expect(unknownEmail.bodyText).toBe(wrongPassword.bodyText);
      expect(unknownEmail.headers.get("content-type")).toBe(wrongPassword.headers.get("content-type"));

      // No session was started by either failure.
      expect((await app.client().get("/api/auth/me")).status).toBe(401);
      // Logs never carry emails, passwords, or credential guesses.
      expect(app.logs.combined.text).not.toContain(setup.input.email);
      expect(app.logs.combined.text).not.toContain(setup.input.password);
      expect(app.logs.combined.text).not.toContain("nobody-here@example.test");
    });
  });

  it("returns the same generic failure before first-run setup is complete", async () => {
    await withApp(async (app) => {
      const fresh = app.client();
      const response = await fresh.post("/api/auth/login", {
        json: { email: "admin@example.test", password: uniquePassword("not-set-up") },
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.setCookies).toEqual([]);
      expect(response.json<ApiErrorBody>().error.code).toBe("invalid_credentials");

      // A signed-in response is impossible before setup, and setup stays open.
      expect((await fresh.get("/api/auth/me")).status).toBe(401);
      expect((await fresh.get("/api/setup")).json<SetupStatusResponse>()).toEqual({ setupRequired: true });
    });
  });

  it("spends comparable password-derivation time for unknown emails and wrong passwords", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);

      async function timedLogin(email: string, password: string): Promise<number> {
        const startedAt = performance.now();
        const response = await app.client().post("/api/auth/login", { json: { email, password } });
        const elapsedMs = performance.now() - startedAt;
        expect(response.status).toBe(401);
        return elapsedMs;
      }

      // Warm up the DO and PBKDF2 path before comparing.
      await timedLogin(setup.input.email, uniquePassword("warmup"));
      const wrongPasswordTimes: number[] = [];
      const unknownEmailTimes: number[] = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        wrongPasswordTimes.push(await timedLogin(setup.input.email, uniquePassword("wrong")));
        unknownEmailTimes.push(await timedLogin(`nobody-${attempt}@example.test`, setup.input.password));
      }
      const median = (values: number[]): number => {
        const sorted = [...values].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)] ?? 0;
      };
      // A real PBKDF2 verification (600k iterations) dominates each response;
      // an unknown email that skipped the KDF would answer in a few milliseconds.
      // The threshold is deliberately loose so slow CI hosts do not flake, while
      // an unthrottled enumeration shortcut still fails if the dummy KDF is missing.
      expect(Math.min(...wrongPasswordTimes)).toBeGreaterThanOrEqual(20);
      expect(Math.min(...unknownEmailTimes)).toBeGreaterThanOrEqual(20);
      const medianRatio =
        Math.max(median(wrongPasswordTimes), median(unknownEmailTimes)) /
        Math.min(median(wrongPasswordTimes), median(unknownEmailTimes));
      expect(medianRatio).toBeLessThan(3);
    }, { env: { SIGN_IN_RATE_LIMIT_MAX: "100" } });
  });

  it("validates sign-in input, malformed JSON, oversized bodies, and unsupported methods", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const client = app.client();

        const invalidCases: Array<{ body: Record<string, unknown>; fields: string[] }> = [
          { body: {}, fields: ["email", "password"] },
          { body: { email: "", password: "correct-horse-battery" }, fields: ["email"] },
          { body: { email: "not-an-email", password: "correct-horse-battery" }, fields: ["email"] },
          { body: { email: 42, password: "correct-horse-battery" }, fields: ["email"] },
          { body: { email: setup.input.email, password: "" }, fields: ["password"] },
          { body: { email: setup.input.email, password: null }, fields: ["password"] },
          { body: { email: setup.input.email, password: 42 }, fields: ["password"] },
        ];
        for (const testCase of invalidCases) {
          const response = await client.post("/api/auth/login", { json: testCase.body });
          expect(response.status, JSON.stringify(testCase.body)).toBe(422);
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(response.setCookies).toEqual([]);
          const body = response.json<ApiErrorBody>();
          expect(body.error.code, JSON.stringify(testCase.body)).toBe("validation_failed");
          expect(Object.keys(body.error.fields ?? {}).sort(), JSON.stringify(testCase.body)).toEqual(
            testCase.fields,
          );
          if (typeof testCase.body.password === "string" && testCase.body.password.length > 0) {
            expect(response.bodyText).not.toContain(testCase.body.password);
          }
        }

        const malformed = await client.post("/api/auth/login", {
          body: "not json",
          headers: { "content-type": "application/json" },
        });
        expect(malformed.status).toBe(400);
        expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
        expect(malformed.setCookies).toEqual([]);

        const oversized = await client.post("/api/auth/login", {
          body: JSON.stringify({
            email: setup.input.email,
            password: "p".repeat(20_000),
          }),
          headers: { "content-type": "application/json" },
        });
        expect(oversized.status).toBe(413);
        expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");
        expect(oversized.setCookies).toEqual([]);

        for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
          const response = await client.request(
            method,
            "/api/auth/login",
            method === "GET" ? {} : { json: {} },
          );
          expect(response.status, method).toBe(405);
          expect(response.headers.get("allow"), method).toBe("POST");
          expect(response.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
        }

        // Rejected inputs never start a session.
        expect((await app.client().get("/api/auth/me")).status).toBe(401);
      },
      { env: { SIGN_IN_RATE_LIMIT_MAX: "100" } },
    );
  });

  it("rejects missing and cross-origin sign-in requests without CORS or consuming throttling", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const client = app.client();
        const credentials = { email: setup.input.email, password: setup.input.password };

        for (const [label, origin] of [
          ["missing", null],
          ["cross-origin", "http://evil.example"],
          ["opaque", "null"],
          ["wrong-port", `${app.baseUrl}:1`],
        ] as const) {
          const response = await client.post("/api/auth/login", { json: credentials, origin });
          expect(response.status, label).toBe(403);
          expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
          expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
          expect(response.setCookies, label).toEqual([]);
        }
        expect(client.jar.has("team_chat_session")).toBe(false);
        expect(app.logs.combined.text).not.toContain("evil.example");

        // Rejected origins did not consume the configured two-attempt window.
        const wrongPassword = uniquePassword("wrong");
        expect(
          (await client.post("/api/auth/login", { json: { ...credentials, password: wrongPassword } }))
            .status,
        ).toBe(401);
        expect(
          (await client.post("/api/auth/login", { json: { ...credentials, password: wrongPassword } }))
            .status,
        ).toBe(401);
        const limited = await client.post("/api/auth/login", { json: credentials });
        expect(limited.status).toBe(429);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        expect(limited.setCookies).toEqual([]);
      },
      { env: { SIGN_IN_RATE_LIMIT_MAX: "2", SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: "60" } },
    );
  });

  it("throttles sign-in after the configured attempts, including valid credentials, and resets after success", async () => {
    const env = { SIGN_IN_RATE_LIMIT_MAX: "2", SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: "60" };
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const client = app.client();
        const credentials = { email: setup.input.email, password: setup.input.password };
        const wrongPassword = uniquePassword("wrong");

        expect(
          (await client.post("/api/auth/login", { json: { ...credentials, password: wrongPassword } }))
            .status,
        ).toBe(401);
        expect(
          (await client.post("/api/auth/login", { json: { ...credentials, password: wrongPassword } }))
            .status,
        ).toBe(401);

        const limited = await client.post("/api/auth/login", { json: credentials });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.setCookies).toEqual([]);
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(60);
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");

        // Throttling is generic and does not reveal whether an unknown email exists:
        // exhausting the unknown email's own bucket produces the same 429 shape.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect(
            (
              await client.post("/api/auth/login", {
                json: { email: "nobody-here@example.test", password: credentials.password },
              })
            ).status,
          ).toBe(401);
        }
        const unknownLimited = await client.post("/api/auth/login", {
          json: { email: "nobody-here@example.test", password: credentials.password },
        });
        expect(unknownLimited.status).toBe(429);
        expect(unknownLimited.setCookies).toEqual([]);
        expect((await app.client().get("/api/auth/me")).status).toBe(401);
      },
      { env },
    );

    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const client = app.client();
        const credentials = { email: setup.input.email, password: setup.input.password };
        const wrongPassword = uniquePassword("wrong");

        // One failed attempt plus a successful sign-in clears that User's email
        // window, so a second failure and sign-in pair still fits within the limit.
        expect(
          (await client.post("/api/auth/login", { json: { ...credentials, password: wrongPassword } }))
            .status,
        ).toBe(401);
        expect((await client.post("/api/auth/login", { json: credentials })).status).toBe(200);
        expect(
          (await client.post("/api/auth/login", { json: { ...credentials, password: wrongPassword } }))
            .status,
        ).toBe(401);
        const second = await client.post("/api/auth/login", { json: credentials });
        expect(second.status).toBe(200);
        expect(second.setCookies).toHaveLength(1);
      },
      { env },
    );
  });

  it("partitions sign-in limits by (client IP, email) pair, per-IP spray cap, and global per-email circuit breaker, and canonicalizes IPv6 /64 prefixes", async () => {
    // 1. Dual-IP isolation + targeted (IP, email) reset + IP spray ceiling.
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const alice = await joinViaInvite(app, setup.client, {
          email: "alice-ratelimit@example.test",
          handle: "alice-rl",
          displayName: "Alice RL",
        });
        const bob = await joinViaInvite(app, setup.client, {
          email: "bob-ratelimit@example.test",
          handle: "bob-rl",
          displayName: "Bob RL",
        });
        const wrongPassword = uniquePassword("wrong");

        const attackerIpA = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "203.0.113.10" },
        });
        const legitimateIpB = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "203.0.113.20" },
        });

        // Attacker on IP A spends 2 of 3 attempts guessing Admin's password.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect(
            (
              await attackerIpA.post("/api/auth/login", {
                json: { email: setup.input.email, password: wrongPassword },
              })
            ).status,
          ).toBe(401);
        }

        // Attacker signs in validly as Alice from IP A: resets ONLY (IP A, Alice),
        // NEVER (IP A, Admin) and NEVER IP A's spraying bucket.
        expect(
          (
            await attackerIpA.post("/api/auth/login", {
              json: { email: alice.email, password: alice.password },
            })
          ).status,
        ).toBe(200);

        // One more wrong guess against Admin exhausts (IP A, Admin)'s 3-attempt budget.
        expect(
          (
            await attackerIpA.post("/api/auth/login", {
              json: { email: setup.input.email, password: wrongPassword },
            })
          ).status,
        ).toBe(401);
        const adminBlockedFromA = await attackerIpA.post("/api/auth/login", {
          json: { email: setup.input.email, password: setup.input.password },
        });
        expect(adminBlockedFromA.status).toBe(429);
        expect(adminBlockedFromA.json<ApiErrorBody>().error.code).toBe("rate_limited");

        // Dual-IP isolation: IP A exhausting (IP A, Admin) does NOT lock Admin out
        // from their legitimate IP B.
        const adminAllowedFromB = await legitimateIpB.post("/api/auth/login", {
          json: { email: setup.input.email, password: setup.input.password },
        });
        expect(adminAllowedFromB.status).toBe(200);

        // Admin's valid sign-in on IP B reset ONLY (IP B, Admin); IP A remains blocked.
        const adminStillBlockedFromA = await attackerIpA.post("/api/auth/login", {
          json: { email: setup.input.email, password: setup.input.password },
        });
        expect(adminStillBlockedFromA.status).toBe(429);

        // Meanwhile, Alice is also unaffected on IP B.
        expect(
          (
            await legitimateIpB.post("/api/auth/login", {
              json: { email: alice.email, password: alice.password },
            })
          ).status,
        ).toBe(200);

        // IP A has already consumed 4 allowed attempts (2 bad Admin + 1 good Alice + 1 bad Admin;
        // the denied Admin attempts did not consume IP A's budget). One more allowed attempt
        // hits IP A's 5-attempt spraying cap, and the next attempt from IP A for Bob gets 429.
        expect(
          (
            await attackerIpA.post("/api/auth/login", {
              json: { email: "spray-1@example.test", password: wrongPassword },
            })
          ).status,
        ).toBe(401);
        const ipASprayBlocked = await attackerIpA.post("/api/auth/login", {
          json: { email: bob.email, password: bob.password },
        });
        expect(ipASprayBlocked.status).toBe(429);
        expect(ipASprayBlocked.json<ApiErrorBody>().error.code).toBe("rate_limited");

        // IP A being IP-throttled did NOT burn Bob's bucket on IP B: Bob signs in from IP B.
        expect(
          (
            await legitimateIpB.post("/api/auth/login", {
              json: { email: bob.email, password: bob.password },
            })
          ).status,
        ).toBe(200);
      },
      {
        env: {
          TRUST_PROXY_CLIENT_IP: "true",
          SIGN_IN_RATE_LIMIT_MAX: "3",
          SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: "60",
          SIGN_IN_IP_RATE_LIMIT_MAX: "5",
          SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS: "60",
          SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_MAX: "20",
          SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      },
    );

    // 2. Global per-email circuit breaker stops distributed attempts across distinct IPs.
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const alice = await joinViaInvite(app, setup.client, {
          email: "alice-global-cap@example.test",
          handle: "alice-global",
          displayName: "Alice Global",
        });
        const wrongPassword = uniquePassword("wrong");

        // Four distinct IPs each make 1 failed attempt (well under per-IP and per-(IP,email) caps).
        for (let octet = 1; octet <= 4; octet += 1) {
          const bot = app.client({
            defaultHeaders: { "x-team-chat-client-ip": `198.51.100.${octet}` },
          });
          const res = await bot.post("/api/auth/login", {
            json: { email: setup.input.email, password: wrongPassword },
          });
          expect(res.status, `bot ${octet}`).toBe(401);
        }

        // 5th attempt from a fresh IP hits the global per-email circuit breaker.
        const freshIp = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.50" },
        });
        const globalBlocked = await freshIp.post("/api/auth/login", {
          json: { email: setup.input.email, password: setup.input.password },
        });
        expect(globalBlocked.status).toBe(429);
        expect(globalBlocked.json<ApiErrorBody>().error.code).toBe("rate_limited");

        // Other Users remain unaffected from the same fresh IP.
        expect(
          (
            await freshIp.post("/api/auth/login", {
              json: { email: alice.email, password: alice.password },
            })
          ).status,
        ).toBe(200);
      },
      {
        env: {
          TRUST_PROXY_CLIENT_IP: "true",
          SIGN_IN_RATE_LIMIT_MAX: "10",
          SIGN_IN_IP_RATE_LIMIT_MAX: "10",
          SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_MAX: "4",
          SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      },
    );

    // 3. Native IPv6 addresses sharing a /64 prefix share one throttle bucket, and
    // IPv4-mapped IPv6 addresses share the bucket with their IPv4 form.
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const wrongPassword = uniquePassword("wrong");

        const v6Host1 = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "2001:db8:abcd:1::1" },
        });
        const v6Host2 = app.client({
          defaultHeaders: {
            "x-team-chat-client-ip": "[2001:0DB8:abcd:0001:ffff:ffff:ffff:ffff%eth0]",
          },
        });
        const v6Host3 = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "2001:db8:abcd:1:1234::5" },
        });
        const otherV6Prefix = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "2001:db8:abcd:2::1" },
        });

        expect(
          (
            await v6Host1.post("/api/auth/login", {
              json: { email: "v6-a@example.test", password: wrongPassword },
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await v6Host2.post("/api/auth/login", {
              json: { email: "v6-b@example.test", password: wrongPassword },
            })
          ).status,
        ).toBe(401);
        const v6Throttled = await v6Host3.post("/api/auth/login", {
          json: { email: "v6-c@example.test", password: wrongPassword },
        });
        expect(v6Throttled.status).toBe(429);
        expect(v6Throttled.json<ApiErrorBody>().error.code).toBe("rate_limited");

        // A different /64 prefix retains an independent bucket.
        expect(
          (
            await otherV6Prefix.post("/api/auth/login", {
              json: { email: setup.input.email, password: setup.input.password },
            })
          ).status,
        ).toBe(200);

        // IPv4-mapped IPv6 shares the same bucket as plain IPv4.
        const v4Client = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "203.0.113.50" },
        });
        const v4MappedClient = app.client({
          defaultHeaders: { "x-team-chat-client-ip": "::ffff:203.0.113.50" },
        });
        expect(
          (
            await v4Client.post("/api/auth/login", {
              json: { email: "v4-a@example.test", password: wrongPassword },
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await v4MappedClient.post("/api/auth/login", {
              json: { email: "v4-b@example.test", password: wrongPassword },
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await v4Client.post("/api/auth/login", {
              json: { email: "v4-c@example.test", password: wrongPassword },
            })
          ).status,
        ).toBe(429);
      },
      {
        env: {
          TRUST_PROXY_CLIENT_IP: "true",
          SIGN_IN_RATE_LIMIT_MAX: "10",
          SIGN_IN_IP_RATE_LIMIT_MAX: "2",
          SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS: "60",
          SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_MAX: "50",
        },
      },
    );

    // 4. When TRUST_PROXY_CLIENT_IP is disabled, spoofed client-IP headers are ignored.
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const wrongPassword = uniquePassword("wrong");

        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const response = await app.client().post("/api/auth/login", {
            json: { email: `spoof-${attempt}@example.test`, password: wrongPassword },
            headers: { "x-team-chat-client-ip": `203.0.113.${attempt}` },
          });
          expect(response.status).toBe(401);
        }
        const blocked = await app.client().post("/api/auth/login", {
          json: { email: "spoof-3@example.test", password: wrongPassword },
          headers: { "x-team-chat-client-ip": "203.0.113.99" },
        });
        expect(blocked.status).toBe(429);
        expect(blocked.json<ApiErrorBody>().error.code).toBe("rate_limited");
      },
      {
        env: {
          SIGN_IN_RATE_LIMIT_MAX: "10",
          SIGN_IN_IP_RATE_LIMIT_MAX: "2",
          SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      },
    );
  });

  it("marks the sign-in cookie Secure in production configuration", async () => {
    const env = { ENVIRONMENT: "production", APP_URL: "https://chat.example.test" };
    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        const email = "prod-signin@example.test";
        const handle = "prod-signin";
        const password = uniquePassword("prod-signin");
        const setup = await app.client().post("/api/setup", {
          json: {
            setupToken: info.setupToken,
            workspaceName: "Prod Sign-in Workspace",
            email,
            handle,
            displayName: "Prod Signin",
            password,
          },
          origin: "https://chat.example.test",
        });
        expect(setup.status).toBe(201);

        const signIn = await app.client().post("/api/auth/login", {
          json: { email, password },
          origin: "https://chat.example.test",
        });
        expect(signIn.status).toBe(200);
        const cookieHeader = signIn.setCookies[0] ?? "";
        expect(cookieHeader).toContain("; Secure");
        expect(parseSetCookie(cookieHeader)).toMatchObject({
          name: "__Host-team_chat_session",
          httpOnly: true,
          sameSite: "lax",
          secure: true,
          maxAge: 2_592_000,
        });
      },
      { env },
    );
  });
});

describe("sign-out", () => {
  it("revokes the current session, clears the cookie, and rejects protected requests afterward", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const setupToken = setup.client.jar.get("team_chat_session") ?? "";

      // A second independent sign-in represents the same User on another device.
      const otherDevice = app.client();
      const otherSignIn = await otherDevice.post("/api/auth/login", {
        json: { email: setup.input.email, password: setup.input.password },
      });
      expect(otherSignIn.status).toBe(200);
      const otherToken = otherDevice.jar.get("team_chat_session") ?? "";
      expect(otherToken).not.toBe(setupToken);

      const response = await setup.client.post("/api/auth/logout");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.json<LogoutResponse>()).toEqual({ loggedOut: true });

      // The server clears the cookie with the same protective attributes.
      expect(response.setCookies).toHaveLength(1);
      const cleared = parseSetCookie(response.setCookies[0] ?? "");
      expect(cleared).not.toBeNull();
      expect(cleared).toMatchObject({
        name: "team_chat_session",
        value: "",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 0,
      });
      expect(setup.client.jar.has("team_chat_session")).toBe(false);

      // The revoked session token no longer authenticates anything, even if a
      // client keeps sending the old cookie value.
      const replay = app.client({ defaultHeaders: { cookie: `team_chat_session=${setupToken}` } });
      const meAfterLogout = await replay.get("/api/auth/me");
      expect(meAfterLogout.status).toBe(401);
      expect(meAfterLogout.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(meAfterLogout.setCookies).toEqual([]);

      // Other sessions for the same User are not revoked by signing out one device.
      expect((await otherDevice.get("/api/auth/me")).status).toBe(200);

      // Signing out again with the revoked cookie is unauthenticated.
      const secondLogout = await replay.post("/api/auth/logout");
      expect(secondLogout.status).toBe(401);
      expect(secondLogout.json<ApiErrorBody>().error.code).toBe("unauthenticated");

      // The raw token and password never appear in logs or responses.
      const serialized = `${response.bodyText}\n${meAfterLogout.bodyText}\n${app.logs.combined.text}`;
      expect(serialized).not.toContain(setupToken);
      expect(serialized).not.toContain(setup.input.password);
    });
  });

  it("requires an active session and same-origin Origin for sign-out", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const validToken = setup.client.jar.get("team_chat_session") ?? "";

      const anonymous = await app.client().post("/api/auth/logout");
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("access-control-allow-origin")).toBeNull();
      expect(anonymous.setCookies).toEqual([]);
      expect(anonymous.json<ApiErrorBody>().error.code).toBe("unauthenticated");

      for (const [label, origin] of [
        ["missing", null],
        ["cross-origin", "http://evil.example"],
        ["opaque", "null"],
        ["wrong-port", `${app.baseUrl}:1`],
      ] as const) {
        const response = await setup.client.post("/api/auth/logout", { origin });
        expect(response.status, label).toBe(403);
        expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
        expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
        expect(response.setCookies, label).toEqual([]);
      }
      expect(app.logs.combined.text).not.toContain("evil.example");

      // Rejected origins and anonymous attempts did not revoke the session.
      expect(setup.client.jar.get("team_chat_session")).toBe(validToken);
      expect((await setup.client.get("/api/auth/me")).status).toBe(200);

      const invalidCookie = app.client({
        defaultHeaders: { cookie: "team_chat_session=sess_" + "A".repeat(43) },
      });
      const invalidLogout = await invalidCookie.post("/api/auth/logout");
      expect(invalidLogout.status).toBe(401);
      expect(invalidLogout.setCookies).toEqual([]);
      expect((await setup.client.get("/api/auth/me")).status).toBe(200);

      for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
        const response = await setup.client.request(
          method,
          "/api/auth/logout",
          method === "GET" ? {} : { json: {} },
        );
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe("POST");
        expect(response.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }
      expect((await setup.client.get("/api/auth/me")).status).toBe(200);
    });
  });

  it("marks the cleared sign-out cookie Secure in production configuration", async () => {
    const env = { ENVIRONMENT: "production", APP_URL: "https://chat.example.test" };
    await withApp(
      async (app) => {
        const info = await waitForSetupInfo(app);
        const email = "prod-logout@example.test";
        const password = uniquePassword("prod-logout");
        const setup = await app.client().post("/api/setup", {
          json: {
            setupToken: info.setupToken,
            workspaceName: "Prod Logout Workspace",
            email,
            handle: "prod-logout",
            displayName: "Prod Logout",
            password,
          },
          origin: "https://chat.example.test",
        });
        expect(setup.status).toBe(201);

        const client = app.client();
        const signIn = await client.post("/api/auth/login", {
          json: { email, password },
          origin: "https://chat.example.test",
        });
        expect(signIn.status).toBe(200);
        const token = client.jar.get("__Host-team_chat_session") ?? "";

        const logout = await client.post("/api/auth/logout", {
          origin: "https://chat.example.test",
        });
        expect(logout.status).toBe(200);
        const clearedHeader = logout.setCookies[0] ?? "";
        expect(clearedHeader).toContain("; Secure");
        expect(parseSetCookie(clearedHeader)).toMatchObject({
          name: "__Host-team_chat_session",
          value: "",
          maxAge: 0,
          httpOnly: true,
          sameSite: "lax",
          secure: true,
        });
        const replay = app.client({ defaultHeaders: { cookie: `__Host-team_chat_session=${token}` } });
        expect((await replay.get("/api/auth/me")).status).toBe(401);
      },
      { env },
    );
  });
});

async function findWorkspaceSqlitePath(dataDir: string): Promise<string> {
  const doDir = path.join(dataDir, "team-chat-Workspace");
  const entries = await readdir(doDir);
  for (const entry of entries) {
    if (!entry.endsWith(".sqlite")) {
      continue;
    }
    const candidate = path.join(doDir, entry);
    const db = new DatabaseSync(candidate, { readOnly: true });
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get() as { name?: string } | undefined;
      if (table?.name === "sessions") {
        return candidate;
      }
    } finally {
      db.close();
    }
  }
  throw new Error(`Could not locate Workspace SQLite database under ${doDir}.`);
}

describe("maintenance alarm pruning", () => {
  it("prunes expired/revoked sessions and expired rate-limit buckets without disturbing active state", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-alarm-prune-"));
    const env = {
      TRUST_PROXY_CLIENT_IP: "true",
      ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1",
      SIGN_IN_RATE_LIMIT_MAX: "2",
      SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: "1",
      SIGN_IN_IP_RATE_LIMIT_MAX: "10",
      SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS: "1",
      SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_MAX: "10",
      SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_WINDOW_SECONDS: "1",
      INVITE_INSPECT_RATE_LIMIT_MAX: "2",
      INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS: "60",
    };

    try {
      let activeToken = "";
      let revokedToken = "";
      let activeUserId = "";

      const first = await startApp({ dataDir, env });
      try {
        const setup = await completeFirstRunSetup(first, setupInput());
        expect(setup.response.status).toBe(201);
        activeToken = setup.client.jar.get("team_chat_session") ?? "";
        activeUserId = setup.response.json<AuthSessionResponse>().user.id;

        // Create and revoke a second session via sign-in + logout.
        const secondDevice = first.client();
        expect(
          (
            await secondDevice.post("/api/auth/login", {
              json: { email: setup.input.email, password: setup.input.password },
            })
          ).status,
        ).toBe(200);
        revokedToken = secondDevice.jar.get("team_chat_session") ?? "";
        expect((await secondDevice.post("/api/auth/logout")).status).toBe(200);

        // Create short-lived (1s) sign-in buckets that will expire before the sweep.
        const shortWindowClient = first.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.70" },
        });
        expect(
          (
            await shortWindowClient.post("/api/auth/login", {
              json: { email: "prune-me@example.test", password: uniquePassword("wrong") },
            })
          ).status,
        ).toBe(401);

        // Create a long-lived (60s) invite-inspect bucket that must survive the sweep.
        const longWindowClient = first.client({
          defaultHeaders: { "x-team-chat-client-ip": "198.51.100.71" },
        });
        expect(
          (
            await longWindowClient.post("/api/invites/inspect", {
              json: { token: `inv_${"P".repeat(43)}` },
            })
          ).status,
        ).toBe(404);

        // Wait past the 1s rate-limit window and 1s maintenance sweep cadence.
        await new Promise((resolve) => setTimeout(resolve, 2_500));

        // Active session still authenticates; revoked session still fails.
        expect((await setup.client.get("/api/auth/me")).status).toBe(200);
        const revokedReplay = first.client({
          defaultHeaders: { cookie: `team_chat_session=${revokedToken}` },
        });
        expect((await revokedReplay.get("/api/auth/me")).status).toBe(401);

        // The 60s invite-inspect window was NOT pruned: 1 more attempt hits the 2-attempt cap,
        // so the 3rd total attempt returns 429 rate_limited.
        expect(
          (
            await longWindowClient.post("/api/invites/inspect", {
              json: { token: `inv_${"P".repeat(43)}` },
            })
          ).status,
        ).toBe(404);
        expect(
          (
            await longWindowClient.post("/api/invites/inspect", {
              json: { token: `inv_${"P".repeat(43)}` },
            })
          ).status,
        ).toBe(429);
      } finally {
        await first.stop();
      }

      const sqlitePath = await findWorkspaceSqlitePath(dataDir);
      {
        const db = new DatabaseSync(sqlitePath);
        try {
          const sessions = db
            .prepare("SELECT id, revoked_at FROM sessions")
            .all() as Array<{ id: string; revoked_at: string | null }>;
          expect(sessions).toHaveLength(1);
          expect(sessions[0]?.revoked_at).toBeNull();

          const bucketRows = db
            .prepare("SELECT bucket, expires_at FROM rate_limit_buckets ORDER BY bucket ASC")
            .all() as Array<{ bucket: string; expires_at: string | null }>;
          const buckets = bucketRows.map((row) => row.bucket);
          expect(buckets).not.toContain("sign_in_ip_email:198.51.100.70|prune-me@example.test");
          expect(buckets).not.toContain("sign_in_email_global:prune-me@example.test");
          expect(buckets).not.toContain("sign_in_ip:198.51.100.70");
          expect(buckets).toContain("invite_inspect:198.51.100.71");
          expect(
            bucketRows.find((row) => row.bucket === "invite_inspect:198.51.100.71")?.expires_at,
          ).not.toBeNull();

          // Insert an already-expired unrevoked session to prove expiry pruning on the next sweep.
          db.prepare(
            `INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL)`,
          ).run(
            "ses_expired_prune_test",
            activeUserId,
            "0".repeat(64),
            "2020-01-01T00:00:00.000Z",
            "2020-01-01T00:00:00.000Z",
            "2020-01-02T00:00:00.000Z",
          );
        } finally {
          db.close();
        }
      }

      const second = await startApp({ dataDir, env });
      try {
        await new Promise((resolve) => setTimeout(resolve, 1_800));
        const activeClient = second.client({
          defaultHeaders: { cookie: `team_chat_session=${activeToken}` },
        });
        expect((await activeClient.get("/api/auth/me")).status).toBe(200);
      } finally {
        await second.stop();
      }

      {
        const db = new DatabaseSync(sqlitePath, { readOnly: true });
        try {
          const sessions = db
            .prepare("SELECT id FROM sessions")
            .all() as Array<{ id: string }>;
          expect(sessions).toHaveLength(1);
          expect(sessions[0]?.id).not.toBe("ses_expired_prune_test");
        } finally {
          db.close();
        }
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("skips session SQLite writes inside the 1-hour roll interval and refreshes Set-Cookie centrally when a session rolls", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-session-roll-"));
    try {
      let token = "";
      let initialRow:
        | { id: string; created_at: string; last_used_at: string; expires_at: string }
        | undefined;

      // 1. Setup + immediate GET /api/workspace inside the 1-hour interval:
      //    emits NO Set-Cookie and leaves last_used_at/expires_at untouched.
      const first = await startApp({ dataDir });
      try {
        const setup = await completeFirstRunSetup(first, setupInput());
        expect(setup.response.status).toBe(201);
        token = setup.client.jar.get("team_chat_session") ?? "";
        expect(token).toMatch(/^sess_/);

        // Wait briefly so any unintended timestamp write would be distinguishable.
        await new Promise((resolve) => setTimeout(resolve, 25));
        const workspaceRes = await setup.client.get("/api/workspace");
        expect(workspaceRes.status).toBe(200);
        expect(workspaceRes.setCookies).toEqual([]);
      } finally {
        await first.stop();
      }

      const sqlitePath = await findWorkspaceSqlitePath(dataDir);
      {
        const db = new DatabaseSync(sqlitePath);
        try {
          initialRow = db
            .prepare("SELECT id, created_at, last_used_at, expires_at FROM sessions")
            .get() as { id: string; created_at: string; last_used_at: string; expires_at: string };
          expect(initialRow.last_used_at).toBe(initialRow.created_at);

          // Backdate last_used_at by 2 hours so the next authenticated read must roll.
          const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
          db.prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(
            twoHoursAgo,
            initialRow.id,
          );
        } finally {
          db.close();
        }
      }

      // 2. Restart workerd: GET /api/workspace rolls the session AND the central
      //    router automatically attaches a refreshed Set-Cookie; the next read
      //    inside the new 1-hour interval emits NO Set-Cookie.
      const second = await startApp({ dataDir });
      try {
        const client = second.client({
          defaultHeaders: { cookie: `team_chat_session=${token}` },
        });
        const rolledWorkspace = await client.get("/api/workspace");
        expect(rolledWorkspace.status).toBe(200);
        expect(rolledWorkspace.setCookies).toHaveLength(1);
        expect(parseSetCookie(rolledWorkspace.setCookies[0] ?? "")).toMatchObject({
          name: "team_chat_session",
          value: token,
          path: "/",
          httpOnly: true,
          sameSite: "lax",
          secure: false,
          maxAge: 2_592_000,
        });

        const unrolledFollowUp = await client.get("/api/workspace");
        expect(unrolledFollowUp.status).toBe(200);
        expect(unrolledFollowUp.setCookies).toEqual([]);
      } finally {
        await second.stop();
      }

      // Verify SQLite timestamps actually rolled forward, then backdate again
      // to verify GET /api/auth/me doesn't duplicate Set-Cookie and logout keeps its clear cookie.
      {
        const db = new DatabaseSync(sqlitePath);
        try {
          const rolledRow = db
            .prepare("SELECT last_used_at, expires_at FROM sessions WHERE id = ?")
            .get(initialRow.id) as { last_used_at: string; expires_at: string };
          expect(Date.parse(rolledRow.last_used_at)).toBeGreaterThan(
            Date.parse(initialRow.last_used_at),
          );
          expect(Date.parse(rolledRow.expires_at)).toBeGreaterThan(
            Date.parse(initialRow.expires_at),
          );

          const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
          db.prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(
            twoHoursAgo,
            initialRow.id,
          );
        } finally {
          db.close();
        }
      }

      const third = await startApp({ dataDir });
      try {
        const client = third.client({
          defaultHeaders: { cookie: `team_chat_session=${token}` },
        });
        // GET /api/auth/me already sets Set-Cookie; central router must NOT duplicate it when rolled.
        const me = await client.get("/api/auth/me");
        expect(me.status).toBe(200);
        expect(me.setCookies).toHaveLength(1);
      } finally {
        await third.stop();
      }

      {
        const db = new DatabaseSync(sqlitePath);
        try {
          const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
          db.prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(
            twoHoursAgo,
            initialRow.id,
          );
        } finally {
          db.close();
        }
      }

      const fourth = await startApp({ dataDir });
      try {
        const client = fourth.client({
          defaultHeaders: { cookie: `team_chat_session=${token}` },
        });
        // POST /api/auth/logout clears the cookie; central router must NOT append a refreshed cookie.
        const logout = await client.post("/api/auth/logout");
        expect(logout.status).toBe(200);
        expect(logout.setCookies).toHaveLength(1);
        expect(parseSetCookie(logout.setCookies[0] ?? "")).toMatchObject({
          name: "team_chat_session",
          value: "",
          maxAge: 0,
        });
        expect((await client.get("/api/workspace")).status).toBe(401);
      } finally {
        await fourth.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
