/** The Later list through the real app: its answers, and who hears about a change. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  ApiErrorBody,
  LaterIdsResponse,
  LaterListResponse,
  SaveForLaterResponse,
} from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  deleteMessage,
  editMessage,
  joinViaInvite,
  realtimeEventsOfType,
  sendMessage,
  startApp,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
} from "../harness";

let app: RunningApp;
let admin: HttpClient;
let bob: HttpClient;
let channelId: string;

beforeAll(async () => {
  app = await startApp();
  admin = (await completeFirstRunSetup(app)).client;
  bob = (await joinViaInvite(app, admin)).client;
  channelId = (await createChannel(admin, { visibility: "public" })).channel.id;
  expect((await bob.post(`/api/channels/${channelId}/join`)).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await app?.stop();
});

const say = async (body: string) => (await sendMessage(admin, channelId, { body })).message.id;
const save = (client: HttpClient, id: string, json: object = {}) =>
  client.put(`/api/later/${id}`, { json });
const entriesOf = async (client: HttpClient) =>
  (await client.get("/api/later")).json<LaterListResponse>().entries;
const idsOf = async (client: HttpClient) =>
  (await client.get("/api/later/ids")).json<LaterIdsResponse>().messageIds;

const plain = { reminder: null, alert: null };

describe("the Later list", () => {
  it("saves, lists, follows an edit, removes, and undoes", async () => {
    const id = await say("Look at this");
    const saved = await save(bob, id);
    expect(saved.status, saved.bodyText).toBe(200);
    const { savedAt } = saved.json<SaveForLaterResponse>();
    expect((await save(bob, id)).json()).toEqual({ messageId: id, savedAt, reminder: null });
    expect(await idsOf(bob)).toEqual([id]);

    await editMessage(admin, id, { body: "Look at that" });
    const [entry] = await entriesOf(bob);
    expect(entry).toMatchObject({ savedAt, message: { id, body: "Look at that" }, thread: null });
    expect(entry!.conversation.channel?.id).toBe(channelId);

    const removed = await bob.delete(`/api/later/${id}`);
    expect([removed.status, removed.json()]).toEqual([200, { messageId: id }]);
    expect(await entriesOf(bob)).toEqual([]);
    expect((await save(bob, id, { savedAt })).json()).toEqual({ messageId: id, savedAt, reminder: null });

    await deleteMessage(admin, id);
    expect(await idsOf(bob)).toEqual([]);
    expect((await save(bob, id)).json<ApiErrorBody>().error.code).toBe("message_not_found");
  });

  it("refuses bad input and people who aren't signed in", async () => {
    const id = await say("Hello");
    expect((await save(bob, id, { savedAt: "yesterday" })).status).toBe(422);
    expect((await bob.get("/api/later?limit=0")).status).toBe(422);
    const anyone = app.client();
    expect((await anyone.get("/api/later")).status).toBe(401);
    expect((await anyone.get("/api/later/ids")).status).toBe(401);
    expect((await save(anyone, id)).status).toBe(401);
    expect((await anyone.delete(`/api/later/${id}`)).status).toBe(401);
  });

  it("tells the Member's own tabs, and neither the author nor an Admin", async () => {
    const id = await say("Written by the Admin");
    const [first, second, author] = await Promise.all([
      connectRealtime(app, bob),
      connectRealtime(app, bob),
      connectRealtime(app, admin),
    ]);
    try {
      await save(bob, id);
      await save(bob, id);
      await bob.delete(`/api/later/${id}`);
      await bob.delete(`/api/later/${id}`);
      for (const tab of [first, second]) {
        await waitForRealtimeEvent(tab, "later.updated", (event) => !event.payload.saved);
      }
      // The author's own change comes after Bob's would have.
      const own = await say("Mine");
      await save(admin, own);
      await waitForRealtimeEvent(author, "later.updated");
      expect(realtimeEventsOfType(author, "later.updated").map(({ payload }) => payload)).toEqual([
        { messageId: own, saved: true, ...plain },
      ]);
      for (const tab of [first, second]) {
        expect(realtimeEventsOfType(tab, "later.updated").map(({ payload }) => payload)).toEqual([
          { messageId: id, saved: true, ...plain },
          { messageId: id, saved: false, ...plain },
        ]);
      }
      // Nothing the author can read says that it was on a list.
      const seen = await admin.get(`/api/conversations/${channelId}/messages`);
      expect(seen.bodyText).not.toMatch(/later|savedAt/i);
    } finally {
      for (const tab of [first, second, author]) {
        tab.close();
      }
    }
  });
});
