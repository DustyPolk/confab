/** Scheduled messages through the real alarm: who sees what, when they are sent, and what stops them. */
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import type {
  ApiErrorBody,
  AuthSessionResponse,
  MessageListResponse,
  OpeningResponse,
  ScheduledMessage,
  ScheduledMessageCounts,
  ScheduledMessageListResponse,
  ScheduledMessageResponse,
  SendScheduledMessageResponse,
  ThreadResponse,
} from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  deleteMessage,
  joinViaInvite,
  pollUntil,
  realtimeEventsOfType,
  sendMessage,
  startApp,
  uniqueClientMessageId,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { htmlPage, startFakeSite } from "../harness/fake-site";
import { startFakePushService } from "../harness/push-service";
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

async function setUp(app: RunningApp) {
  const { client: admin, response } = await completeFirstRunSetup(app);
  const joined = await joinViaInvite(app, admin);
  return {
    admin,
    bob: joined.client,
    bobId: joined.response.json<AuthSessionResponse>().user.id,
    generalId: response.json<AuthSessionResponse>().generalChannel.id,
  };
}

const PATH = "/api/scheduled-messages";
const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const request = (client: HttpClient, conversationId: string, body: string, sendAt: string, more: object = {}) =>
  client.post(PATH, {
    json: { conversationId, body, sendAt, clientMessageId: uniqueClientMessageId(), ...more },
  });
async function schedule(...input: Parameters<typeof request>): Promise<ScheduledMessage> {
  const response = await request(...input);
  expect(response.status, response.bodyText).toBe(201);
  return response.json<ScheduledMessageResponse>().scheduledMessage;
}
const listOf = async (client: HttpClient) =>
  (await client.get(PATH)).json<ScheduledMessageListResponse>().scheduledMessages;
const countsOf = async (client: HttpClient) =>
  (await client.get(`${PATH}/counts`)).json<ScheduledMessageCounts>();
const bodiesIn = async (client: HttpClient, id: string) =>
  (await client.get(`/api/conversations/${id}/messages`))
    .json<MessageListResponse>()
    .messages.map(({ body }) => body);
const codeOf = (response: { json<T>(): T }) => response.json<ApiErrorBody>().error.code;

