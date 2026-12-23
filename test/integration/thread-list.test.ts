/** The Threads view through the real app: its answers, the unread Threads, and who may see what. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  AuthSessionResponse,
  ConversationListResponse,
  ThreadListResponse,
} from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  joinViaInvite,
  markThreadRead,
  sendMessage,
  sendReply,
  startApp,
  type HttpClient,
  type RunningApp,
} from "../harness";

let app: RunningApp;
let admin: HttpClient;
let bob: HttpClient;
let bobId: string;
let channelId: string;

beforeAll(async () => {
  app = await startApp();
  admin = (await completeFirstRunSetup(app)).client;
  const joined = await joinViaInvite(app, admin);
  bob = joined.client;
  bobId = joined.response.json<AuthSessionResponse>().user.id;
  channelId = (await createChannel(admin, { visibility: "public" })).channel.id;
  expect((await bob.post(`/api/channels/${channelId}/join`)).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await app?.stop();
});

const say = async (client: HttpClient, body: string, conversationId = channelId) =>
  (await sendMessage(client, conversationId, { body })).message;
const reply = async (client: HttpClient, rootId: string, body: string, conversationId = channelId) =>
  (await sendReply(client, conversationId, rootId, { body })).message;
const list = async (client: HttpClient, query = "") => {
  const response = await client.get(`/api/threads${query}`);
  expect(response.status, response.bodyText).toBe(200);
  return response.json<ThreadListResponse>();
};
const rootsOf = async (client: HttpClient, query = "") =>
  (await list(client, query)).threads.map(({ root }) => root.id);
const unreadIn = async (client: HttpClient, conversationId = channelId) =>
  (await client.get("/api/conversations"))
    .json<ConversationListResponse>()
    .conversations.find(({ id }) => id === conversationId)?.unreadThreads;

describe("GET /api/threads", () => {
  it("lists Threads by their newest Reply, with what is unread, and pages through them", async () => {
    const first = await say(bob, "First");
    const second = await say(bob, "Second");
    await say(bob, "Without a Reply");
    const unread = await reply(admin, first.id, "One");
    await reply(admin, second.id, "Two");
    const newest = await reply(admin, first.id, "Three");

    const { threads, nextCursor } = await list(bob);
    expect(nextCursor).toBeNull();
    expect(threads.map(({ root }) => root.id)).toEqual([first.id, second.id]);
    expect(threads[0]).toMatchObject({
      conversation: { id: channelId, kind: "channel" },
      root: { body: "First", unreadReplyCount: 2, thread: { replyCount: 2 } },
      newestReply: { id: newest.id, body: "Three" },
      firstUnreadReplyId: unread.id,
    });
    // Whoever only replies takes part too, and has nothing unread.
    expect((await list(admin)).threads[0]).toMatchObject({ firstUnreadReplyId: null });

    const page = await list(bob, "?limit=1");
    expect(page.threads.map(({ root }) => root.id)).toEqual([first.id]);
    expect(await rootsOf(bob, `?limit=1&before=${encodeURIComponent(page.nextCursor!)}`)).toEqual([second.id]);

    expect([...(await unreadIn(bob))!].sort()).toEqual([first.id, second.id].sort());
    await markThreadRead(bob, channelId, first.id);
    expect(await rootsOf(bob, "?unread=true")).toEqual([second.id]);
    expect(await unreadIn(bob)).toEqual([second.id]);

    await deleteMessage(admin, newest.id);
    expect(await rootsOf(bob)).toEqual([second.id, first.id]);
  });

  it("refuses bad input and people who aren't signed in", async () => {
    for (const query of ["?limit=0", "?before=yesterday", "?unread=yes"]) {
      expect((await bob.get(`/api/threads${query}`)).status, query).toBe(422);
    }
    expect((await app.client().get("/api/threads")).status).toBe(401);
  });

  it("drops the Threads of a Channel with access to it, and says nothing about them", async () => {
    const secret = (await createChannel(admin, { visibility: "private" })).channel.id;
    const members = `/api/channels/${secret}/members`;
    expect((await admin.post(members, { json: { userId: bobId } })).status).toBe(200);
    const root = await say(bob, "Hidden plan", secret);
    await reply(admin, root.id, "Hidden answer", secret);
    expect((await rootsOf(bob, "?limit=1"))[0]).toBe(root.id);

    expect((await admin.delete(`${members}/${bobId}`)).status).toBe(200);
    const after = await bob.get("/api/threads?limit=1");
    expect(after.bodyText).not.toMatch(/Hidden/);
    expect(after.json<ThreadListResponse>().threads).toHaveLength(1);
    expect(await unreadIn(bob, secret)).toBeUndefined();
  });
});
