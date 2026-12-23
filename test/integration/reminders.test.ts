/** Reminders through the real alarm: who is told, when, and what a restart or a failure does to them. */
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import type { AuthSessionResponse, LaterIdsResponse, OpeningResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  pollUntil,
  realtimeEventsOfType,
  sendMessage,
  startApp,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { startFakePushService, type FakePushDevice, type FakePushService } from "../harness/push-service";
import { workspaceSqlitePath } from "./workspace-db";

const running: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  for (const each of running.splice(0).reverse()) {
    await each.stop();
  }
});

async function start(options: StartAppOptions = {}): Promise<RunningApp> {
  const app = await startApp(options);
  running.push(app);
  return app;
}
async function startPush(): Promise<FakePushService> {
  const push = await startFakePushService();
  running.push(push);
  return push;
}

async function setUp(app: RunningApp) {
  const { client: admin, response } = await completeFirstRunSetup(app);
  const joined = await joinViaInvite(app, admin);
  const generalId = response.json<AuthSessionResponse>().generalChannel.id;
  return {
    admin,
    bob: joined.client,
    bobId: joined.response.json<AuthSessionResponse>().user.id,
    generalId,
    say: async (body: string, channelId = generalId) =>
      (await sendMessage(admin, channelId, { body })).message.id,
  };
}

async function subscribe(client: HttpClient, push: FakePushService): Promise<FakePushDevice> {
  const device = push.createDevice();
  await client.get("/api/push");
  expect((await client.put("/api/push/subscription", { json: device.subscription })).status).toBe(200);
  return device;
}

