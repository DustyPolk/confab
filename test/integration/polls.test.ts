import { afterEach, describe, expect, it } from "vitest";

import type { AuthSessionResponse, Message, MessageListResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  pollUntil,
  realtimeEventsOfType,
  sendMessage,
  startApp,
  uniqueClientMessageId,
  uploadPendingAttachment,
  type HttpClient,
  type RunningApp,
} from "../harness";

let running: RunningApp | null = null;
afterEach(async () => {
  await running?.stop();
  running = null;
});

const lunch = { options: ["Pizza", "Soup", "Salad"], multiple: false };
const send = (client: HttpClient, id: string, json: object = {}) =>
  client.post(`/api/conversations/${id}/messages`, {
    json: { body: "Lunch?", clientMessageId: uniqueClientMessageId(), poll: lunch, ...json },
  });
const vote = (client: HttpClient, id: string, ...options: unknown[]) =>
  client.put(`/api/messages/${id}/poll/vote`, { json: { options } });
const close = (client: HttpClient, id: string) => client.post(`/api/messages/${id}/poll/close`);
const votes = (message: Message) => message.poll?.options.map(({ voters }) => voters.map(({ handle }) => handle));
const newest = async (client: HttpClient, id: string) =>
  (await client.get(`/api/conversations/${id}/messages`)).json<MessageListResponse>().messages[0]!;

async function setUp() {
  const app = (running = await startApp());
  const { client: admin } = await completeFirstRunSetup(app, { handle: "ada" });
  const join = async (handle: string) => {
    const joined = await joinViaInvite(app, admin, { handle, email: `${handle}@example.test` });
    return { client: joined.client, id: joined.response.json<AuthSessionResponse>().user.id };
  };
  const [bob, cid] = [await join("bob"), await join("cid")];
  const channelId = (await createChannel(bob.client, { slug: "team", visibility: "private" })).channel.id;
  const members = `/api/channels/${channelId}/members`;
  expect((await bob.client.post(members, { json: { userId: cid.id } })).ok).toBe(true);
  return { app, admin, bob, cid, channelId, members };
}

