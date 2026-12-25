import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AuthSessionResponse } from "../../src/shared/api";
import type { PushConfigResponse, PushTestResponse } from "../../src/shared/push";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  markConversationRead,
  pollUntil,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { startFakePushService, type FakePushDevice, type FakePushService } from "../harness/push-service";

const ADMIN = {
  workspaceName: "Push Workspace",
  email: "admin-push@example.test",
  handle: "admin-push",
  displayName: "Ada Admin",
  password: "correct-horse-battery",
} as const;

/** The grace period plus time for a wrongly sent push to arrive. */
const QUIET_MS = 4_500;

async function subscribe(client: HttpClient, device: FakePushDevice): Promise<void> {
  // A browser needs the server's key first; asking for it creates the pair.
  expect((await client.get("/api/push")).json<PushConfigResponse>().enabled).toBe(true);
  const response = await client.put("/api/push/subscription", { json: device.subscription });
  expect(response.status).toBe(200);
}

const received = (device: FakePushDevice, count: number): Promise<unknown> =>
  pollUntil(() => device.received.length >= count, { timeoutMs: 10_000 });

const quiet = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, QUIET_MS));

// Most of these tests wait to see that no push arrives. Each has its own Members
// and devices, so they wait at the same time.
describe("push notifications", { concurrent: true }, () => {
  let push: FakePushService;
  let app: RunningApp;
  let admin: HttpClient;

  beforeAll(async () => {
    push = await startFakePushService();
    app = await startApp(push.app);
    admin = (await completeFirstRunSetup(app, ADMIN)).client;
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
    await push?.stop();
  });

  async function member(name: string) {
    const password = uniquePassword(name);
    const joined = await joinViaInvite(app, admin, {
      email: `${name}@example.test`,
      handle: name,
      displayName: name,
      password,
    });
    const device = push.createDevice();
    await subscribe(joined.client, device);
    return { ...joined, userId: joined.response.json<AuthSessionResponse>().user.id, device, password };
  }

  // Reads the app's log, which counts every push of a batch, so nothing else may send meanwhile.
  it("delivers a direct message, readable only by the device", { concurrent: false }, async () => {
    const bob = await member("bob");
    const { conversation, message } = await sendDirectMessage(admin, bob.userId, { body: "Lunch?" });
    await received(bob.device, 1);
    expect(bob.device.received).toEqual([
      { title: "Ada Admin", body: "Lunch?", tag: `confab:${message.id}`, path: `/dm/${conversation.id}` },
    ]);
    await app.waitForLog(/"event":"push".*"sent":1/);
    expect(app.logs.combined.text).not.toContain("Lunch?");
    expect(app.logs.combined.text).not.toContain(bob.device.subscription.endpoint);
  });

  it("follows Mentions, Thread participation, mute, and read state", async () => {
    const [carol, dan, erin] = [await member("carol"), await member("dan"), await member("erin")];
    const adminDevice = push.createDevice();
    await subscribe(admin, adminDevice);
    const room = await createChannel(admin, { slug: "push-room", visibility: "public" });
    for (const { client } of [carol, dan, erin]) {
      expect((await client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    }
    const muted = await dan.client.put(`/api/conversations/${room.channel.id}/notifications`, {
      json: { level: "muted" },
    });
    expect(muted.status).toBe(200);

    // Carol is mentioned; Dan too, but he muted the Channel; Erin is not.
    const { message: root } = await sendMessage(admin, room.channel.id, { body: "@carol @dan ready?" });
    await received(carol.device, 1);
    expect(carol.device.received[0]).toMatchObject({ title: "#push-room", body: "Ada Admin: @carol @dan ready?" });

    // A Reply reaches the Thread's participants: the root author and Carol, not its own author.
    await sendReply(erin.client, room.channel.id, root.id, { body: "I am" });
    await received(carol.device, 2);
    await received(adminDevice, 1);
    expect(adminDevice.received[0]).toMatchObject({ title: "Reply in #push-room", body: "erin: I am" });

    // Carol reads this one on her computer before the grace period ends.
    const { message: seen } = await sendMessage(admin, room.channel.id, { body: "@carol seen already" });
    await markConversationRead(carol.client, room.channel.id, { sequence: seen.sequence });
    // The same goes for one that she saw and then marked unread.
    const { message: again } = await sendMessage(admin, room.channel.id, { body: "@carol for later" });
    await markConversationRead(carol.client, room.channel.id, { sequence: again.sequence });
    const unread = await carol.client.post(`/api/conversations/${room.channel.id}/unread`, {
      json: { messageId: again.id },
    });
    expect(unread.status).toBe(200);
    await quiet();
    expect(carol.device.received).toHaveLength(2);
    expect(dan.device.received).toHaveLength(0);
    expect(erin.device.received).toHaveLength(0);

    // @here skips Erin, who has no open page; @channel reaches her phone. Dan stays muted.
    await sendMessage(admin, room.channel.id, { body: "@here quick one" });
    await sendMessage(admin, room.channel.id, { body: "@channel all of you" });
    await received(erin.device, 1);
    await received(carol.device, 3);
    await quiet();
    expect(erin.device.received).toHaveLength(1);
    expect(erin.device.received[0]).toMatchObject({ title: "#push-room", body: "Ada Admin: @channel all of you" });
    expect(carol.device.received).toHaveLength(3);
    expect(dan.device.received).toHaveLength(0);
  }, 60_000);

  it("holds back everything for a Member whose alerts are off, and only for them", async () => {
    const [ivy, jon] = [await member("ivy"), await member("jon")];
    const room = await createChannel(admin, { slug: "quiet-room", visibility: "public" });
    for (const { client } of [ivy, jon]) {
      expect((await client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    }
    // Quiet hours that last all day but one minute, twelve hours from now.
    const noon = new Date(Date.now() + 12 * 3_600_000);
    const time = (ms: number) => new Date(noon.getTime() + ms).toISOString().slice(11, 16);
    const quietHours = {
      start: time(60_000),
      end: time(0),
      days: [0, 1, 2, 3, 4, 5, 6],
      timeZone: "UTC",
    };
    expect((await ivy.client.put("/api/auth/me/quiet-hours", { json: quietHours })).status).toBe(200);

    await sendMessage(admin, room.channel.id, { body: "@ivy @jon ready?" });
    await sendMessage(admin, room.channel.id, { body: "@channel all of you" });
    await sendDirectMessage(admin, ivy.userId, { body: "psst" });
    await received(jon.device, 2);
    await quiet();
    expect(ivy.device.received).toHaveLength(0);

    // A test still arrives, and says why nothing else does.
    const test = async () => (await ivy.client.post("/api/push/test")).json<PushTestResponse>();
    expect(await test()).toEqual({ status: "sent", alertsOff: true });
    expect(ivy.device.received).toHaveLength(1);

    // Turning alerts on sends nothing that was held back.
    expect((await ivy.client.delete("/api/auth/me/pause")).status).toBe(200);
    expect(await test()).toEqual({ status: "sent", alertsOff: false });
    await sendDirectMessage(admin, ivy.userId, { body: "now?" });
    await received(ivy.device, 3);

    // It counts when the push goes out, not when the Message was sent.
    await sendDirectMessage(admin, ivy.userId, { body: "too late" });
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect((await ivy.client.put("/api/auth/me/pause", { json: { until } })).status).toBe(200);
    await quiet();
    expect(ivy.device.received).toHaveLength(3);
    expect(ivy.device.received[2]).toMatchObject({ body: "now?" });
  }, 60_000);

  it("stops when the session ends and survives a password change", async () => {
    const [fay, gus] = [await member("fay"), await member("gus")];
    expect((await fay.client.post("/api/auth/logout")).status).toBe(200);
    const changed = await gus.client.post("/api/auth/me/password", {
      json: { currentPassword: gus.password, newPassword: uniquePassword("gus-new") },
    });
    expect(changed.status).toBe(200);

    await sendDirectMessage(admin, fay.userId, { body: "to a signed-out phone" });
    await sendDirectMessage(admin, gus.userId, { body: "still here" });
    await received(gus.device, 1);
    await quiet();
    expect(fay.device.received).toHaveLength(0);
  }, 30_000);

  it("reports a test push and forgets a device its push service dropped", async () => {
    const hal = await member("hal");
    const test = async (): Promise<string> =>
      (await hal.client.post("/api/push/test")).json<PushTestResponse>().status;
    expect(await test()).toBe("sent");
    expect(hal.device.received).toHaveLength(1);
    hal.device.answer = 500;
    expect(await test()).toBe("failed");
    hal.device.answer = 410;
    expect(await test()).toBe("gone");
    // Forgotten: the service would accept it again, but nothing is registered.
    hal.device.answer = 201;
    expect(await test()).toBe("gone");
    expect(hal.device.received).toHaveLength(1);
  });

  it("refuses endpoints outside the known push services", async () => {
    const { subscription } = push.createDevice();
    for (const endpoint of ["https://example.test/push", "https://fcm.googleapis.com.example.test/x"]) {
      const response = await admin.put("/api/push/subscription", { json: { ...subscription, endpoint } });
      expect(response.status).toBe(422);
    }
  });
});

describe("push notifications by default", () => {
  it("are off, and the server key survives a restart once they are on", async () => {
    const off = await startApp({ keepDataDir: true });
    const setup = await completeFirstRunSetup(off, ADMIN);
    expect((await setup.client.get("/api/push")).json<PushConfigResponse>()).toEqual({ enabled: false, publicKey: null });
    expect((await setup.client.post("/api/push/test")).status).toBe(409);
    await off.stop();

    const keys: Array<string | null> = [];
    for (let run = 0; run < 2; run += 1) {
      const on = await startApp({ dataDir: off.dataDir, port: off.port, env: { PUSH_NOTIFICATIONS: "true" } });
      const client = on.client();
      await client.post("/api/auth/login", { json: { email: ADMIN.email, password: ADMIN.password } });
      const config = (await client.get("/api/push")).json<PushConfigResponse>();
      expect(config.enabled).toBe(true);
      keys.push(config.publicKey);
      await on.stop();
    }
    expect(keys[0]).toMatch(/^B[\w-]{86}$/);
    expect(keys[1]).toBe(keys[0]);
  }, 40_000);
});
