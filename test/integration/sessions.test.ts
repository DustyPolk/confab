import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ApiErrorBody, AuthSessionResponse, SignedInDevicesResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectWebSocket,
  joinViaInvite,
  parseSetCookie,
  pollUntil,
  sendDirectMessage,
  startApp,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { startFakePushService, type FakePushDevice, type FakePushService } from "../harness/push-service";
import { findDataDirBytes } from "./data-dir";
import { workspaceSqlitePath } from "./workspace-db";

/** Rule S7: a session ends when it is revoked and 90 days after sign-in, and its Member can see and end it. */

const DAY_MS = 24 * 60 * 60 * 1000;
const FIREFOX_ON_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
const SAFARI_ON_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
/** The push grace period plus time for a wrongly sent push to arrive. */
const QUIET_MS = 4_500;

const devices = async (client: HttpClient) => {
  const response = await client.get("/api/auth/sessions");
  expect(response.status).toBe(200);
  return response.json<SignedInDevicesResponse>().sessions;
};

async function subscribe(client: HttpClient, device: FakePushDevice): Promise<void> {
  expect((await client.get("/api/push")).status).toBe(200);
  const response = await client.put("/api/push/subscription", { json: device.subscription });
  expect(response.status).toBe(200);
}

describe("a Member's signed-in devices", () => {
  let push: FakePushService;
  let app: RunningApp;
  let admin: HttpClient;

  beforeAll(async () => {
    push = await startFakePushService();
    app = await startApp({
      ...push.app,
      env: { ...push.app.env, TRUST_PROXY_CLIENT_IP: "true", SESSION_END_RATE_LIMIT_MAX: "4" },
    });
    admin = (await completeFirstRunSetup(app, { password: uniquePassword("sessions-admin") })).client;
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
    await push?.stop();
  });

  async function member(name: string) {
    const password = uniquePassword(name);
    const email = `${name}@example.test`;
    const joined = await joinViaInvite(app, admin, { email, handle: name, displayName: name, password });
    const signIn = async (userAgent: string, ip = "203.0.113.77"): Promise<HttpClient> => {
      const client = app.client({
        defaultHeaders: { "user-agent": userAgent, "x-confab-client-ip": ip },
      });
      expect((await client.post("/api/auth/login", { json: { email, password } })).status).toBe(200);
      return client;
    };
    return { client: joined.client, userId: joined.response.json<AuthSessionResponse>().user.id, signIn };
  }

  it("lists each session's browser, system, and times, and which one is asking", async () => {
    const before = Date.now();
    const bob = await member("bob");
    const computer = await bob.signIn(FIREFOX_ON_WINDOWS);
    const phone = await bob.signIn(SAFARI_ON_IPHONE);

    const seen = await devices(phone);
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({ browser: "Safari", system: "iPhone", current: true });
    expect(seen[1]).toMatchObject({ browser: "Firefox", system: "Windows", current: false });
    expect(seen[2]).toMatchObject({ current: false });
    for (const device of seen) {
      expect(Object.keys(device).sort()).toEqual(
        ["browser", "createdAt", "current", "id", "lastUsedAt", "system"],
      );
      expect(Date.parse(device.createdAt)).toBeGreaterThanOrEqual(before - 1_000);
      expect(Date.parse(device.lastUsedAt)).toBeGreaterThanOrEqual(Date.parse(device.createdAt));
    }
    expect((await devices(computer)).find((device) => device.current)?.browser).toBe("Firefox");

    expect((await app.client().get("/api/auth/sessions")).status).toBe(401);
  });

  it("stores the names of the browser and system, and nothing else about the device", async () => {
    const jane = await member("jane");
    await jane.signIn(`${FIREFOX_ON_WINDOWS} Marker/8d1f`);
    expect(findDataDirBytes(app.dataDir, "Marker/8d1f")).toBe(false);
    const db = new DatabaseSync(await workspaceSqlitePath(app.dataDir), { readOnly: true });
    try {
      const rows = db.prepare("SELECT * FROM sessions WHERE user_id = ?").all(jane.userId);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual([
          "browser",
          "created_at",
          "expires_at",
          "id",
          // What the Member chose at sign-in, not something about the device.
          "keeps_device_copy",
          "last_used_at",
          "revoked_at",
          "system",
          "token_hash",
          "two_factor_notice_seen",
          "user_id",
        ]);
        expect(JSON.stringify(row)).not.toContain("203.0.113.77");
      }
    } finally {
      db.close();
    }
  });

  it("ends one session at once, with its connections and push notifications", async () => {
    const carol = await member("carol");
    const lost = await carol.signIn(SAFARI_ON_IPHONE);
    const [keptDevice, lostDevice] = [push.createDevice(), push.createDevice()];
    await subscribe(carol.client, keptDevice);
    await subscribe(lost, lostDevice);
    const keptSocket = await connectWebSocket(app.baseUrl, "/ws", { jar: carol.client.jar });
    const lostSocket = await connectWebSocket(app.baseUrl, "/ws", { jar: lost.jar });

    const target = (await devices(carol.client)).find((device) => device.system === "iPhone")!;
    const ended = await carol.client.delete(`/api/auth/sessions/${target.id}`);
    expect(ended.status).toBe(200);
    expect(ended.setCookies).toEqual([]);

    expect((await lostSocket.closed).code).toBe(4001);
    expect((await lost.get("/api/auth/me")).status).toBe(401);
    expect(await devices(carol.client)).toHaveLength(1);
    await sendDirectMessage(admin, carol.userId, { body: "not for the lost phone" });
    await pollUntil(() => keptDevice.received.length >= 1, { timeoutMs: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(lostDevice.received).toHaveLength(0);
    expect(keptSocket.closeCode).toBeUndefined();
    await keptSocket.close();

    // It is gone now, like a session that never existed.
    expect((await carol.client.delete(`/api/auth/sessions/${target.id}`)).status).toBe(404);
  }, 30_000);

  it("clears the cookie when a Member ends the session they are using", async () => {
    const dan = await member("dan");
    const [own] = await devices(dan.client);
    const ended = await dan.client.delete(`/api/auth/sessions/${own!.id}`);
    expect(ended.status).toBe(200);
    expect(parseSetCookie(ended.setCookies[0] ?? "")).toMatchObject({ value: "", maxAge: 0 });
    expect((await dan.client.get("/api/auth/me")).status).toBe(401);
  });

  it("never shows or ends another Member's session, for an Admin either", async () => {
    const [erin, mallory] = [await member("erin"), await member("mallory")];
    const [erins] = await devices(erin.client);

    for (const other of [mallory.client, admin]) {
      expect((await devices(other)).map((device) => device.id)).not.toContain(erins!.id);
      const refused = await other.delete(`/api/auth/sessions/${erins!.id}`);
      const unknown = await other.delete("/api/auth/sessions/ses_doesnotexist");
      expect(refused.status).toBe(404);
      expect(refused.json<ApiErrorBody>()).toEqual(unknown.json<ApiErrorBody>());
      expect(unknown.status).toBe(404);
    }
    expect((await erin.client.get("/api/auth/me")).status).toBe(200);

    const crossOrigin = await erin.client.delete(`/api/auth/sessions/${erins!.id}`, {
      origin: "https://evil.example.test",
    });
    expect(crossOrigin.status).toBe(403);
    expect((await erin.client.get("/api/auth/me")).status).toBe(200);
  });

  it("limits how often a Member can try", async () => {
    const frank = await member("frank");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect((await frank.client.delete("/api/auth/sessions/ses_none")).status).toBe(404);
    }
    const limited = await frank.client.delete("/api/auth/sessions/ses_none");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
  });
});