describe("Polls", () => {
  it("count one vote of each Member until the author closes them, live for the Conversation only", async () => {
    const { app, admin, bob, cid, channelId } = await setUp();
    const [inside, outside] = [await connectRealtime(app, cid.client), await connectRealtime(app, admin)];
    const clientMessageId = uniqueClientMessageId();
    const sent = await send(bob.client, channelId, { clientMessageId });
    expect(sent.status).toBe(201);
    const { message } = sent.json<{ message: Message }>();
    expect(message.poll).toEqual({
      options: lunch.options.map((text) => ({ text, voters: [] })),
      multiple: false,
      closedAt: null,
      version: 0,
    });
    // Sent again after a lost answer, and with other choices.
    expect((await send(bob.client, channelId, { clientMessageId })).json()).toEqual({ message });
    for (const poll of [undefined, { ...lunch, multiple: true }, { ...lunch, options: ["Pizza", "Soup"] }]) {
      expect((await send(bob.client, channelId, { clientMessageId, poll })).status).toBe(409);
    }

    expect((await vote(cid.client, message.id, 0)).status).toBe(200);
    expect((await vote(bob.client, message.id, 0)).status).toBe(200);
    const again = (await vote(cid.client, message.id, 0)).json<{ message: Message }>().message;
    expect([votes(again), again.poll?.version]).toEqual([[["cid", "bob"], [], []], 2]);
    const changed = (await vote(cid.client, message.id, 1)).json<{ message: Message }>().message;
    expect(votes(changed)).toEqual([["bob"], ["cid"], []]);
    expect(votes((await vote(cid.client, message.id)).json<{ message: Message }>().message)).toEqual([["bob"], [], []]);
    await pollUntil(() => realtimeEventsOfType(inside, "poll.updated").length === 4);
    expect(realtimeEventsOfType(inside, "poll.updated").map(({ payload }) => payload.message.poll?.version)).toEqual([1, 2, 3, 4]);

    for (const options of [[3], [-1], [0, 1], [0, 0], ["0"], [0.5]]) {
      expect((await vote(cid.client, message.id, ...options)).status, JSON.stringify(options)).toBe(422);
    }
    expect((await cid.client.put(`/api/messages/${message.id}/poll/vote`, { json: {} })).status).toBe(422);

    expect((await close(cid.client, message.id)).status).toBe(403);
    const closed = (await close(bob.client, message.id)).json<{ message: Message }>().message;
    expect(closed.poll?.closedAt).not.toBeNull();
    expect((await close(bob.client, message.id)).json<{ message: Message }>().message.poll).toEqual(closed.poll);
    const late = await vote(cid.client, message.id, 0);
    expect([late.status, late.json<{ error: { code: string } }>().error.code]).toEqual([409, "poll_closed"]);
    expect((await newest(cid.client, channelId)).poll).toEqual(closed.poll);

    expect((await bob.client.patch(`/api/messages/${message.id}`, { json: { body: "Dinner?" } })).status).toBe(409);
    expect(JSON.stringify(outside.messages)).not.toContain("Pizza");
    inside.close();
    outside.close();
  });

  it("take several choices, and end with their Message", async () => {
    const { bob, cid, channelId } = await setUp();
    const { message } = (await send(bob.client, channelId, { poll: { ...lunch, multiple: true } })).json<{ message: Message }>();
    expect(votes((await vote(cid.client, message.id, 2, 0)).json<{ message: Message }>().message)).toEqual([["cid"], [], ["cid"]]);
    expect(votes((await vote(cid.client, message.id, 1, 0)).json<{ message: Message }>().message)).toEqual([["cid"], ["cid"], []]);
    const deleted = await bob.client.delete(`/api/messages/${message.id}`);
    expect(deleted.json<{ message: Message }>().message).not.toHaveProperty("poll");
    expect(deleted.bodyText).not.toContain("Pizza");
    expect((await vote(cid.client, message.id, 0)).status).toBe(409);
    const { message: plain } = await sendMessage(bob.client, channelId, { body: "No poll" });
    expect(plain).not.toHaveProperty("poll");
    expect((await vote(cid.client, plain.id, 0)).status).toBe(404);
  });

  it("follow the access to the Conversation", async () => {
    const { admin, bob, cid, channelId, members } = await setUp();
    const { message } = (await send(bob.client, channelId)).json<{ message: Message }>();
    expect((await vote(cid.client, message.id, 0)).status).toBe(200);
    expect((await bob.client.delete(`${members}/${cid.id}`)).ok).toBe(true);
    for (const client of [admin, cid.client]) {
      const [unknown, hidden] = [await vote(client, "msg_none", 0), await vote(client, message.id, 0)];
      expect([hidden.status, hidden.bodyText]).toEqual([404, unknown.bodyText]);
      expect((await close(client, message.id)).bodyText).toBe(unknown.bodyText);
    }
    // A vote stays, as a Message would.
    expect(votes(await newest(bob.client, channelId))).toEqual([["cid"], [], []]);
    expect((await bob.client.post(`/api/channels/${channelId}/archive`)).ok).toBe(true);
    expect((await vote(bob.client, message.id, 0)).status).toBe(409);
    expect((await close(bob.client, message.id)).status).toBe(409);
  });

  it("refuse what isn't a question with 2 to 10 different choices", async () => {
    const { bob, cid, channelId } = await setUp();
    for (const poll of [
      null,
      [],
      { options: ["One"], multiple: false },
      { options: Array.from({ length: 11 }, (_, index) => `${index}`), multiple: false },
      { options: ["Yes", " yes "], multiple: false },
      { options: ["Yes", "  "], multiple: false },
      { options: ["Yes", "N\no"], multiple: false },
      { options: ["Yes", "é".repeat(101)], multiple: false },
      { options: ["Yes", 2], multiple: false },
      { options: ["Yes", "No"] },
      { ...lunch, closedAt: null },
    ]) {
      expect((await send(bob.client, channelId, { poll })).status, JSON.stringify(poll)).toBe(422);
    }
    for (const body of ["", "x".repeat(301)]) {
      expect((await send(bob.client, channelId, { body })).status).toBe(422);
    }
    const { attachment } = await uploadPendingAttachment(bob.client, {
      filename: "a.txt", contentType: "text/plain", bytes: new Uint8Array([1]),
    });
    expect((await send(bob.client, channelId, { attachmentIds: [attachment.id] })).status).toBe(422);
    const { message } = await sendMessage(bob.client, channelId, { body: "Root" });
    const json = { body: "Lunch?", clientMessageId: uniqueClientMessageId(), poll: lunch };
    expect((await bob.client.post(`/api/conversations/${channelId}/threads/${message.id}/replies`, { json })).status).toBe(422);
    expect((await bob.client.post(`/api/dm/${cid.id}/messages`, { json })).status).toBe(422);
    const widest = { options: Array.from({ length: 10 }, (_, index) => `${index}${"é".repeat(99)}`), multiple: true };
    expect((await send(bob.client, channelId, { body: "x".repeat(300), poll: widest })).status).toBe(201);
  });
});
