import { describe, expect, it } from "vitest";

import {
  addReaction,
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  postGroupMessage,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  tinyPngBytes,
  uniqueChannelSlug,
  uploadPendingAttachment,
  waitForRealtimeEvent,
  waitForSessionRevoked,
  type AppWebSocket,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
} from "../harness";
import type {
  AuthSessionResponse,
  ConversationListResponse,
  MentionListResponse,
  SearchResponse,
  SendDirectMessageResponse,
} from "../../src/shared/api";

/**
 * Security audit PoCs for the authorization and data-isolation surface:
 * every Conversation-, Message-, Thread-, Pin-, Reaction-, and Attachment-ID
 * route is replayed by an outsider, a non-member Admin, a removed member, and
 * a deactivated member against a private Channel and a DM; search and
 * Mentions are probed for leakage including FTS5 syntax injection; realtime
 * sockets of outsiders, removed members, and deactivated members are checked
 * for frames. Kept as regression tests.
 */

const ADMIN_INPUT = {
  workspaceName: "Authz Audit",
  email: "admin-authz@example.test",
  handle: "admin-authz",
  displayName: "Admin Authz",
  password: "correct-horse-battery",
} as const;

interface Actor {
  client: HttpClient;
  id: string;
  handle: string;
  email: string;
  password: string;
}

interface World {
  app: RunningApp;
  admin: Actor;
  alice: Actor;
  bob: Actor;
  eve: Actor;
  privateId: string;
  privateSlug: string;
  publicId: string;
  eveChannelId: string;
  dmId: string;
  rootId: string;
  replyId: string;
  dmMessageId: string;
  groupId: string;
  groupMessageId: string;
  groupAttachmentId: string;
  publicMessageId: string;
  attachmentId: string;
  dmAttachmentId: string;
}

