/** "Unread from here": what it moves, what it refuses, and who learns of it. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  AuthSessionResponse,
  ConversationListResponse,
  ConversationReadResponse,
  MentionListResponse,
  Message,
  ThreadReadResponse,
} from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  deleteMessage,
  joinViaInvite,
  markConversationRead,
  markThreadRead,
  postConversationRead,
  realtimeEventsOfType,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
} from "../harness";

let app: RunningApp;
let ada: HttpClient;
let bob: HttpClient;
let cat: HttpClient;
let bobId: string;
let rooms = 0;

beforeAll(async () => {
  app = await startApp({ env: { CHANNEL_CREATE_RATE_LIMIT_MAX: "100" } });
  ada = (
    await completeFirstRunSetup(app, {
      workspaceName: "Mark Unread",
      email: "ada@example.test",
      handle: "ada",
      displayName: "Ada",
      password: "correct-horse-battery",
    })
  ).client;
  const join = (handle: string) =>
    joinViaInvite(app, ada, {
      email: `${handle}@example.test`,
      handle,
      displayName: handle,
      password: uniquePassword(handle),
    });
  const joined = await join("bob");
  bob = joined.client;
  bobId = joined.response.json<AuthSessionResponse>().user.id;
  cat = (await join("cat")).client;
}, 60_000);

afterAll(async () => {
  await app?.stop();
});

/** A Channel with Ada and Bob in it, and three root Messages of Ada's that Bob has read. */
async function room(visibility: "public" | "private" = "public") {
  const { channel } = await createChannel(ada, { slug: `room-${++rooms}`, visibility });
  const added = await ada.post(`/api/channels/${channel.id}/members`, { json: { userId: bobId } });
  expect(added.status, added.bodyText).toBeLessThan(300);
  const messages: Message[] = [];
  for (const body of ["one", "two @bob", "three"]) {
    messages.push((await sendMessage(ada, channel.id, { body })).message);
  }
  const { readState } = await markConversationRead(bob, channel.id);
  return { id: channel.id, messages, readState };
}

const unread = (client: HttpClient, conversationId: string, messageId: unknown) =>
  client.post(`/api/conversations/${conversationId}/unread`, { json: { messageId } });
const threadUnread = (client: HttpClient, conversationId: string, rootId: string, messageId: string) =>
  client.post(`/api/conversations/${conversationId}/threads/${rootId}/unread`, { json: { messageId } });
const entry = async (client: HttpClient, conversationId: string) =>
  (await client.get("/api/conversations"))
    .json<ConversationListResponse>()
    .conversations.find(({ id }) => id === conversationId)!;

