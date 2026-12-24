import { afterEach, describe, expect, it } from "vitest";

import type { AuthSessionResponse, ConversationListResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  realtimeEventsOfType,
  sendDirectMessage,
  startApp,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
} from "../harness";

let running: RunningApp | null = null;
afterEach(async () => {
  await running?.stop();
  running = null;
});

const put = (client: HttpClient, id: string, json: object) =>
  client.put(`/api/conversations/${id}/favorite`, { json });
const favoritesOf = async (client: HttpClient) =>
  (await client.get("/api/conversations"))
    .json<ConversationListResponse>()
    .conversations.filter(({ favoritedAt }) => favoritedAt !== null)
    .map(({ id }) => id);

describe("Favorites", () => {
  it("are the Member's own, on all their devices, and only for what they can open", async () => {
    const app = (running = await startApp());
    const setup = await completeFirstRunSetup(app);
    const admin = setup.client;
    const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
    const joined = await joinViaInvite(app, admin, { handle: "bob", email: "bob@example.test" });
    const [bob, bobId] = [joined.client, joined.response.json<AuthSessionResponse>().user.id];
    const { conversation: dm } = await sendDirectMessage(admin, bobId, { body: "Hi" });
    const secret = (await createChannel(admin, { slug: "secret", visibility: "private" })).channel.id;
    const [own, other] = [await connectRealtime(app, bob), await connectRealtime(app, admin)];

    const first = await put(bob, generalId, { favorite: true });
    expect(first.status).toBe(200);
    const { favoritedAt } = first.json<{ favoritedAt: string }>();
    await waitForRealtimeEvent(own, "favorite.updated", ({ payload }) =>
      payload.conversationId === generalId && payload.favoritedAt === favoritedAt);
    expect((await put(bob, dm.id, { favorite: true })).status).toBe(200);
    // Again changes nothing, so it keeps its place.
    expect((await put(bob, generalId, { favorite: true })).json()).toEqual({ conversationId: generalId, favoritedAt });
    expect((await favoritesOf(bob)).sort()).toEqual([generalId, dm.id].sort());
    expect(await favoritesOf(admin)).toEqual([]);

    // A private Channel answers like one that isn't there.
    const [hidden, unknown] = [await put(bob, secret, { favorite: true }), await put(bob, "cnv_none", { favorite: true })];
    expect([hidden.status, hidden.bodyText]).toEqual([unknown.status, unknown.bodyText]);
    expect(hidden.status).toBe(404);
    for (const json of [{}, { favorite: "yes" }, { favorite: true, level: "all" }]) {
      expect((await put(bob, generalId, json)).status).toBe(422);
    }

    // Losing access hides it, and coming back shows it again.
    const member = `/api/channels/${secret}/members`;
    expect((await admin.post(member, { json: { userId: bobId } })).ok).toBe(true);
    expect((await put(bob, secret, { favorite: true })).status).toBe(200);
    expect((await admin.delete(`${member}/${bobId}`)).status).toBe(200);
    expect(await favoritesOf(bob)).not.toContain(secret);
    expect((await put(bob, secret, { favorite: false })).status).toBe(404);
    expect((await admin.post(member, { json: { userId: bobId } })).ok).toBe(true);
    expect(await favoritesOf(bob)).toContain(secret);

    expect((await put(bob, generalId, { favorite: false })).json()).toEqual({ conversationId: generalId, favoritedAt: null });
    expect(await favoritesOf(bob)).not.toContain(generalId);
    expect(realtimeEventsOfType(other, "favorite.updated")).toEqual([]);
    own.close();
    other.close();
  });
});