describe("90 days after sign-in", () => {
  it("still counts from the sign-in after a password change", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-session-password-"));
    try {
      const password = uniquePassword("renewing");
      const first = await startApp({ dataDir });
      let token = "";
      try {
        const { client } = await completeFirstRunSetup(first, { password });
        token = client.jar.get("confab_session")!;
      } finally {
        await first.stop();
      }
      const signedInAt = new Date(Date.now() - 80 * DAY_MS).toISOString();
      const db = new DatabaseSync(await workspaceSqlitePath(dataDir));
      db.prepare("UPDATE sessions SET created_at = ?").run(signedInAt);
      db.close();

      const second = await startApp({ dataDir });
      try {
        const client = second.client();
        client.jar.store([`confab_session=${token}; Path=/`]);
        const changed = await client.post("/api/auth/me/password", {
          json: { currentPassword: password, newPassword: uniquePassword("renewed") },
        });
        expect(changed.status).toBe(200);
        const cookie = parseSetCookie(changed.setCookies[0] ?? "");
        expect(cookie?.value).not.toBe(token);
        expect(cookie?.maxAge).toBeLessThanOrEqual((10 * DAY_MS) / 1000);
        expect(cookie?.maxAge).toBeGreaterThan((9 * DAY_MS) / 1000);
        expect(await devices(client)).toMatchObject([{ createdAt: signedInAt, current: true }]);
      } finally {
        await second.stop();
      }
      const after = new DatabaseSync(await workspaceSqlitePath(dataDir), { readOnly: true });
      try {
        const live = after.prepare("SELECT expires_at FROM sessions WHERE revoked_at IS NULL").all();
        expect(live).toEqual([
          { expires_at: new Date(Date.parse(signedInAt) + 90 * DAY_MS).toISOString() },
        ]);
      } finally {
        after.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("ends a session in use: its requests, WebSocket, push notifications, and cookie", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-session-age-"));
    const push = await startFakePushService();
    const options = {
      ...push.app,
      dataDir,
      env: { ...push.app.env, ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1" },
    };
    try {
      const password = uniquePassword("aging");
      let adminToken = "";
      let agingToken = "";
      let agingId = "";
      const device = push.createDevice();
      const first = await startApp(options);
      try {
        const setup = await completeFirstRunSetup(first, { password });
        adminToken = setup.client.jar.get("confab_session")!;
        const joined = await joinViaInvite(first, setup.client, {
          email: "aging@example.test",
          handle: "aging",
          displayName: "Aging",
        });
        await subscribe(joined.client, device);
        agingToken = joined.client.jar.get("confab_session")!;
        agingId = joined.response.json<AuthSessionResponse>().user.id;
      } finally {
        await first.stop();
      }

      // Used two hours ago, and signed in 90 days ago but for a few seconds.
      const lifeLeftMs = 8_000;
      const endsAt = Date.now() + lifeLeftMs;
      const db = new DatabaseSync(await workspaceSqlitePath(dataDir));
      db.prepare(
        "UPDATE sessions SET created_at = ?, last_used_at = ?, expires_at = ? WHERE user_id = ?",
      ).run(
        new Date(endsAt - 90 * DAY_MS).toISOString(),
        new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        new Date(endsAt).toISOString(),
        agingId,
      );
      db.close();

      // The data directory goes away with this app, so stop() needn't wait for a clean flush.
      const second = await startApp({ ...options, stopTimeoutMs: 500 });
      try {
        const as = (token: string): HttpClient => {
          const client = second.client();
          client.jar.store([`confab_session=${token}; Path=/`]);
          return client;
        };
        const aging = as(agingToken);
        // This use would extend a younger session by 30 days.
        const used = await aging.get("/api/workspace");
        expect(used.status).toBe(200);
        const cookie = parseSetCookie(used.setCookies[0] ?? "");
        expect(cookie?.value).toBe(agingToken);
        expect(cookie?.maxAge).toBeLessThanOrEqual(lifeLeftMs / 1000);
        const socket = await connectWebSocket(second.baseUrl, "/ws", {
          headers: { cookie: `confab_session=${agingToken}` },
        });

        expect((await socket.closed).code).toBe(4001);
        expect(Date.now()).toBeGreaterThanOrEqual(endsAt);
        const ended = second.client({ defaultHeaders: { cookie: `confab_session=${agingToken}` } });
        expect((await ended.get("/api/auth/me")).status).toBe(401);
        await expect(
          connectWebSocket(second.baseUrl, "/ws", {
            headers: { cookie: `confab_session=${agingToken}` },
          }),
        ).rejects.toMatchObject({ status: 401 });
        await sendDirectMessage(as(adminToken), agingId, { body: "after the end" });
        await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
        expect(device.received).toHaveLength(0);
      } finally {
        await second.stop();
      }
    } finally {
      await push.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
