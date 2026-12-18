import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type {
  AuthSessionResponse,
  ConversationListResponse,
  ConversationSummary,
  NotificationPreferenceLevel,
} from "../../src/shared/api";
import {
  assertConversationSummary,
  assertNotificationPreferenceResponse,
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  realtimeEventsOfType,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  waitForRealtimeEvent,
  type AppWebSocket,
  type HttpClient,
  type RunningApp,
} from "../harness";

const ADMIN_INPUT = {
  workspaceName: "Notifications Integration Workspace",
  email: "admin-notif@example.test",
  handle: "admin-notif",
  displayName: "Admin Notif",
  password: "correct-horse-battery",
} as const;

async function withApp<T>(fn: (app: RunningApp) => Promise<T>): Promise<T> {
  const app = await startApp();
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

async function listConversations(client: HttpClient): Promise<ConversationSummary[]> {
  const response = await client.get("/api/conversations");
  expect(response.status).toBe(200);
  const body = response.json<ConversationListResponse>();
  return body.conversations.map((entry) => assertConversationSummary(response, entry));
}

async function setNotificationPreference(
  client: HttpClient,
  conversationId: string,
  level: NotificationPreferenceLevel,
) {
  return client.put(`/api/conversations/${conversationId}/notifications`, {
    json: { level },
  });
}

describe("Conversation Notification preferences (live workerd)", () => {
  it("defaults Channels to 'mentions' and DMs to 'all', persists per-Member overrides, and validates inputs", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      expect(setup.response.status).toBe(201);
      const adminSession = setup.response.json<AuthSessionResponse>();
      const bob = await joinViaInvite(app, setup.client, {
        email: "bob-notif@example.test",
        handle: "bob-notif",
        displayName: "Bob Notif",
        password: uniquePassword("bob-notif"),
      });
      const bobSession = bob.response.json<AuthSessionResponse>();

      const room = await createChannel(setup.client, {
        slug: "noisy-room",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const dm = await sendDirectMessage(setup.client, bobSession.user.id, {
        body: "Hello Bob!",
      });
      expect(dm.conversation.notificationPreference).toBe("all");

      // Defaults: Channels -> "mentions", DMs -> "all".
      const adminInitial = await listConversations(setup.client);
      expect(
        adminInitial.find((c) => c.id === adminSession.generalChannel.id)?.notificationPreference,
      ).toBe("mentions");
      expect(adminInitial.find((c) => c.id === room.channel.id)?.notificationPreference).toBe(
        "mentions",
      );
      expect(adminInitial.find((c) => c.id === dm.conversation.id)?.notificationPreference).toBe(
        "all",
      );

      const bobInitial = await listConversations(bob.client);
      expect(bobInitial.find((c) => c.id === room.channel.id)?.notificationPreference).toBe(
        "mentions",
      );
      expect(bobInitial.find((c) => c.id === dm.conversation.id)?.notificationPreference).toBe(
        "all",
      );

      // Admin mutes noisy-room and switches #general to "all", and mutes the DM.
      const muteRoomRes = await setNotificationPreference(setup.client, room.channel.id, "muted");
      expect(muteRoomRes.status).toBe(200);
      expect(assertNotificationPreferenceResponse(muteRoomRes, muteRoomRes.json())).toEqual({
        conversationId: room.channel.id,
        level: "muted",
      });

      const allGeneralRes = await setNotificationPreference(
        setup.client,
        adminSession.generalChannel.id,
        "all",
      );
      expect(allGeneralRes.status).toBe(200);
      expect(assertNotificationPreferenceResponse(allGeneralRes, allGeneralRes.json())).toEqual({
        conversationId: adminSession.generalChannel.id,
        level: "all",
      });

      const muteDmRes = await setNotificationPreference(setup.client, dm.conversation.id, "muted");
      expect(muteDmRes.status).toBe(200);
      expect(assertNotificationPreferenceResponse(muteDmRes, muteDmRes.json())).toEqual({
        conversationId: dm.conversation.id,
        level: "muted",
      });

      // Preferences are strictly per-Member: Admin's changes do not alter Bob's defaults.
      const adminUpdated = await listConversations(setup.client);
      expect(
        adminUpdated.find((c) => c.id === adminSession.generalChannel.id)?.notificationPreference,
      ).toBe("all");
      expect(adminUpdated.find((c) => c.id === room.channel.id)?.notificationPreference).toBe(
        "muted",
      );
      expect(adminUpdated.find((c) => c.id === dm.conversation.id)?.notificationPreference).toBe(
        "muted",
      );

      const bobUnchanged = await listConversations(bob.client);
      expect(bobUnchanged.find((c) => c.id === room.channel.id)?.notificationPreference).toBe(
        "mentions",
      );
      expect(bobUnchanged.find((c) => c.id === dm.conversation.id)?.notificationPreference).toBe(
        "all",
      );

      // Updating back to "mentions" overwrites the stored row cleanly.
      const backToMentions = await setNotificationPreference(
        setup.client,
        room.channel.id,
        "mentions",
      );
      expect(backToMentions.status).toBe(200);
      const adminReverted = await listConversations(setup.client);
      expect(adminReverted.find((c) => c.id === room.channel.id)?.notificationPreference).toBe(
        "mentions",
      );

      // Validation: invalid levels, missing level, extra fields, and bad JSON return 422/400.
      const invalidLevel = await setup.client.put(
        `/api/conversations/${room.channel.id}/notifications`,
        { json: { level: "loud" } },
      );
      expect(invalidLevel.status).toBe(422);
      expect(invalidLevel.json<{ error: { code: string; fields?: Record<string, string> } }>().error.code).toBe(
        "validation_failed",
      );

      const extraField = await setup.client.put(
        `/api/conversations/${room.channel.id}/notifications`,
        { json: { level: "muted", userId: bobSession.user.id } },
      );
      expect(extraField.status).toBe(422);

      // CSRF: cross-origin PUT is rejected.
      const crossOrigin = await setup.client.put(
        `/api/conversations/${room.channel.id}/notifications`,
        {
          json: { level: "muted" },
          headers: { origin: "https://evil.example" },
        },
      );
      expect(crossOrigin.status).toBe(403);
    });
  });

  it("enforces ADR-0003 Conversation access inside the DO transaction (including no Admin override)", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      expect(setup.response.status).toBe(201);
      const bob = await joinViaInvite(app, setup.client, {
        email: "bob-acl@example.test",
        handle: "bob-acl",
        displayName: "Bob ACL",
        password: uniquePassword("bob-acl"),
      });
      const carol = await joinViaInvite(app, setup.client, {
        email: "carol-acl@example.test",
        handle: "carol-acl",
        displayName: "Carol ACL",
        password: uniquePassword("carol-acl"),
      });
      const carolId = carol.response.json<AuthSessionResponse>().user.id;

      // Public Channel Bob has not joined -> 403 channel_member_required.
      const publicRoom = await createChannel(setup.client, {
        slug: "unjoined-public",
        visibility: "public",
      });
      const unjoinedRes = await setNotificationPreference(bob.client, publicRoom.channel.id, "muted");
      expect(unjoinedRes.status).toBe(403);
      expect(unjoinedRes.json<{ error: { code: string } }>().error.code).toBe(
        "channel_member_required",
      );

      // Private Channel created by Bob (Admin is NOT a member) -> 404 conversation_not_found even for Admin.
      const secretRoom = await createChannel(bob.client, {
        slug: "bob-secret",
        visibility: "private",
      });
      const adminOnPrivate = await setNotificationPreference(
        setup.client,
        secretRoom.channel.id,
        "muted",
      );
      expect(adminOnPrivate.status).toBe(404);
      expect(adminOnPrivate.json<{ error: { code: string } }>().error.code).toBe(
        "channel_not_found",
      );

      // DM between Bob and Carol -> 404 channel_not_found for Admin (ADR-0003).
      const bobCarolDm = await sendDirectMessage(bob.client, carolId, { body: "Private DM" });
      const adminOnDm = await setNotificationPreference(
        setup.client,
        bobCarolDm.conversation.id,
        "muted",
      );
      expect(adminOnDm.status).toBe(404);
      expect(adminOnDm.json<{ error: { code: string } }>().error.code).toBe(
        "channel_not_found",
      );

      // Unknown Conversation ID -> 404 channel_not_found.
      const unknownRes = await setNotificationPreference(setup.client, "cnv_does_not_exist", "muted");
      expect(unknownRes.status).toBe(404);

      // Unauthenticated request -> 401.
      const anon = app.client();
      const anonRes = await setNotificationPreference(anon, publicRoom.channel.id, "muted");
      expect(anonRes.status).toBe(401);
    });
  });

  it("broadcasts notification-preference.updated strictly to all open tabs of the acting Member", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      expect(setup.response.status).toBe(201);
      const bob = await joinViaInvite(app, setup.client, {
        email: "bob-rt-pref@example.test",
        handle: "bob-rt-pref",
        displayName: "Bob RT Pref",
        password: uniquePassword("bob-rt-pref"),
      });

      const room = await createChannel(setup.client, {
        slug: "sync-pref-room",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const sockets: AppWebSocket[] = [];
      try {
        const bobTab1 = await connectRealtime(app, bob.client);
        const bobTab2 = await connectRealtime(app, bob.client);
        const adminTab = await connectRealtime(app, setup.client);
        sockets.push(bobTab1, bobTab2, adminTab);

        const res = await setNotificationPreference(bob.client, room.channel.id, "muted");
        expect(res.status).toBe(200);

        const [ev1, ev2] = await Promise.all([
          waitForRealtimeEvent(
            bobTab1,
            "notification-preference.updated",
            (event) => event.payload.conversationId === room.channel.id,
          ),
          waitForRealtimeEvent(
            bobTab2,
            "notification-preference.updated",
            (event) => event.payload.conversationId === room.channel.id,
          ),
        ]);
        expect(ev1.payload).toEqual({ conversationId: room.channel.id, level: "muted" });
        expect(ev2.payload).toEqual({ conversationId: room.channel.id, level: "muted" });

        // Admin updates #general to prove Admin's socket is alive and Bob's earlier
        // preference event was never delivered to Admin.
        const adminRes = await setNotificationPreference(setup.client, room.channel.id, "all");
        expect(adminRes.status).toBe(200);
        const adminEv = await waitForRealtimeEvent(
          adminTab,
          "notification-preference.updated",
          (event) => event.payload.conversationId === room.channel.id,
        );
        expect(adminEv.payload).toEqual({ conversationId: room.channel.id, level: "all" });

        // Admin received ONLY their own "all" event, never Bob's "muted" event.
        expect(
          realtimeEventsOfType(adminTab, "notification-preference.updated").map((e) => e.payload),
        ).toEqual([{ conversationId: room.channel.id, level: "all" }]);
        // Bob received ONLY his own "muted" event, never Admin's "all" event.
        expect(
          realtimeEventsOfType(bobTab1, "notification-preference.updated").map((e) => e.payload),
        ).toEqual([{ conversationId: room.channel.id, level: "muted" }]);
      } finally {
        for (const ws of sockets) {
          ws.close();
        }
      }
    });
  });

  it("persists Notification preferences across a full workerd restart", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-notif-restart-"));
    try {
      let roomId = "";
      let dmId = "";

      const app1 = await startApp({ dataDir });
      try {
        const setup = await completeFirstRunSetup(app1, ADMIN_INPUT);
        expect(setup.response.status).toBe(201);
        const bob = await joinViaInvite(app1, setup.client, {
          email: "bob-restart@example.test",
          handle: "bob-restart",
          displayName: "Bob Restart",
          password: uniquePassword("bob-restart"),
        });
        const bobId = bob.response.json<AuthSessionResponse>().user.id;
        const room = await createChannel(setup.client, {
          slug: "restart-room",
          visibility: "public",
        });
        roomId = room.channel.id;
        const dm = await sendDirectMessage(setup.client, bobId, { body: "Persisted DM" });
        dmId = dm.conversation.id;

        expect((await setNotificationPreference(setup.client, roomId, "muted")).status).toBe(200);
        expect((await setNotificationPreference(setup.client, dmId, "mentions")).status).toBe(200);
      } finally {
        await app1.stop();
      }

      const app2 = await startApp({ dataDir });
      try {
        const adminClient = app2.client();
        const signInRes = await adminClient.post("/api/auth/login", {
          json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
        });
        expect(signInRes.status).toBe(200);

        const conversations = await listConversations(adminClient);
        expect(conversations.find((c) => c.id === roomId)?.notificationPreference).toBe("muted");
        expect(conversations.find((c) => c.id === dmId)?.notificationPreference).toBe("mentions");
      } finally {
        await app2.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("derives unreadThreadReplyCount for participated non-Mention Thread Replies across reload without double-counting Mentions", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      expect(setup.response.status).toBe(201);
      const bob = await joinViaInvite(app, setup.client, {
        email: "bob-thread-unread@example.test",
        handle: "bob-thread-unread",
        displayName: "Bob Thread Unread",
        password: uniquePassword("bob-thread-unread"),
      });
      const room = await createChannel(setup.client, {
        slug: "thread-unread-room",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      // 1. Bob starts a Thread (so Bob participates in it).
      const bobRoot = await sendMessage(bob.client, room.channel.id, {
        body: "Bob's thread root",
      });
      // Admin also starts a separate Thread Bob does NOT participate in.
      const adminRoot = await sendMessage(setup.client, room.channel.id, {
        body: "Admin's unparticipated root",
      });
      expect(
        (await bob.client.post(`/api/conversations/${room.channel.id}/read`, { json: {} })).status,
      ).toBe(200);

      // 2. Admin posts:
      // - 2 non-mention Replies in Bob's participated Thread
      // - 1 direct @mention Reply in Bob's participated Thread (must count ONLY in unreadMentionCount)
      // - 1 Reply in Bob's participated Thread that gets Tombstoned (must NOT count)
      // - 1 Reply in Admin's unparticipated Thread (must NOT count)
      await sendReply(setup.client, room.channel.id, bobRoot.message.id, {
        body: "First non-mention reply",
      });
      await sendReply(setup.client, room.channel.id, bobRoot.message.id, {
        body: "Second non-mention reply",
      });
      await sendReply(setup.client, room.channel.id, bobRoot.message.id, {
        body: "Direct mention @bob-thread-unread in thread",
      });
      const doomedReply = await sendReply(setup.client, room.channel.id, bobRoot.message.id, {
        body: "Soon to be deleted reply",
      });
      expect((await setup.client.delete(`/api/messages/${doomedReply.message.id}`)).status).toBe(
        200,
      );
      await sendReply(setup.client, room.channel.id, adminRoot.message.id, {
        body: "Reply in unparticipated thread",
      });

      // Fresh GET /api/conversations (simulating a full page reload):
      // Bob sees unreadCount: 0, unreadMentionCount: 1, unreadThreadReplyCount: 2.
      const bobBeforeRead = (await listConversations(bob.client)).find(
        (entry) => entry.id === room.channel.id,
      );
      expect(bobBeforeRead).toBeDefined();
      expect(bobBeforeRead?.unreadCount).toBe(0);
      expect(bobBeforeRead?.unreadMentionCount).toBe(1);
      expect(bobBeforeRead?.unreadThreadReplyCount).toBe(2);

      // Admin authored those replies so Admin's unreadThreadReplyCount stays 0.
      const adminSummary = (await listConversations(setup.client)).find(
        (entry) => entry.id === room.channel.id,
      );
      expect(adminSummary?.unreadThreadReplyCount).toBe(0);

      // Marking Bob's participated Thread read clears both unreadThreadReplyCount and the Reply Mention.
      expect(
        (
          await bob.client.post(
            `/api/conversations/${room.channel.id}/threads/${bobRoot.message.id}/read`,
            { json: {} },
          )
        ).status,
      ).toBe(200);
      const bobAfterRead = (await listConversations(bob.client)).find(
        (entry) => entry.id === room.channel.id,
      );
      expect(bobAfterRead?.unreadCount).toBe(0);
      expect(bobAfterRead?.unreadMentionCount).toBe(0);
      expect(bobAfterRead?.unreadThreadReplyCount).toBe(0);
    });
  });
});