const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
async function remind(client: HttpClient, id: string, remindAt: string): Promise<void> {
  const response = await client.put(`/api/later/${id}`, { json: { remindAt } });
  expect(response.status, response.bodyText).toBe(200);
}
const dueOf = async (client: HttpClient): Promise<string[]> =>
  (await client.get("/api/later/ids"))
    .json<LaterIdsResponse>()
    .reminders.flatMap(({ messageId, due }) => (due ? [messageId] : []));
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("a Reminder", () => {
  it("alerts the Member's tabs and devices once, and nobody else", async () => {
    const push = await startPush();
    const app = await start(push.app);
    const { admin, bob, generalId, say } = await setUp(app);
    const [device, author] = [await subscribe(bob, push), await subscribe(admin, push)];
    const id = await say("Zebra plan");
    // Muted, and read already: neither matters.
    await bob.put(`/api/conversations/${generalId}/notifications`, { json: { level: "muted" } });
    const [tab, other] = [await connectRealtime(app, bob), await connectRealtime(app, admin)];
    const remindAt = inMs(2_500);
    await remind(bob, id, remindAt);

    const event = await waitForRealtimeEvent(tab, "later.updated", ({ payload }) => payload.alert !== null, { timeoutMs: 10_000 });
    expect(Date.now()).toBeGreaterThan(Date.parse(remindAt) - 1_100);
    expect(event.payload).toMatchObject({ messageId: id, saved: true, reminder: { at: remindAt, due: true } });
    await pollUntil(() => device.received.length > 0, { timeoutMs: 10_000 });
    expect(device.received).toEqual([event.payload.alert]);
    expect(device.received[0]!.title).toBe("Reminder: #general");
    expect(device.received[0]!.body).toContain("Zebra plan");

    const opened = (await bob.get("/api/opening")).json<OpeningResponse>().opened!;
    expect(opened.laterIds.reminders).toEqual([{ messageId: id, at: remindAt, due: true }]);
    await wait(2_000);
    expect(device.received).toHaveLength(1);
    expect(author.received).toHaveLength(0);
    expect(realtimeEventsOfType(tab, "later.updated").filter(({ payload }) => payload.alert !== null)).toHaveLength(1);
    expect(realtimeEventsOfType(other, "later.updated")).toEqual([]);
    expect(app.logs.combined.text).not.toMatch(/zebra/i);
    // What the server logs by itself names neither the Message nor the Member.
    const own = app.logs.combined.text.split("\n").filter((line) => line.includes('"event":"push"'));
    expect(own.map((line) => Object.keys(JSON.parse(line)).sort())).toEqual([
      ["event", "failed", "gone", "level", "msg", "sent", "ts"],
    ]);

    // A push service that fails holds up neither the mark nor the next Reminder.
    device.answer = 500;
    const [second, third] = [await say("Second"), await say("Third")];
    await remind(bob, second, inMs(1_500));
    await remind(bob, third, inMs(3_500));
    await pollUntil(async () => (await dueOf(bob)).length === 3, { timeoutMs: 10_000 });
    tab.close();
    other.close();
  }, 60_000);

  it("refuses a time in the past or over a year ahead", async () => {
    const app = await start();
    const { bob, say } = await setUp(app);
    const id = await say("Hello");
    for (const remindAt of [inMs(-1_000), inMs(367 * 86_400_000), "tomorrow"]) {
      expect((await bob.put(`/api/later/${id}`, { json: { remindAt } })).status, remindAt).toBe(422);
    }
    expect((await bob.get("/api/later/ids")).json()).toEqual({ messageIds: [], reminders: [] });
  }, 30_000);

  it("sends nothing after access is lost, or while push is off", async () => {
    const push = await startPush();
    const first = await startApp({ ...push.app, keepDataDir: true });
    const { admin, bob, bobId, say } = await setUp(first);
    const device = await subscribe(bob, push);
    const secret = (await createChannel(admin, { visibility: "private" })).channel.id;
    const join = () => admin.post(`/api/channels/${secret}/members`, { json: { userId: bobId } });
    await join();
    const hidden = await say("Hidden", secret);
    await remind(bob, hidden, inMs(2_000));
    expect((await admin.delete(`/api/channels/${secret}/members/${bobId}`)).status).toBe(200);
    await wait(4_000);
    await join();
    expect(await dueOf(bob)).toEqual([hidden]);
    expect(device.received).toEqual([]);

    const open = await say("Open");
    await remind(bob, open, inMs(1_500));
    await first.stop();
    const { PUSH_NOTIFICATIONS: _, ...env } = push.app.env;
    await start({ ...push.app, env, dataDir: first.dataDir, port: first.port });
    await pollUntil(async () => (await dueOf(bob)).includes(open), { timeoutMs: 10_000 });
    await wait(1_500);
    expect(device.received).toEqual([]);
  }, 60_000);

  it("fires after a restart, on time or late, also while every sweep fails", async () => {
    const push = await startPush();
    const first = await startApp({ ...push.app, keepDataDir: true });
    const { bob, bobId, say } = await setUp(first);
    const device = await subscribe(bob, push);
    const [missed, next, last] = [await say("Missed"), await say("Next"), await say("Last")];
    await remind(bob, missed, inMs(1_800));
    await remind(bob, next, inMs(8_000));
    await remind(bob, last, inMs(10_500));
    await first.stop();

    const db = new DatabaseSync(await workspaceSqlitePath(first.dataDir));
    db.exec(`INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at)
      VALUES ('ses_old', '${bobId}', 'old', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '2020-02-01T00:00:00.000Z')`);
    db.exec(`CREATE TRIGGER sweep_fails BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'no sweep'); END`);
    db.close();
    await wait(1_500);

    const second = await start({ ...push.app, dataDir: first.dataDir, port: first.port });
    // No request is sent: the server does this by itself.
    await pollUntil(() => device.received.length === 3, { timeoutMs: 20_000 });
    expect(device.received.map(({ body }) => body.split(": ").at(-1))).toEqual(["Missed", "Next", "Last"]);
    expect(second.logs.combined.text).toContain("attachment maintenance failed");
  }, 60_000);

  it("comes due together with many others, in batches", async () => {
    const app = await start({ env: { MESSAGE_SEND_RATE_LIMIT_MAX: "1000" } });
    const { bob, say } = await setUp(app);
    const ids: string[] = [];
    for (let index = 0; index < 110; index += 1) {
      ids.push(await say(`Item ${index}`));
    }
    const at = inMs(4_000);
    for (const id of ids) {
      await remind(bob, id, at);
    }
    const tab = await connectRealtime(app, bob);
    await pollUntil(async () => (await dueOf(bob)).length === 110, { timeoutMs: 15_000 });
    const alerted = realtimeEventsOfType(tab, "later.updated").filter(({ payload }) => payload.alert !== null);
    expect(new Set(alerted.map(({ payload }) => payload.messageId)).size).toBe(alerted.length);
    tab.close();
  }, 60_000);
});
