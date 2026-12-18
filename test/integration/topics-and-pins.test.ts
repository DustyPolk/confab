import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  MAX_PINS_PER_CONVERSATION,
  type ApiErrorBody,
  type AuthSessionResponse,
  type ChannelDirectoryResponse,
  type ConversationListResponse,
  type ConversationPinsResponse,
  type PinMessageResponse,
  type UnpinMessageResponse,
  type UpdateChannelTopicResponse,
} from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  deleteMessage,
  editMessage,
  joinViaInvite,
  realtimeEventsOfType,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  waitForRealtimeEvent,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { assertChannelSummary, assertConversationPin } from "../harness/contracts";

const ADMIN_INPUT = {
  workspaceName: "Topics And Pins Workspace",
  email: "admin-tp@example.test",
  handle: "admin-tp",
  displayName: "Admin TP",
  password: "correct-horse-battery",
} as const;

async function withApp<T>(
  fn: (app: RunningApp) => Promise<T>,
  options?: StartAppOptions,
): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

describe("Channel topics HTTP & realtime contract", () => {
  it("enforces #general Admin-only, membership on other Channels, ADR-0003 privacy, validation, clearing, and live conversation.updated fanout", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      expect(setup.response.status).toBe(201);
      const admin = setup.client;
      const adminSession = setup.response.json<AuthSessionResponse>();
      const generalId = adminSession.generalChannel.id;

      const alice = await joinViaInvite(app, admin, {
        email: "alice-tp@example.test",
        handle: "alice-tp",
        displayName: "Alice TP",
      });
      const bob = await joinViaInvite(app, admin, {
        email: "bob-tp@example.test",
        handle: "bob-tp",
        displayName: "Bob TP",
      });

      const pub = await createChannel(admin, { slug: "release-ops", visibility: "public" });
      const priv = await createChannel(alice.client, { slug: "alice-secret", visibility: "private" });

      const adminWs = await connectRealtime(app, admin);
      const aliceWs = await connectRealtime(app, alice.client);
      const bobWs = await connectRealtime(app, bob.client);

      try {
        // Ordinary Member cannot edit #general topic.
        const memberGeneral = await alice.client.patch(`/api/channels/${generalId}/topic`, {
          json: { topic: "Member attempt" },
        });
        expect(memberGeneral.status).toBe(403);
        expect(memberGeneral.json<ApiErrorBody>().error.code).toBe("forbidden");

        // Admin updates #general topic (trimmed) -> returned everywhere & broadcast live.
        const setGeneral = await admin.patch(`/api/channels/${generalId}/topic`, {
          json: { topic: "  Weekly announcements & deploys  " },
        });
        expect(setGeneral.status).toBe(200);
        const setGeneralBody = setGeneral.json<UpdateChannelTopicResponse>();
        assertChannelSummary(setGeneral, setGeneralBody.channel);
        expect(setGeneralBody.channel.topic).toBe("Weekly announcements & deploys");

        const aliceGeneralEvent = await waitForRealtimeEvent(
          aliceWs,
          "conversation.updated",
          (event) =>
            event.payload.conversationId === generalId &&
            event.payload.conversation?.channel?.topic === "Weekly announcements & deploys",
        );
        expect(aliceGeneralEvent.payload.removed).toBe(false);

        const directory = await alice.client.get("/api/channels");
        expect(directory.status).toBe(200);
        expect(
          directory
            .json<ChannelDirectoryResponse>()
            .channels.find((c) => c.id === generalId)?.topic,
        ).toBe("Weekly announcements & deploys");

        const convs = await alice.client.get("/api/conversations");
        expect(convs.status).toBe(200);
        expect(
          convs
            .json<ConversationListResponse>()
            .conversations.find((c) => c.id === generalId)?.channel?.topic,
        ).toBe("Weekly announcements & deploys");

        const me = await alice.client.get("/api/auth/me");
        expect(me.status).toBe(200);
        expect(me.json<AuthSessionResponse>().generalChannel.topic).toBe(
          "Weekly announcements & deploys",
        );

        // Clearing #general topic with empty string normalizes to null and broadcasts live.
        const clearGeneral = await admin.patch(`/api/channels/${generalId}/topic`, {
          json: { topic: "   " },
        });
        expect(clearGeneral.status).toBe(200);
        expect(clearGeneral.json<UpdateChannelTopicResponse>().channel.topic).toBeNull();
        await waitForRealtimeEvent(
          bobWs,
          "conversation.updated",
          (event) =>
            event.payload.conversationId === generalId &&
            event.payload.conversation?.channel?.topic === null,
        );

        // Unjoined Member on public Channel gets 403 channel_member_required.
        const unjoinedPub = await alice.client.patch(`/api/channels/${pub.channel.id}/topic`, {
          json: { topic: "Not a member" },
        });
        expect(unjoinedPub.status).toBe(403);
        expect(unjoinedPub.json<ApiErrorBody>().error.code).toBe("channel_member_required");

        // After joining, ordinary Member can edit the public Channel's topic.
        expect((await alice.client.post(`/api/channels/${pub.channel.id}/join`)).status).toBe(200);
        const memberPub = await alice.client.patch(`/api/channels/${pub.channel.id}/topic`, {
          json: { topic: "🚀".repeat(250) },
        });
        expect(memberPub.status).toBe(200);
        expect(memberPub.json<UpdateChannelTopicResponse>().channel.topic).toBe("🚀".repeat(250));

        // ADR-0003: Non-member Admin cannot edit private Channel topic (404 channel_not_found).
        const adminPriv = await admin.patch(`/api/channels/${priv.channel.id}/topic`, {
          json: { topic: "Admin override attempt" },
        });
        expect(adminPriv.status).toBe(404);
        expect(adminPriv.json<ApiErrorBody>().error.code).toBe("channel_not_found");

        // Private Channel member sets topic; non-member Admin receives NO conversation.updated for it.
        const alicePriv = await alice.client.patch(`/api/channels/${priv.channel.id}/topic`, {
          json: { topic: "Private planning" },
        });
        expect(alicePriv.status).toBe(200);
        await waitForRealtimeEvent(
          aliceWs,
          "conversation.updated",
          (event) =>
            event.payload.conversationId === priv.channel.id &&
            event.payload.conversation?.channel?.topic === "Private planning",
        );
        // Send a #general topic update to flush Admin's socket and assert no private leak arrived before it.
        await admin.patch(`/api/channels/${generalId}/topic`, { json: { topic: "Flush marker" } });
        await waitForRealtimeEvent(
          adminWs,
          "conversation.updated",
          (event) =>
            event.payload.conversationId === generalId &&
            event.payload.conversation?.channel?.topic === "Flush marker",
        );
        expect(
          realtimeEventsOfType(adminWs, "conversation.updated").some(
            (event) => event.payload.conversationId === priv.channel.id,
          ),
        ).toBe(false);

        // Validation: > 250 code points and unknown fields return 422 without echoing values.
        const tooLong = await admin.patch(`/api/channels/${generalId}/topic`, {
          json: { topic: "a".repeat(251) },
        });
        expect(tooLong.status).toBe(422);
        expect(tooLong.json<ApiErrorBody>().error.code).toBe("validation_failed");

        const extraField = await admin.patch(`/api/channels/${generalId}/topic`, {
          json: { topic: "Valid", secret: "SECRET_SHOULD_NOT_ECHO" },
        });
        expect(extraField.status).toBe(422);
        expect(extraField.json<ApiErrorBody>().error.code).toBe("validation_failed");
        expect(extraField.bodyText).not.toContain("SECRET_SHOULD_NOT_ECHO");

        // Missing Origin header rejected (CSRF protection).
        const noOrigin = await admin.patch(`/api/channels/${generalId}/topic`, {
          json: { topic: "CSRF" },
          origin: null,
        });
        expect(noOrigin.status).toBe(403);
      } finally {
        adminWs.close();
        aliceWs.close();
        bobWs.close();
      }
    });
  });

  it("enforces the per-Member channelTopic rate limit with Retry-After and persists topics across restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-topic-persist-"));
    try {
      let generalId = "";
      await withApp(
        async (app) => {
          const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
          const admin = setup.client;
          generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;

          expect(
            (await admin.patch(`/api/channels/${generalId}/topic`, { json: { topic: "Topic 1" } }))
              .status,
          ).toBe(200);
          expect(
            (await admin.patch(`/api/channels/${generalId}/topic`, { json: { topic: "Topic 2" } }))
              .status,
          ).toBe(200);
          const limited = await admin.patch(`/api/channels/${generalId}/topic`, {
            json: { topic: "Topic 3" },
          });
          expect(limited.status).toBe(429);
          expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
          expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        },
        {
          dataDir,
          env: {
            CHANNEL_TOPIC_RATE_LIMIT_MAX: "2",
            CHANNEL_TOPIC_RATE_LIMIT_WINDOW_SECONDS: "60",
          },
        },
      );

      // Restart against same dataDir and confirm persisted topic.
      await withApp(
        async (app) => {
          const client = app.client();
          const login = await client.post("/api/auth/login", {
            json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
          });
          expect(login.status).toBe(200);
          expect(login.json<AuthSessionResponse>().generalChannel.topic).toBe("Topic 2");
        },
        { dataDir },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Conversation pins HTTP & realtime contract", () => {
  it("supports pin/unpin for roots and Replies, idempotency, Tombstone auto-unpin, ADR-0003 privacy, deactivated DMs, and realtime sync", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      const admin = setup.client;
      const adminSession = setup.response.json<AuthSessionResponse>();
      const generalId = adminSession.generalChannel.id;

      const alice = await joinViaInvite(app, admin, {
        email: "alice-pins@example.test",
        handle: "alice-pins",
        displayName: "Alice Pins",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bob = await joinViaInvite(app, admin, {
        email: "bob-pins@example.test",
        handle: "bob-pins",
        displayName: "Bob Pins",
      });
      const bobSession = bob.response.json<AuthSessionResponse>();

      const pub = await createChannel(admin, { slug: "pins-public", visibility: "public" });
      const priv = await createChannel(alice.client, { slug: "pins-private", visibility: "private" });

      const root1 = await sendMessage(admin, generalId, { body: "Pinned root message" });
      const reply1 = await sendReply(alice.client, generalId, root1.message.id, {
        body: "Pinned reply message",
      });
      const privMsg = await sendMessage(alice.client, priv.channel.id, { body: "Secret pin" });
      const dm = await sendDirectMessage(alice.client, bobSession.user.id, { body: "DM pin" });
      const dmId = dm.conversation.id;

      const adminWs = await connectRealtime(app, admin);
      const aliceWs = await connectRealtime(app, alice.client);

      try {
        // Pin root1 (201) -> broadcasts pin.updated.
        const pinRoot = await admin.post(`/api/conversations/${generalId}/pins`, {
          json: { messageId: root1.message.id },
        });
        expect(pinRoot.status).toBe(201);
        const pinRootBody = pinRoot.json<PinMessageResponse>();
        assertConversationPin(pinRoot, pinRootBody.pin);
        expect(pinRootBody.pinCount).toBe(1);
        expect(pinRootBody.pin.rootSequence).toBeNull();
        expect(pinRootBody.pin.pinnedBy.id).toBe(adminSession.user.id);
        expect(pinRoot.bodyText).not.toContain(ADMIN_INPUT.email);

        await waitForRealtimeEvent(
          aliceWs,
          "pin.updated",
          (event) =>
            event.payload.conversationId === generalId &&
            event.payload.action === "pinned" &&
            event.payload.messageId === root1.message.id &&
            event.payload.pinCount === 1,
        );

        // Repeat pin is idempotent (200) and does NOT broadcast a duplicate pin.updated.
        const pinRootAgain = await alice.client.post(`/api/conversations/${generalId}/pins`, {
          json: { messageId: root1.message.id },
        });
        expect(pinRootAgain.status).toBe(200);
        expect(pinRootAgain.json<PinMessageResponse>().pinCount).toBe(1);

        // Pin Reply -> 201 with rootSequence === root1.message.sequence.
        const pinReply = await alice.client.post(`/api/conversations/${generalId}/pins`, {
          json: { messageId: reply1.message.id },
        });
        expect(pinReply.status).toBe(201);
        const pinReplyBody = pinReply.json<PinMessageResponse>();
        assertConversationPin(pinReply, pinReplyBody.pin);
        expect(pinReplyBody.pin.rootSequence).toBe(root1.message.sequence);
        expect(pinReplyBody.pinCount).toBe(2);

        await waitForRealtimeEvent(
          adminWs,
          "pin.updated",
          (event) =>
            event.payload.conversationId === generalId &&
            event.payload.action === "pinned" &&
            event.payload.messageId === reply1.message.id &&
            event.payload.pinCount === 2,
        );

        // Edit root1 -> GET pins returns updated body newest-pinned-first.
        await editMessage(admin, root1.message.id, { body: "Pinned root edited" });
        const listRes = await alice.client.get(`/api/conversations/${generalId}/pins`);
        expect(listRes.status).toBe(200);
        const listBody = listRes.json<ConversationPinsResponse>();
        expect(listBody.pins.map((p) => p.message.id)).toEqual([
          reply1.message.id,
          root1.message.id,
        ]);
        expect(listBody.pins[1]?.message.body).toBe("Pinned root edited");
        for (const pin of listBody.pins) {
          assertConversationPin(listRes, pin);
        }

        // Cross-Conversation Message rejected with 404 message_not_found.
        const foreign = await alice.client.post(`/api/conversations/${generalId}/pins`, {
          json: { messageId: privMsg.message.id },
        });
        expect(foreign.status).toBe(404);
        expect(foreign.json<ApiErrorBody>().error.code).toBe("message_not_found");

        // Deleting a pinned Reply auto-unpins it atomically and broadcasts pin.updated alongside message.deleted!
        await deleteMessage(alice.client, reply1.message.id);
        await waitForRealtimeEvent(
          adminWs,
          "message.deleted",
          (event) => event.payload.message.id === reply1.message.id,
        );
        await waitForRealtimeEvent(
          adminWs,
          "pin.updated",
          (event) =>
            event.payload.conversationId === generalId &&
            event.payload.action === "unpinned" &&
            event.payload.messageId === reply1.message.id &&
            event.payload.pinCount === 1,
        );
        const afterDeletePins = await admin.get(`/api/conversations/${generalId}/pins`);
        expect(afterDeletePins.json<ConversationPinsResponse>().pins.map((p) => p.message.id)).toEqual(
          [root1.message.id],
        );

        // Pinning or unpinning a Tombstone returns 409 message_deleted.
        const pinTomb = await admin.post(`/api/conversations/${generalId}/pins`, {
          json: { messageId: reply1.message.id },
        });
        expect(pinTomb.status).toBe(409);
        expect(pinTomb.json<ApiErrorBody>().error.code).toBe("message_deleted");
        const unpinTomb = await admin.delete(
          `/api/conversations/${generalId}/pins/${reply1.message.id}`,
        );
        expect(unpinTomb.status).toBe(409);
        expect(unpinTomb.json<ApiErrorBody>().error.code).toBe("message_deleted");

        // Explicit unpin + idempotent second unpin.
        const unpin1 = await admin.delete(
          `/api/conversations/${generalId}/pins/${root1.message.id}`,
        );
        expect(unpin1.status).toBe(200);
        expect(unpin1.json<UnpinMessageResponse>()).toEqual({
          removed: true,
          messageId: root1.message.id,
          pinCount: 0,
        });
        await waitForRealtimeEvent(
          aliceWs,
          "pin.updated",
          (event) =>
            event.payload.conversationId === generalId &&
            event.payload.action === "unpinned" &&
            event.payload.messageId === root1.message.id &&
            event.payload.pinCount === 0,
        );
        const unpin2 = await admin.delete(
          `/api/conversations/${generalId}/pins/${root1.message.id}`,
        );
        expect(unpin2.status).toBe(200);
        expect(unpin2.json<UnpinMessageResponse>()).toEqual({
          removed: false,
          messageId: root1.message.id,
          pinCount: 0,
        });

        // ADR-0003: Non-member Admin cannot read/pin/unpin in private Channel or DM (404 channel_not_found).
        for (const targetConvId of [priv.channel.id, dmId]) {
          expect((await admin.get(`/api/conversations/${targetConvId}/pins`)).status).toBe(404);
          expect(
            (
              await admin.post(`/api/conversations/${targetConvId}/pins`, {
                json: { messageId: privMsg.message.id },
              })
            ).status,
          ).toBe(404);
          expect(
            (await admin.delete(`/api/conversations/${targetConvId}/pins/${privMsg.message.id}`))
              .status,
          ).toBe(404);
        }

        // Unjoined public Channel returns 403 channel_member_required.
        expect((await alice.client.get(`/api/conversations/${pub.channel.id}/pins`)).status).toBe(
          403,
        );

        // Private pin emits no pin.updated to non-member Admin.
        expect(
          (
            await alice.client.post(`/api/conversations/${priv.channel.id}/pins`, {
              json: { messageId: privMsg.message.id },
            })
          ).status,
        ).toBe(201);
        await waitForRealtimeEvent(
          aliceWs,
          "pin.updated",
          (event) => event.payload.conversationId === priv.channel.id,
        );

        // Pin in DM, then deactivate Bob: Alice can still GET pins, but POST/DELETE return 409 member_not_active.
        expect(
          (
            await alice.client.post(`/api/conversations/${dmId}/pins`, {
              json: { messageId: dm.message.id },
            })
          ).status,
        ).toBe(201);
        expect(
          (
            await admin.patch(`/api/admin/members/${bobSession.user.id}`, {
              json: { status: "deactivated" },
            })
          ).status,
        ).toBe(200);
        const dmPinsRead = await alice.client.get(`/api/conversations/${dmId}/pins`);
        expect(dmPinsRead.status).toBe(200);
        expect(dmPinsRead.json<ConversationPinsResponse>().pins).toHaveLength(1);
        const dmPinWrite = await alice.client.post(`/api/conversations/${dmId}/pins`, {
          json: { messageId: dm.message.id },
        });
        expect(dmPinWrite.status).toBe(409);
        expect(dmPinWrite.json<ApiErrorBody>().error.code).toBe("member_not_active");
        const dmPinDelete = await alice.client.delete(
          `/api/conversations/${dmId}/pins/${dm.message.id}`,
        );
        expect(dmPinDelete.status).toBe(409);
        expect(dmPinDelete.json<ApiErrorBody>().error.code).toBe("member_not_active");

        // Flush Admin WS with a #general pin and verify Admin never received private/DM pin.updated.
        await admin.post(`/api/conversations/${generalId}/pins`, {
          json: { messageId: root1.message.id },
        });
        await waitForRealtimeEvent(
          adminWs,
          "pin.updated",
          (event) =>
            event.payload.conversationId === generalId &&
            event.payload.action === "pinned" &&
            event.payload.messageId === root1.message.id,
        );
        expect(
          realtimeEventsOfType(adminWs, "pin.updated").some(
            (event) =>
              event.payload.conversationId === priv.channel.id ||
              event.payload.conversationId === dmId,
          ),
        ).toBe(false);
        expect(aliceSession.user.id).toBeTruthy();
      } finally {
        adminWs.close();
        aliceWs.close();
      }
    });
  });

  it("enforces the 25-pin cap, per-Member pinToggle rate limit, and persists Pins across restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-pins-cap-"));
    try {
      let generalId = "";
      let firstMessageId = "";
      let extraMessageId = "";
      await withApp(
        async (app) => {
          const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
          const admin = setup.client;
          generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;

          for (let index = 1; index <= MAX_PINS_PER_CONVERSATION + 1; index += 1) {
            const sent = await sendMessage(admin, generalId, { body: `Cap pin ${index}` });
            if (index === 1) {
              firstMessageId = sent.message.id;
            }
            if (index === MAX_PINS_PER_CONVERSATION + 1) {
              extraMessageId = sent.message.id;
            }
            const res = await admin.post(`/api/conversations/${generalId}/pins`, {
              json: { messageId: sent.message.id },
            });
            if (index <= MAX_PINS_PER_CONVERSATION) {
              expect(res.status, `pin #${index}`).toBe(201);
            } else {
              expect(res.status).toBe(422);
              expect(res.json<ApiErrorBody>().error.code).toBe("pin_limit_reached");
            }
          }

          // Unpinning one frees a slot for the 26th message.
          expect(
            (await admin.delete(`/api/conversations/${generalId}/pins/${firstMessageId}`)).status,
          ).toBe(200);
          expect(
            (
              await admin.post(`/api/conversations/${generalId}/pins`, {
                json: { messageId: extraMessageId },
              })
            ).status,
          ).toBe(201);
        },
        {
          dataDir,
          env: {
            MESSAGE_SEND_RATE_LIMIT_MAX: "200",
            PIN_TOGGLE_RATE_LIMIT_MAX: "200",
          },
        },
      );

      // Restart against same dataDir to verify Pins persist across restarts.
      await withApp(
        async (app) => {
          const client = app.client();
          expect(
            (
              await client.post("/api/auth/login", {
                json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
              })
            ).status,
          ).toBe(200);
          const pinsRes = await client.get(`/api/conversations/${generalId}/pins`);
          expect(pinsRes.status).toBe(200);
          const pins = pinsRes.json<ConversationPinsResponse>().pins;
          expect(pins).toHaveLength(MAX_PINS_PER_CONVERSATION);
          expect(pins[0]?.message.id).toBe(extraMessageId);

          // Invite a fresh Member with a clean pinToggle bucket and verify 2 succeed, 3rd returns 429 + Retry-After.
          const alice = await joinViaInvite(app, client, {
            email: "alice-rl-pins@example.test",
            handle: "alice-rl-pins",
            displayName: "Alice RL Pins",
          });
          expect(
            (await alice.client.delete(`/api/conversations/${generalId}/pins/${extraMessageId}`))
              .status,
          ).toBe(200);
          expect(
            (
              await alice.client.post(`/api/conversations/${generalId}/pins`, {
                json: { messageId: extraMessageId },
              })
            ).status,
          ).toBe(201);
          const limited = await alice.client.delete(
            `/api/conversations/${generalId}/pins/${extraMessageId}`,
          );
          expect(limited.status).toBe(429);
          expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
          expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        },
        {
          dataDir,
          env: {
            PIN_TOGGLE_RATE_LIMIT_MAX: "2",
            PIN_TOGGLE_RATE_LIMIT_WINDOW_SECONDS: "60",
          },
        },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