describe("marking a root Message unread", () => {
  it("moves the position to just before it, with every count", async () => {
    const { id, messages, readState } = await room();
    expect(readState).toMatchObject({ unreadCount: 0, unreadMentionCount: 0, markedUnread: false });

    const response = await unread(bob, id, messages[1]!.id);
    expect(response.status, response.bodyText).toBe(200);
    const moved = response.json<ConversationReadResponse>().readState;
    expect(moved).toMatchObject({
      readSequence: messages[1]!.sequence - 1,
      unreadCount: 2,
      unreadMentionCount: 1,
      markedUnread: true,
    });
    expect(moved.readRevision).toBeGreaterThan(readState.readRevision);
    expect(await entry(bob, id)).toMatchObject({ unreadCount: 2, unreadMentionCount: 1 });
    const mentions = (await bob.get("/api/mentions")).json<MentionListResponse>().mentions;
    expect(mentions.find(({ message }) => message.id === messages[1]!.id)).toMatchObject({ unread: true });
    // Nobody else's position moved.
    expect((await entry(ada, id)).unreadCount).toBe(0);
  });

  it("isn't undone by a read that hadn't seen it, and is by one that had", async () => {
    const { id, messages, readState } = await room();
    const moved = (await unread(bob, id, messages[0]!.id)).json<ConversationReadResponse>().readState;

    for (const body of [{}, { sequence: messages[2]!.sequence }, { seenRevision: readState.readRevision }]) {
      const late = await bob.post(`/api/conversations/${id}/read`, { json: body });
      expect(late.status).toBe(200);
      expect(late.json<ConversationReadResponse>().readState).toEqual(moved);
    }
    const seen = await bob.post(`/api/conversations/${id}/read`, {
      json: { seenRevision: moved.readRevision },
    });
    expect(seen.json<ConversationReadResponse>().readState).toMatchObject({
      unreadCount: 0,
      markedUnread: false,
    });
  });

  it("stays the only way back: a read never moves a position back", async () => {
    const { id, readState } = await room();
    const back = await postConversationRead(bob, id, { sequence: 1 });
    expect(back.json<ConversationReadResponse>().readState).toEqual(readState);
  });

  it("refuses a deleted Message, one's own, a Reply, and what isn't there", async () => {
    const { id, messages } = await room();
    const own = (await sendMessage(bob, id, { body: "mine" })).message;
    const { message: reply } = await sendReply(ada, id, messages[0]!.id, { body: "reply" });
    const elsewhere = (await room()).messages[0]!;
    await deleteMessage(ada, messages[2]!.id);
    const answers = [];
    for (const messageId of [messages[2]!.id, own.id, reply.id, elsewhere.id, "msg_missing"]) {
      const response = await unread(bob, id, messageId);
      answers.push([response.status, response.json<{ error: { code: string } }>().error.code]);
    }
    expect(answers).toEqual([
      [409, "message_deleted"],
      [409, "own_message"],
      [404, "message_not_found"],
      [404, "message_not_found"],
      [404, "message_not_found"],
    ]);
    expect((await entry(bob, id)).unreadCount).toBe(0);
  });

  it("wants a session and one Message id, and nothing else", async () => {
    const { id, messages } = await room();
    expect((await unread(app.client(), id, messages[0]!.id)).status).toBe(401);
    for (const json of [{}, { messageId: "" }, { messageId: 4 }, { messageId: messages[0]!.id, userId: bobId }]) {
      expect((await bob.post(`/api/conversations/${id}/unread`, { json })).status).toBe(422);
    }
  });

  it("answers for a Channel one can't open as for one that isn't there", async () => {
    const { id, messages } = await room("private");
    const { message: reply } = await sendReply(bob, id, messages[0]!.id, { body: "reply" });
    const [hidden, missing] = [
      await unread(cat, id, messages[0]!.id),
      await unread(cat, "cnv_missing", messages[0]!.id),
    ];
    expect([hidden.status, hidden.bodyText]).toEqual([missing.status, missing.bodyText]);
    expect(hidden.status).toBe(404);
    const [hiddenThread, missingThread] = [
      await threadUnread(cat, id, messages[0]!.id, reply.id),
      await threadUnread(cat, "cnv_missing", messages[0]!.id, reply.id),
    ];
    expect([hiddenThread.status, hiddenThread.bodyText]).toEqual([missingThread.status, missingThread.bodyText]);
  });

  it("works in an archived Channel", async () => {
    const { id, messages } = await room();
    await sendReply(bob, id, messages[0]!.id, { body: "joining in" });
    const { message: later } = await sendReply(ada, id, messages[0]!.id, { body: "later" });
    expect((await ada.post(`/api/channels/${id}/archive`)).status).toBe(200);
    expect((await unread(bob, id, messages[1]!.id)).status).toBe(200);
    expect((await threadUnread(bob, id, messages[0]!.id, later.id)).status).toBe(200);
  });

  it("tells the Member's own tabs, and nobody else", async () => {
    const { id, messages } = await room();
    const [tab, other, author] = [
      await connectRealtime(app, bob),
      await connectRealtime(app, bob),
      await connectRealtime(app, ada),
    ];
    try {
      await unread(bob, id, messages[1]!.id);
      for (const socket of [tab, other]) {
        const event = await waitForRealtimeEvent(
          socket,
          "read-state.updated",
          ({ payload }) => payload.conversationReadState?.markedUnread === true,
        );
        expect(event.payload).toMatchObject({
          conversationId: id,
          threadReadState: null,
          conversationReadState: { readSequence: messages[1]!.sequence - 1, unreadCount: 2 },
        });
      }
      // A read that is out of date tells no tab anything.
      await postConversationRead(bob, id);
      const last = (await sendMessage(ada, id, { body: "after" })).message;
      for (const socket of [other, author]) {
        await waitForRealtimeEvent(socket, "message.created", ({ payload }) => payload.message.id === last.id);
      }
      expect(realtimeEventsOfType(author, "read-state.updated")).toEqual([]);
      expect(
        realtimeEventsOfType(other, "read-state.updated").every(
          ({ payload }) => payload.conversationReadState?.markedUnread === true,
        ),
      ).toBe(true);
    } finally {
      await Promise.all([tab, other, author].map((socket) => socket.close()));
    }
  });
});

describe("marking a Reply unread", () => {
  it("moves the Thread back, and only the Mentions of the Conversation", async () => {
    const { id, messages } = await room();
    const root = messages[0]!.id;
    await sendReply(bob, id, root, { body: "mine" });
    const { message: first } = await sendReply(ada, id, root, { body: "first" });
    await sendReply(ada, id, root, { body: "second @bob" });
    await markThreadRead(bob, id, root);
    await markConversationRead(bob, id);

    const response = await threadUnread(bob, id, root, first.id);
    expect(response.status, response.bodyText).toBe(200);
    const { threadState } = response.json<ThreadReadResponse>();
    expect(threadState).toMatchObject({
      readSequence: first.sequence - 1,
      unreadReplyCount: 2,
      unreadMentionCount: 1,
      markedUnread: true,
    });
    expect(await entry(bob, id)).toMatchObject({ unreadCount: 0, unreadMentionCount: 1 });
    const threads = await bob.get("/api/threads?unread=true");
    expect(threads.bodyText).toContain(root);

    // Only a read that saw it ends it.
    const late = await markThreadRead(bob, id, root);
    expect(late.threadState).toEqual(threadState);
    const seen = await bob.post(`/api/conversations/${id}/threads/${root}/read`, {
      json: { seenRevision: threadState.readRevision },
    });
    expect(seen.json<ThreadReadResponse>().threadState).toMatchObject({ unreadReplyCount: 0, markedUnread: false });
  });

  it("is only for someone who takes part, and only for a Reply of that Thread", async () => {
    const { id, messages } = await room();
    const root = messages[0]!.id;
    const { message: reply } = await sendReply(ada, id, root, { body: "to myself" });
    const code = async (rootId: string, messageId: string) => {
      const response = await threadUnread(bob, id, rootId, messageId);
      return [response.status, response.json<{ error: { code: string } }>().error.code];
    };
    expect(await code(root, reply.id)).toEqual([409, "not_thread_participant"]);
    expect(await code(root, root)).toEqual([404, "message_not_found"]);
    expect(await code(messages[1]!.id, reply.id)).toEqual([404, "message_not_found"]);
    expect((await code("msg_missing", reply.id))[0]).toBe(404);
  });
});