describe("a Scheduled message", () => {
  it("is sent at its time, once, as any other Message, and only its author knows of it before", async () => {
    const push = await startFakePushService();
    running.push(push);
    const site = await startFakeSite();
    running.push(site);
    site.pages.set("/plan", htmlPage("<title>The plan</title>"));
    const app = await start({
      ...push.app,
      env: { ...push.app.env, LINK_PREVIEWS: "true", LINK_PREVIEW_EXTRA_HOSTS: site.host },
    });
    const { admin, bob, bobId, generalId } = await setUp(app);
    const device = push.createDevice();
    await admin.get("/api/push");
    expect((await admin.put("/api/push/subscription", { json: device.subscription })).status).toBe(200);
    const handle = (await admin.get("/api/auth/me")).json<AuthSessionResponse>().user.handle;
    const [author, other] = [await connectRealtime(app, bob), await connectRealtime(app, admin)];

    const sendAt = inMs(3_000);
    const body = `Zebra for @${handle}: http://${site.host}/plan`;
    const { id } = await schedule(bob, generalId, body, sendAt);
    await waitForRealtimeEvent(author, "scheduled-messages.updated", ({ payload }) => payload.waiting === 1);
    expect(await listOf(bob)).toMatchObject([{ id, body, sendAt, thread: null, failure: null }]);
    expect((await bob.get("/api/opening")).json<OpeningResponse>().opened!.scheduledMessageCounts)
      .toEqual({ waiting: 1, failed: 0 });
    // Not even an Admin.
    expect(await listOf(admin)).toEqual([]);
    for (const answer of [
      await admin.patch(`${PATH}/${id}`, { json: { body: "Mine" } }),
      await admin.delete(`${PATH}/${id}`),
      await admin.post(`${PATH}/${id}/send`),
      await admin.delete(`${PATH}/sch_unknown`),
    ]) {
      expect([answer.status, codeOf(answer)]).toEqual([404, "scheduled_message_not_found"]);
    }
    expect(await bodiesIn(admin, generalId)).toEqual([]);

    const created = await waitForRealtimeEvent(other, "message.created", ({ payload }) => payload.message.body === body, { timeoutMs: 10_000 });
    expect(Date.now()).toBeGreaterThan(Date.parse(sendAt) - 1_100);
    expect(created.payload.message.author.id).toBe(bobId);
    expect(created.payload.message.mentions).toHaveLength(1);
    await waitForRealtimeEvent(author, "scheduled-messages.updated", ({ payload }) => payload.waiting === 0);
    expect(await listOf(bob)).toEqual([]);
    const previewed = await waitForRealtimeEvent(other, "link-preview.updated", () => true, { timeoutMs: 10_000 });
    expect(previewed.payload.message.linkPreview?.title).toBe("The plan");
    await pollUntil(() => device.received.length > 0, { timeoutMs: 10_000 });
    await wait(1_500);
    expect(device.received).toHaveLength(1);
    expect(await bodiesIn(admin, generalId)).toEqual([body]);
    expect(realtimeEventsOfType(other, "scheduled-messages.updated")).toEqual([]);
    expect(app.logs.combined.text).not.toMatch(/zebra/i);
    author.close();
    other.close();
  }, 60_000);

  it("leaves Replies unread that came after its author scheduled one", async () => {
    const app = await start();
    const { admin, bob, generalId } = await setUp(app);
    const { message: root } = await sendMessage(admin, generalId, { body: "Plans?" });
    const replies = `/api/conversations/${generalId}/threads/${root.id}/replies`;
    const say = async (body: string) =>
      expect((await admin.post(replies, { json: { body, clientMessageId: uniqueClientMessageId() } })).status).toBe(201);
    await say("Seen");
    const mine = await schedule(bob, generalId, "Mine", inMs(3_600_000), { rootMessageId: root.id });
    await say("New 1");
    await say("New 2");
    const author = await connectRealtime(app, bob);
    expect((await bob.post(`${PATH}/${mine.id}/send`)).status).toBe(200);
    const { payload } = await waitForRealtimeEvent(author, "read-state.updated", () => true);
    expect(payload.threadReadState).toMatchObject({ participant: true, unreadReplyCount: 2 });
    author.close();
  });

  it("goes to a Thread, and can be changed, sent early, and deleted", async () => {
    const app = await start();
    const { admin, bob, generalId } = await setUp(app);
    const { message: root } = await sendMessage(admin, generalId, { body: "Lunch?" });
    const reply = await schedule(bob, generalId, "Yes", inMs(3_600_000), { rootMessageId: root.id });
    expect(reply.thread).toMatchObject({ rootMessageId: root.id, rootExcerpt: "Lunch?" });
    const gone = await schedule(bob, generalId, "Never", inMs(1_800_000));
    expect((await bob.delete(`${PATH}/${gone.id}`)).json()).toEqual({ id: gone.id });
    expect((await bob.delete(`${PATH}/${gone.id}`)).status).toBe(404);

    // Earlier than the alarm that is set.
    const sooner = await bob.patch(`${PATH}/${reply.id}`, { json: { body: "Yes, at noon", sendAt: inMs(2_000) } });
    expect(sooner.status, sooner.bodyText).toBe(200);
    const thread = async () =>
      (await admin.get(`/api/conversations/${generalId}/threads/${root.id}`))
        .json<ThreadResponse>()
        .replies.map(({ body }) => body);
    await pollUntil(async () => (await thread()).length === 1, { timeoutMs: 10_000 });
    expect(await thread()).toEqual(["Yes, at noon"]);

    const early = await schedule(bob, generalId, "Early", inMs(3_600_000));
    const sent = await bob.post(`${PATH}/${early.id}/send`);
    expect(sent.json<SendScheduledMessageResponse>().message.body).toBe("Early");
    expect((await bob.post(`${PATH}/${early.id}/send`)).status).toBe(404);
    expect(await bodiesIn(admin, generalId)).toEqual(["Early", "Lunch?"]);
    expect(await countsOf(bob)).toEqual({ waiting: 0, failed: 0 });
  }, 60_000);

  it("refuses bad input, places the author can't post in, and the 101st", async () => {
    const app = await start({ env: { MESSAGE_SEND_RATE_LIMIT_MAX: "1000" } });
    const { admin, bob, generalId } = await setUp(app);
    const secret = (await createChannel(admin, { visibility: "private" })).channel.id;
    const later = inMs(3_600_000);
    const refused = async (...input: Parameters<typeof request>) => {
      const response = await request(...input);
      return [response.status, codeOf(response)];
    };
    for (const sendAt of [inMs(-1_000), inMs(367 * 86_400_000), "tomorrow"]) {
      expect(await refused(bob, generalId, "Hi", sendAt), sendAt).toEqual([422, "validation_failed"]);
    }
    expect(await refused(bob, generalId, " ", later)).toEqual([422, "validation_failed"]);
    expect(await refused(bob, generalId, "x".repeat(10_001), later)).toEqual([422, "validation_failed"]);
    expect(await refused(bob, generalId, "Hi", later, { attachmentIds: ["att_1"] })).toEqual([422, "validation_failed"]);
    const hidden = await request(bob, secret, "Hi", later);
    const unknown = await request(bob, "cnv_unknown", "Hi", later);
    expect([hidden.status, hidden.bodyText]).toEqual([unknown.status, unknown.bodyText]);
    expect(await refused(bob, generalId, "Hi", later, { rootMessageId: "msg_unknown" })).toEqual([404, "thread_not_found"]);
    expect((await app.client().get(PATH)).status).toBe(401);

    // Asking again after an answer that never arrived schedules it once.
    const clientMessageId = uniqueClientMessageId();
    const first = await schedule(bob, generalId, "Once", later, { clientMessageId });
    const again = await request(bob, generalId, "Once", later, { clientMessageId });
    expect([again.status, again.json<ScheduledMessageResponse>().scheduledMessage.id]).toEqual([200, first.id]);
    expect(await refused(bob, generalId, "Other", later, { clientMessageId })).toEqual([409, "client_message_id_conflict"]);
    // "In 1 hour" is another time when it is tried again.
    const moved = inMs(7_200_000);
    expect((await request(bob, generalId, "Once", moved, { clientMessageId })).status).toBe(200);
    expect(await listOf(bob)).toMatchObject([{ id: first.id, sendAt: moved }]);

    for (let index = 1; index < 100; index += 1) {
      await schedule(bob, generalId, `Item ${index}`, later);
    }
    expect(await refused(bob, generalId, "Too many", later)).toEqual([422, "too_many_scheduled_messages"]);
    expect((await bob.patch(`${PATH}/${first.id}`, { json: {} })).status).toBe(422);
    expect((await bob.patch(`${PATH}/${first.id}`, { json: { sendAt: inMs(-1_000) } })).status).toBe(422);
  }, 60_000);

  it("stays with its author, and says why, when it can't be sent", async () => {
    const app = await start();
    const { admin, bob, bobId, generalId } = await setUp(app);
    const make = async (visibility: "public" | "private") => {
      const { id } = (await createChannel(admin, { visibility })).channel;
      expect((await admin.post(`/api/channels/${id}/members`, { json: { userId: bobId } })).ok).toBe(true);
      return id;
    };
    const [secret, old] = [await make("private"), await make("public")];
    const { message: root } = await sendMessage(admin, generalId, { body: "Question" });
    const sendAt = inMs(3_500);
    await schedule(bob, secret, "To the secret one", sendAt);
    await schedule(bob, old, "To the old one", sendAt);
    await schedule(bob, generalId, "To the thread", sendAt, { rootMessageId: root.id });
    await schedule(bob, generalId, "To everyone", sendAt);
    expect((await admin.delete(`/api/channels/${secret}/members/${bobId}`)).status).toBe(200);
    expect((await admin.post(`/api/channels/${old}/archive`)).ok).toBe(true);
    await deleteMessage(admin, root.id);
    // Nothing about a Channel that the author lost, not even its name.
    expect((await listOf(bob)).find(({ body }) => body === "To the secret one")!.conversation).toBeNull();

    await pollUntil(async () => (await countsOf(bob)).waiting === 0, { timeoutMs: 10_000 });
    const failed = await listOf(bob);
    expect(Object.fromEntries(failed.map(({ body, failure }) => [body, failure]))).toEqual({
      "To the secret one": "no_access",
      "To the old one": "archived",
      "To the thread": "thread_deleted",
    });
    expect(await bodiesIn(admin, generalId)).toContain("To everyone");
    expect(await bodiesIn(admin, secret)).toEqual([]);

    const idOf = (body: string) => failed.find((message) => message.body === body)!.id;
    const refused = await bob.post(`${PATH}/${idOf("To the secret one")}/send`);
    expect(refused.status).toBe(404);
    expect(await countsOf(bob)).toEqual({ waiting: 0, failed: 3 });
    // Restored: a change of the text alone keeps it waiting for its author, a new time sends it.
    expect((await admin.post(`/api/channels/${old}/restore`)).ok).toBe(true);
    const path = `${PATH}/${idOf("To the old one")}`;
    expect((await bob.patch(path, { json: { body: "Changed" } })).json<ScheduledMessageResponse>().scheduledMessage.failure)
      .toBe("archived");
    expect((await bob.patch(path, { json: { sendAt: inMs(1_500) } })).status).toBe(200);
    await pollUntil(async () => (await bodiesIn(admin, old)).includes("Changed"), { timeoutMs: 10_000 });
  }, 60_000);

  it("is sent once after a restart, and one that breaks holds up no other", async () => {
    const first = await startApp({ keepDataDir: true });
    const { admin, bob, generalId } = await setUp(first);
    await schedule(bob, generalId, "Broken", inMs(1_500));
    await schedule(bob, generalId, "Missed", inMs(1_800));
    await schedule(bob, generalId, "Next", inMs(7_000));
    await first.stop();
    const db = new DatabaseSync(await workspaceSqlitePath(first.dataDir));
    db.exec(`CREATE TRIGGER breaks BEFORE INSERT ON messages WHEN NEW.body = 'Broken'
      BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    db.close();
    await wait(2_000);

    const second = await start({ dataDir: first.dataDir, port: first.port });
    await pollUntil(async () => (await bodiesIn(admin, generalId)).length === 2, { timeoutMs: 20_000 });
    await wait(1_500);
    expect(await bodiesIn(admin, generalId)).toEqual(["Next", "Missed"]);
    expect(await listOf(bob)).toMatchObject([{ body: "Broken", failure: "failed" }]);
    expect(second.logs.combined.text).toContain("scheduled message failed");
    expect(second.logs.combined.text).not.toContain("Missed");
  }, 60_000);

  it("is sent with many others of the same time, in order, without the author's rate limit", async () => {
    const app = await start({ env: { MESSAGE_SEND_RATE_LIMIT_MAX: "60" } });
    const { admin, bob, generalId } = await setUp(app);
    const sendAt = inMs(6_000);
    for (let index = 0; index < 50; index += 1) {
      await schedule(bob, generalId, `Item ${index}`, sendAt);
    }
    expect((await listOf(bob)).map(({ body }) => body)).toEqual(
      Array.from({ length: 50 }, (_, index) => `Item ${index}`),
    );
    await pollUntil(async () => (await countsOf(bob)).waiting === 0, { timeoutMs: 20_000 });
    expect(await bodiesIn(admin, generalId)).toEqual(
      Array.from({ length: 50 }, (_, index) => `Item ${49 - index}`),
    );
    expect(await countsOf(bob)).toEqual({ waiting: 0, failed: 0 });
  }, 60_000);

  it("does not mark the Conversation as read for its author", async () => {
    const app = await start();
    const { admin, bob, generalId } = await setUp(app);
    await schedule(bob, generalId, "From the past", inMs(1_500));
    await sendMessage(admin, generalId, { body: "Unread" });
    await pollUntil(async () => (await countsOf(bob)).waiting === 0, { timeoutMs: 10_000 });
    const { conversations } = (await bob.get("/api/conversations")).json<{
      conversations: Array<{ id: string; unreadCount: number }>;
    }>();
    expect(conversations.find(({ id }) => id === generalId)!.unreadCount).toBe(1);
  }, 30_000);
});