async function withApp<T>(fn: (app: RunningApp) => Promise<T>): Promise<T> {
  const app = await startApp({
    env: {
      ADMIN_INVITE_RATE_LIMIT_MAX: "1000",
      INVITE_ACCEPT_RATE_LIMIT_MAX: "1000",
      SEARCH_RATE_LIMIT_MAX: "1000",
      CHANNEL_CREATE_RATE_LIMIT_MAX: "1000",
    },
  });
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

async function member(app: RunningApp, admin: HttpClient, handle: string): Promise<Actor> {
  const joined = await joinViaInvite(app, admin, { handle });
  return {
    client: joined.client,
    id: joined.response.json<AuthSessionResponse>().user.id,
    handle,
    email: joined.email,
    password: joined.password,
  };
}

async function buildWorld(app: RunningApp): Promise<World> {
  const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
  expect(setup.response.status).toBe(201);
  const admin: Actor = {
    client: setup.client,
    id: setup.response.json<AuthSessionResponse>().user.id,
    handle: ADMIN_INPUT.handle,
    email: ADMIN_INPUT.email,
    password: ADMIN_INPUT.password,
  };
  const alice = await member(app, admin.client, "alice-authz");
  const bob = await member(app, admin.client, "bob-authz");
  const eve = await member(app, admin.client, "eve-authz");

  const privateSlug = uniqueChannelSlug("secret");
  const privateChannel = await createChannel(alice.client, { slug: privateSlug, visibility: "private" });
  const privateId = privateChannel.channel.id;
  expect((await alice.client.post(`/api/channels/${privateId}/members`, { json: { userId: bob.id } })).status).toBe(200);

  const upload = await uploadPendingAttachment(alice.client, {
    filename: "secret-plan.png",
    contentType: "image/png",
    bytes: tinyPngBytes(),
  });
  const root = await sendMessage(alice.client, privateId, {
    body: "zebraquokka private launch plan",
    attachmentIds: [upload.attachment.id],
  });
  const reply = await sendReply(bob.client, privateId, root.message.id, {
    body: "zebraquokka reply cc @eve-authz @admin-authz",
  });
  await addReaction(alice.client, root.message.id, "👍");
  expect((await alice.client.post(`/api/conversations/${privateId}/pins`, { json: { messageId: root.message.id } })).status).toBe(201);

  const dmUpload = await uploadPendingAttachment(alice.client, {
    filename: "dm-secret.png",
    contentType: "image/png",
    bytes: tinyPngBytes(),
  });
  const dm = await sendDirectMessage(alice.client, bob.id, {
    body: "ocelotdm private note",
    attachmentIds: [dmUpload.attachment.id],
  });

  // Alice, bob, and carol share a group DM. Eve and the Admin are not in it.
  const carol = await member(app, admin.client, "carol-authz");
  const groupUpload = await uploadPendingAttachment(alice.client, {
    filename: "group-secret.png",
    contentType: "image/png",
    bytes: tinyPngBytes(),
  });
  const group = (
    await postGroupMessage(alice.client, [bob.id, carol.id], {
      body: "pangolingroup note cc @eve-authz @admin-authz",
      attachmentIds: [groupUpload.attachment.id],
    })
  ).json<SendDirectMessageResponse>();

  const publicChannel = await createChannel(alice.client, { slug: uniqueChannelSlug("open"), visibility: "public" });
  const publicMessage = await sendMessage(alice.client, publicChannel.channel.id, { body: "public note" });
  const eveChannel = await createChannel(eve.client, { slug: uniqueChannelSlug("eve"), visibility: "public" });

  return {
    app,
    admin,
    alice,
    bob,
    eve,
    privateId,
    privateSlug,
    publicId: publicChannel.channel.id,
    eveChannelId: eveChannel.channel.id,
    dmId: dm.conversation.id,
    rootId: root.message.id,
    replyId: reply.message.id,
    dmMessageId: dm.message.id,
    groupId: group.conversation.id,
    groupMessageId: group.message.id,
    groupAttachmentId: groupUpload.attachment.id,
    publicMessageId: publicMessage.message.id,
    attachmentId: upload.attachment.id,
    dmAttachmentId: dmAttachment(dm.message),
  };
}

function dmAttachment(message: { attachments: Array<{ id: string }> }): string {
  return message.attachments[0]!.id;
}

type Probe = { name: string; run: (client: HttpClient) => Promise<HttpResponse>; status: number; code: string };

/** Every Conversation-, Message-, Pin-, Reaction-, and Attachment-ID route against one private target. */
function conversationProbes(conversationId: string, rootId: string, attachmentId: string): Probe[] {
  const c = `/api/conversations/${encodeURIComponent(conversationId)}`;
  const notFound = { status: 404, code: "channel_not_found" };
  return [
    { name: "list messages", run: (h) => h.get(`${c}/messages`), ...notFound },
    { name: "list around", run: (h) => h.get(`${c}/messages?around=1`), ...notFound },
    { name: "send message", run: (h) => h.post(`${c}/messages`, { json: { body: "x", clientMessageId: crypto.randomUUID() } }), ...notFound },
    { name: "get thread", run: (h) => h.get(`${c}/threads/${rootId}`), ...notFound },
    { name: "send reply", run: (h) => h.post(`${c}/threads/${rootId}/replies`, { json: { body: "x", clientMessageId: crypto.randomUUID() } }), ...notFound },
    { name: "mark read", run: (h) => h.post(`${c}/read`, { json: {} }), ...notFound },
    { name: "mark thread read", run: (h) => h.post(`${c}/threads/${rootId}/read`, { json: {} }), ...notFound },
    { name: "notification preference", run: (h) => h.put(`${c}/notifications`, { json: { level: "muted" } }), ...notFound },
    { name: "list pins", run: (h) => h.get(`${c}/pins`), ...notFound },
    { name: "pin", run: (h) => h.post(`${c}/pins`, { json: { messageId: rootId } }), ...notFound },
    { name: "unpin", run: (h) => h.delete(`${c}/pins/${rootId}`), ...notFound },
    { name: "edit message", run: (h) => h.patch(`/api/messages/${rootId}`, { json: { body: "pwned" } }), status: 404, code: "message_not_found" },
    { name: "delete message", run: (h) => h.delete(`/api/messages/${rootId}`), status: 404, code: "message_not_found" },
    { name: "add reaction", run: (h) => h.post(`/api/messages/${rootId}/reactions`, { json: { emoji: "🎉" } }), status: 404, code: "message_not_found" },
    { name: "remove reaction", run: (h) => h.delete(`/api/messages/${rootId}/reactions/${encodeURIComponent("👍")}`), status: 404, code: "message_not_found" },
    { name: "save for later", run: (h) => h.put(`/api/later/${rootId}`, { json: {} }), status: 404, code: "message_not_found" },
    { name: "remove from later", run: (h) => h.delete(`/api/later/${rootId}`), status: 404, code: "message_not_found" },
    { name: "download attachment", run: (h) => h.get(`/api/attachments/${attachmentId}`), status: 404, code: "attachment_not_found" },
  ];
}

function channelProbes(channelId: string, targetUserId: string): Probe[] {
  const ch = `/api/channels/${channelId}`;
  const notFound = { status: 404, code: "channel_not_found" };
  return [
    { name: "list channel members", run: (h) => h.get(`${ch}/members`), ...notFound },
    { name: "add channel member", run: (h) => h.post(`${ch}/members`, { json: { userId: targetUserId } }), ...notFound },
    { name: "remove channel member", run: (h) => h.delete(`${ch}/members/${targetUserId}`), ...notFound },
    { name: "set topic", run: (h) => h.patch(`${ch}/topic`, { json: { topic: "pwned" } }), ...notFound },
    { name: "join private", run: (h) => h.post(`${ch}/join`), ...notFound },
    { name: "leave private", run: (h) => h.post(`${ch}/leave`), ...notFound },
  ];
}

async function expectProbes(actorName: string, client: HttpClient, probes: Probe[]): Promise<void> {
  for (const probe of probes) {
    const response = await probe.run(client);
    expect(
      { probe: `${actorName}: ${probe.name}`, status: response.status, code: (response.json<{ error?: { code?: string } }>().error?.code) },
    ).toEqual({ probe: `${actorName}: ${probe.name}`, status: probe.status, code: probe.code });
  }
}

function mentionsAny(socket: AppWebSocket, needles: readonly string[]): string[] {
  return socket.messages
    .map((message) => JSON.stringify(message))
    .filter((raw) => needles.some((needle) => raw.includes(needle)));
}

async function settle(ms = 400): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("security audit: authorization and data isolation", () => {
  it("rejects every ID-bearing route for outsiders and non-member Admins on a private Channel and a DM", async () => {
    await withApp(async (app) => {
      const w = await buildWorld(app);
      const privateProbes = [
        ...conversationProbes(w.privateId, w.rootId, w.attachmentId),
        ...channelProbes(w.privateId, w.bob.id),
      ];
      const dmProbes = conversationProbes(w.dmId, w.dmMessageId, w.dmAttachmentId);
      const groupProbes = conversationProbes(w.groupId, w.groupMessageId, w.groupAttachmentId);
      for (const [name, actor] of [["eve (outsider)", w.eve], ["admin (non-member)", w.admin]] as const) {
        await expectProbes(name, actor.client, privateProbes);
        await expectProbes(name, actor.client, dmProbes);
        await expectProbes(name, actor.client, groupProbes);
      }

      // Probing a real private Message ID and a made-up ID returns byte-identical bodies.
      const real = await w.eve.client.patch(`/api/messages/${w.rootId}`, { json: { body: "x" } });
      const fake = await w.eve.client.patch(`/api/messages/msg_doesnotexist`, { json: { body: "x" } });
      expect(real.bodyText).toBe(fake.bodyText);
      const realAtt = await w.eve.client.get(`/api/attachments/${w.attachmentId}`);
      const fakeAtt = await w.eve.client.get(`/api/attachments/att_doesnotexist`);
      expect(realAtt.bodyText).toBe(fakeAtt.bodyText);

      const realLater = await w.eve.client.put(`/api/later/${w.rootId}`, { json: {} });
      const fakeLater = await w.eve.client.put(`/api/later/msg_doesnotexist`, { json: {} });
      expect(realLater.bodyText).toBe(fakeLater.bodyText);

      // Nobody outside sees a private Thread in their Threads view, the Admin included.
      for (const { client } of [w.eve, w.admin]) {
        const threads = await client.get("/api/threads");
        expect(threads.status).toBe(200);
        for (const id of [w.rootId, w.dmMessageId, w.groupMessageId]) {
          expect(threads.bodyText).not.toContain(id);
        }
      }

      // Cross-Conversation IDOR: a private Message ID routed through a Channel eve owns.
      const own = `/api/conversations/${w.eveChannelId}`;
      const cross: Probe[] = [
        { name: "thread via own channel", run: (h) => h.get(`${own}/threads/${w.rootId}`), status: 404, code: "thread_not_found" },
        { name: "reply via own channel", run: (h) => h.post(`${own}/threads/${w.rootId}/replies`, { json: { body: "x", clientMessageId: crypto.randomUUID() } }), status: 404, code: "thread_not_found" },
        { name: "thread read via own channel", run: (h) => h.post(`${own}/threads/${w.rootId}/read`, { json: {} }), status: 404, code: "thread_not_found" },
        { name: "pin via own channel", run: (h) => h.post(`${own}/pins`, { json: { messageId: w.rootId } }), status: 404, code: "message_not_found" },
        { name: "unpin via own channel", run: (h) => h.delete(`${own}/pins/${w.rootId}`), status: 404, code: "message_not_found" },
      ];
      await expectProbes("eve (cross-conversation)", w.eve.client, cross);

      // Eve cannot claim another User's pending Attachment.
      const pending = await uploadPendingAttachment(w.alice.client, { filename: "a.png", contentType: "image/png", bytes: tinyPngBytes() });
      const claim = await w.eve.client.post(`${own}/messages`, { json: { body: "x", clientMessageId: crypto.randomUUID(), attachmentIds: [pending.attachment.id] } });
      expect(claim.status).toBe(422);

      // A DM send to bob from eve opens a new eve-bob DM, never the alice-bob DM.
      const eveDm = await sendDirectMessage(w.eve.client, w.bob.id, { body: "hi bob" });
      expect(eveDm.conversation.id).not.toBe(w.dmId);

      // Nothing private reached eve's state, and the private state is untouched.
      const sidebar = (await w.eve.client.get("/api/conversations")).json<ConversationListResponse>();
      expect(sidebar.conversations.map((entry) => entry.id)).not.toContain(w.privateId);
      expect(sidebar.conversations.map((entry) => entry.id)).not.toContain(w.dmId);
      expect(sidebar.conversations.map((entry) => entry.id)).not.toContain(w.groupId);
      const directory = (await w.eve.client.get("/api/channels")).json<{ channels: Array<{ id: string }> }>();
      expect(directory.channels.map((entry) => entry.id)).not.toContain(w.privateId);
      const thread = (await w.alice.client.get(`/api/conversations/${w.privateId}/threads/${w.rootId}`)).json<{
        root: { body: string; reactions: Array<{ emoji: string; count: number }> };
      }>();
      expect(thread.root.body).toBe("zebraquokka private launch plan");
      expect(thread.root.reactions).toEqual([expect.objectContaining({ emoji: "👍", count: 1 })]);
      const pins = (await w.alice.client.get(`/api/conversations/${w.privateId}/pins`)).json<{ pins: unknown[] }>();
      expect(pins.pins).toHaveLength(1);
    });
  }, 120_000);

  it("limits edit and delete to the author, with Admin moderation only in public Channels", async () => {
    await withApp(async (app) => {
      const w = await buildWorld(app);
      expect((await w.bob.client.patch(`/api/messages/${w.rootId}`, { json: { body: "bob edits" } })).status).toBe(403);
      expect((await w.bob.client.delete(`/api/messages/${w.rootId}`)).status).toBe(403);
      expect((await w.alice.client.patch(`/api/messages/${w.replyId}`, { json: { body: "alice edits" } })).status).toBe(403);
      // Removing a Reaction removes only your own tuple.
      const removal = await w.bob.client.delete(`/api/messages/${w.rootId}/reactions/${encodeURIComponent("👍")}`);
      expect(removal.status).toBe(200);
      const after = removal.json<{ message: { reactions: Array<{ count: number }> } }>();
      expect(after.message.reactions[0]!.count).toBe(1);
      // Admin: may delete in a public Channel they never joined, not in a DM.
      expect((await w.admin.client.delete(`/api/messages/${w.publicMessageId}`)).status).toBe(200);
      expect((await w.admin.client.delete(`/api/messages/${w.dmMessageId}`)).status).toBe(404);
      // Admin added to the private Channel still cannot delete others' Messages there.
      expect((await w.alice.client.post(`/api/channels/${w.privateId}/members`, { json: { userId: w.admin.id } })).status).toBe(200);
      expect((await w.admin.client.delete(`/api/messages/${w.rootId}`)).status).toBe(403);
      // Non-admin cannot reach admin routes.
      for (const response of [
        await w.eve.client.get("/api/admin/members"),
        await w.eve.client.patch(`/api/admin/members/${w.bob.id}`, { json: { status: "deactivated" } }),
        await w.eve.client.post(`/api/admin/members/${w.bob.id}/password-resets`, { json: {} }),
        await w.eve.client.get("/api/admin/invites"),
        await w.eve.client.post("/api/admin/invites", { json: { email: "x@example.test" } }),
        await w.eve.client.patch("/api/workspace", { json: { name: "pwned" } }),
        await w.eve.client.patch(`/api/channels/${(await w.eve.client.get("/api/channels")).json<{ channels: Array<{ id: string; isGeneral: boolean }> }>().channels.find((c) => c.isGeneral)!.id}/topic`, { json: { topic: "pwned" } }),
      ]) {
        expect(response.status).toBe(403);
      }
    });
  }, 120_000);

  it("keeps private Channel and DM content out of search and Mentions, including FTS5 syntax injection", async () => {
    await withApp(async (app) => {
      const w = await buildWorld(app);
      const search = async (client: HttpClient, q: string) => {
        const response = await client.get(`/api/search?q=${encodeURIComponent(q)}`);
        return response;
      };
      // Positive control: the insider finds it.
      const insider = (await search(w.bob.client, "zebraquokka")).json<SearchResponse>();
      expect(insider.results.map((r) => r.messageId)).toContain(w.rootId);

      const privateIds = new Set([w.privateId, w.dmId, w.groupId]);
      const payloads = [
        "zebraquokka",
        "ocelotdm",
        "pangolingroup",
        `in:#${w.privateSlug}`,
        `in:#${w.privateSlug} zebraquokka`,
        "from:@alice-authz zebraquokka",
        "from:@alice-authz",
        "has:attachment",
        "zebra",
        `zebraquokka OR conversation_id:${w.privateId}`,
        `conversation_id:${w.privateId}`,
        `message_id:${w.rootId}`,
        `${w.rootId}`,
        `${w.privateId}`,
        '"zebraquokka" OR "public"',
        "NEAR(zebraquokka launch)",
        "body:zebraquokka",
        "{body attachment_names}:zebraquokka",
        "^zebraquokka",
        'zebraquokka"*',
        '" OR 1=1 --',
        "'); DROP TABLE messages; --",
        "zebra\u0000quokka",
        "*",
        "secret-plan.png",
      ];
      for (const q of payloads) {
        for (const actor of [w.eve, w.admin]) {
          const response = await search(actor.client, q);
          expect({ q, status: response.status }).toEqual({ q, status: 200 });
          const body = response.json<SearchResponse>();
          for (const result of body.results) {
            expect(privateIds.has(result.conversation.id), `${q} leaked ${result.messageId}`).toBe(false);
            expect(privateIds.has(result.message.conversationId), `${q} leaked ${result.messageId}`).toBe(false);
          }
        }
      }

      // Bob's Reply mentions @eve-authz and @admin-authz, neither of whom can see it.
      for (const actor of [w.eve, w.admin]) {
        const mentions = (await actor.client.get("/api/mentions")).json<MentionListResponse>();
        expect(mentions.mentions.map((m) => m.messageId)).not.toContain(w.replyId);
        expect(mentions.mentions.map((m) => m.messageId)).not.toContain(w.groupMessageId);
      }

      // After removal, the removed member loses search, Mentions, attachment, and edit access.
      const mention = await sendMessage(w.alice.client, w.privateId, { body: "ping @bob-authz zebraquokka" });
      expect((await w.bob.client.get("/api/mentions")).json<MentionListResponse>().mentions.map((m) => m.messageId)).toContain(mention.message.id);
      expect((await w.alice.client.delete(`/api/channels/${w.privateId}/members/${w.bob.id}`)).status).toBe(200);
      expect((await search(w.bob.client, "zebraquokka")).json<SearchResponse>().results).toEqual([]);
      expect((await w.bob.client.get("/api/mentions")).json<MentionListResponse>().mentions.map((m) => m.messageId)).not.toContain(mention.message.id);
      expect((await w.bob.client.get(`/api/attachments/${w.attachmentId}`)).status).toBe(404);
      expect((await w.bob.client.patch(`/api/messages/${w.replyId}`, { json: { body: "edit after removal" } })).status).toBe(404);
      expect((await w.bob.client.delete(`/api/messages/${w.replyId}`)).status).toBe(404);
      const bobSidebar = (await w.bob.client.get("/api/conversations")).json<ConversationListResponse>();
      expect(bobSidebar.conversations.map((entry) => entry.id)).not.toContain(w.privateId);
    });
  }, 120_000);

  it("delivers no realtime frame to outsiders, removed members, or deactivated members", async () => {
    await withApp(async (app) => {
      const w = await buildWorld(app);
      const bobSocket = await connectRealtime(app, w.bob.client);
      const eveSocket = await connectRealtime(app, w.eve.client);
      const adminSocket = await connectRealtime(app, w.admin.client);
      const needles = [w.privateId, w.dmId, w.rootId, w.replyId, w.dmMessageId, w.groupId, "zebraquokka", "ocelotdm", "pangolingroup"];

      const sent = await sendMessage(w.alice.client, w.privateId, { body: "zebraquokka realtime @eve-authz @bob-authz" });
      await waitForRealtimeEvent(bobSocket, "message.created", (e) => e.payload.message.id === sent.message.id);
      await w.alice.client.patch(`/api/messages/${sent.message.id}`, { json: { body: "zebraquokka edited @admin-authz" } });
      await waitForRealtimeEvent(bobSocket, "message.updated", (e) => e.payload.message.id === sent.message.id);
      await addReaction(w.alice.client, sent.message.id, "🎉");
      await waitForRealtimeEvent(bobSocket, "reaction.updated", (e) => e.payload.messageId === sent.message.id);
      await w.alice.client.post(`/api/conversations/${w.privateId}/pins`, { json: { messageId: sent.message.id } });
      await waitForRealtimeEvent(bobSocket, "pin.updated", (e) => e.payload.messageId === sent.message.id);
      await w.alice.client.patch(`/api/channels/${w.privateId}/topic`, { json: { topic: "zebraquokka topic" } });
      await waitForRealtimeEvent(bobSocket, "conversation.updated", (e) => e.payload.conversation?.channel?.topic === "zebraquokka topic");
      await sendReply(w.alice.client, w.privateId, sent.message.id, { body: "zebraquokka reply" });
      await waitForRealtimeEvent(bobSocket, "message.created", (e) => e.payload.rootMessageId === sent.message.id);
      const dm = await sendDirectMessage(w.alice.client, w.bob.id, { body: "ocelotdm realtime" });
      await waitForRealtimeEvent(bobSocket, "message.created", (e) => e.payload.message.id === dm.message.id);
      const group = await sendMessage(w.alice.client, w.groupId, { body: "pangolingroup realtime @eve-authz" });
      await waitForRealtimeEvent(bobSocket, "message.created", (e) => e.payload.message.id === group.message.id);
      await w.alice.client.delete(`/api/messages/${sent.message.id}`);
      await waitForRealtimeEvent(bobSocket, "message.deleted", (e) => e.payload.message.id === sent.message.id);
      await settle();
      // Sanity: the outsider sockets are live and receiving Workspace-wide frames.
      expect(eveSocket.messages.length).toBeGreaterThan(0);
      expect(adminSocket.messages.length).toBeGreaterThan(0);
      expect(mentionsAny(eveSocket, [...needles, sent.message.id])).toEqual([]);
      expect(mentionsAny(adminSocket, [...needles, sent.message.id])).toEqual([]);

      // Removed mid-session: the removal frame arrives, later content does not.
      expect((await w.alice.client.delete(`/api/channels/${w.privateId}/members/${w.bob.id}`)).status).toBe(200);
      await waitForRealtimeEvent(bobSocket, "conversation.updated", (e) => e.payload.conversationId === w.privateId && e.payload.removed);
      const before = bobSocket.messages.length;
      const afterRemoval = await sendMessage(w.alice.client, w.privateId, { body: "zebraquokka after removal" });
      await sendMessage(w.alice.client, w.publicId, { body: "public sentinel" });
      await settle();
      expect(mentionsAny({ messages: bobSocket.messages.slice(before) } as AppWebSocket, [afterRemoval.message.id, "after removal"])).toEqual([]);

      // Deactivated with a socket open: revoked, then silent; HTTP is 401.
      expect((await w.alice.client.post(`/api/channels/${w.privateId}/members`, { json: { userId: w.bob.id } })).status).toBe(200);
      expect((await w.admin.client.patch(`/api/admin/members/${w.bob.id}`, { json: { status: "deactivated" } })).status).toBe(200);
      await waitForSessionRevoked(bobSocket);
      const revokedAt = bobSocket.messages.length;
      const afterDeactivation = await sendMessage(w.alice.client, w.privateId, { body: "zebraquokka after deactivation" });
      await sendDirectMessage(w.alice.client, w.bob.id, { body: "ocelotdm after deactivation" }).catch(() => null);
      await settle();
      expect(bobSocket.messages.slice(revokedAt)).toEqual([]);
      expect(mentionsAny(eveSocket, [afterDeactivation.message.id])).toEqual([]);
      expect((await w.bob.client.get(`/api/conversations/${w.privateId}/messages`)).status).toBe(401);
      expect((await w.bob.client.post(`/api/conversations/${w.privateId}/messages`, { json: { body: "x", clientMessageId: crypto.randomUUID() } })).status).toBe(401);
      await Promise.all([eveSocket.close(), adminSocket.close()]);
    });
  }, 120_000);

  it("accepted limitation (SECURITY.md): Channel creation answers slug_taken for an existing private Channel slug", async () => {
    await withApp(async (app) => {
      const w = await buildWorld(app);
      const taken = await w.eve.client.post("/api/channels", { json: { slug: w.privateSlug, visibility: "public" } });
      const free = await w.eve.client.post("/api/channels", { json: { slug: uniqueChannelSlug("free"), visibility: "public" } });
      console.log(`[slug-oracle] private slug -> ${taken.status} ${taken.bodyText}; unused slug -> ${free.status}`);
      expect(taken.status).toBe(409);
      expect(taken.json<{ error: { code: string } }>().error.code).toBe("slug_taken");
      expect(free.status).toBe(201);
    });
  }, 120_000);

  it("deactivation removes private Channel seats; reactivation restores #general and public Channels, and DM history stays readable", async () => {
    await withApp(async (app) => {
      const w = await buildWorld(app);
      expect((await w.bob.client.post(`/api/channels/${w.publicId}/join`)).status).toBe(200);
      // A live Reply Mention pins bob's Thread participant row (Migration 21); deactivation must still go through.
      const ping = await sendReply(w.alice.client, w.privateId, w.rootId, { body: "zebraquokka ping @bob-authz" });
      expect((await w.admin.client.patch(`/api/admin/members/${w.bob.id}`, { json: { status: "deactivated" } })).status).toBe(200);
      expect((await w.admin.client.patch(`/api/admin/members/${w.bob.id}`, { json: { status: "active" } })).status).toBe(200);

      const members = (await w.alice.client.get(`/api/channels/${w.privateId}/members`)).json<{ members: Array<{ id: string }> }>();
      expect(members.members.map((m) => m.id)).not.toContain(w.bob.id);

      const login = await app.client().post("/api/auth/login", { json: { email: w.bob.email, password: w.bob.password } });
      expect(login.status).toBe(200);
      const bob = app.client();
      bob.jar.store(login.setCookies);
      const sidebar = (await bob.get("/api/conversations")).json<ConversationListResponse>().conversations.map((entry) => entry.id);
      expect(sidebar).toEqual(expect.arrayContaining([w.publicId, w.dmId]));
      expect(sidebar).not.toContain(w.privateId);
      expect((await bob.get(`/api/conversations/${w.privateId}/messages`)).status).toBe(404);
      expect((await bob.get("/api/mentions")).json<MentionListResponse>().mentions.map((m) => m.messageId)).not.toContain(ping.message.id);
      expect((await bob.get(`/api/conversations/${w.dmId}/messages`)).bodyText).toContain("ocelotdm private note");

      // A member of the private Channel can add bob back.
      expect((await w.alice.client.post(`/api/channels/${w.privateId}/members`, { json: { userId: w.bob.id } })).status).toBe(200);
      expect((await bob.get("/api/conversations")).json<ConversationListResponse>().conversations.map((entry) => entry.id)).toContain(w.privateId);
    });
  }, 120_000);
});
