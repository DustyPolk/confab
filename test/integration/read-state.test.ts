import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  joinViaInvite,
  markConversationRead,
  postConversationRead,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  ConversationListResponse,
  ConversationReadResponse,
  ConversationReadState,
  ConversationSummary,
  Message,
} from "../../src/shared/api";
import { UNREAD_COUNT_CAP } from "../../src/shared/read-state";

const ADMIN_INPUT = {
  workspaceName: "Read State Workspace",
  email: "admin-read-state@example.test",
  handle: "admin-read-state",
  displayName: "Admin Read State",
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

interface AdminSession {
  client: HttpClient;
  session: AuthSessionResponse;
}

async function setupAdmin(app: RunningApp): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

interface MemberSession {
  client: HttpClient;
  session: AuthSessionResponse;
  email: string;
  password: string;
}

async function joinMember(
  app: RunningApp,
  adminClient: HttpClient,
  handle: string,
  displayName: string,
): Promise<MemberSession> {
  const joined = await joinViaInvite(app, adminClient, {
    email: `${handle}@example.test`,
    handle,
    displayName,
    password: uniquePassword(handle),
  });
  return {
    client: joined.client,
    session: joined.response.json<AuthSessionResponse>(),
    email: joined.email,
    password: joined.password,
  };
}

async function readConversationEntry(
  client: HttpClient,
  conversationId: string,
): Promise<ConversationSummary> {
  const response = await client.get("/api/conversations");
  expect(response.status).toBe(200);
  const entry = response.json<ConversationListResponse>().conversations.find(
    (candidate) => candidate.id === conversationId,
  );
  if (entry === undefined) {
    throw new Error(`Conversation ${conversationId} is missing from GET /api/conversations`);
  }
  return entry;
}

const CONVERSATION_READ_STATE_KEYS = [
  "conversationId",
  "latestSequence",
  "markedUnread",
  "readRevision",
  "readSequence",
  "unreadCount",
  "unreadMentionCount",
];

const MESSAGE_BODY_FIELDS = { body: "Tracked read-state message" } as const;

describe("Conversation read state and unread counts", () => {
  it("derives Conversation unread from root Messages after the read position, excluding own Messages, Tombstones, and Replies", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-read", "Bob Read");
      const room = await createChannel(admin.client, { slug: "read-room", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      // Seed: admin root (1), bob root (2), admin root (3), bob Reply (4).
      const adminRoot1 = await sendMessage(admin.client, room.channel.id, { body: "Admin root one" });
      const bobRoot = await sendMessage(bob.client, room.channel.id, { body: "Bob root" });
      const adminRoot2 = await sendMessage(admin.client, room.channel.id, {
        body: "Admin root two",
      });
      const bobReply = await sendReply(bob.client, room.channel.id, adminRoot1.message.id, {
        body: "Bob reply on root one",
      });
      expect(
        [adminRoot1.message.sequence, bobRoot.message.sequence, adminRoot2.message.sequence, bobReply.message.sequence],
      ).toEqual([1, 2, 3, 4]);

      // Admin sees only Bob's root (own roots and Replies excluded).
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);
      // Bob sees only Admin's root one: root two will be Tombstoned and Bob's own root/Reply are excluded.
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(2);

      await deleteMessage(admin.client, adminRoot2.message.id);
      const bobAfterTombstone = await readConversationEntry(bob.client, room.channel.id);
      expect(bobAfterTombstone.unreadCount).toBe(1);
      expect(bobAfterTombstone.unreadMentionCount).toBe(0);
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);

      // Marking read advances only the requesting Member and returns structured read state.
      const bobRead = await markConversationRead(bob.client, room.channel.id, { sequence: 1 });
      expect(Object.keys(bobRead.response.json<object>())).toEqual(["readState"]);
      expect(Object.keys(bobRead.readState).sort()).toEqual(CONVERSATION_READ_STATE_KEYS);
      expect(bobRead.response.headers.get("cache-control")).toBe("no-store");
      expect(bobRead.response.bodyText).not.toContain("@example.test");
      expect(bobRead.response.bodyText).not.toContain("Tracked read-state message");
      expect(bobRead.readState).toEqual({
        conversationId: room.channel.id,
        readSequence: 1,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 4,
        unreadCount: 0,
        unreadMentionCount: 0,
      });
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(0);
      // Another Member's read position never changes the viewer's unread count.
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);
    });
  });

  it("counts unread exactly below the cap and stops at the cap, still excluding own roots and Tombstones", async () => {
    const app = await startApp({ env: { MESSAGE_SEND_RATE_LIMIT_MAX: "500" } });
    try {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-cap", "Bob Cap");
      const room = await createChannel(admin.client, { slug: "cap-room", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
      const bobUnread = async () => (await readConversationEntry(bob.client, room.channel.id)).unreadCount;

      // Inside Bob's unread range: his own roots and two root Tombstones, which never count.
      const doomed = [
        await sendMessage(admin.client, room.channel.id, { body: "Doomed one" }),
        await sendMessage(admin.client, room.channel.id, { body: "Doomed two" }),
      ];
      for (let index = 0; index < 3; index += 1) {
        await sendMessage(bob.client, room.channel.id, { body: `Bob own root ${index}` });
      }
      for (const sent of doomed) {
        await deleteMessage(admin.client, sent.message.id);
      }
      const adminRoots: Message[] = [];
      for (let index = 1; index <= UNREAD_COUNT_CAP - 1; index += 1) {
        adminRoots.push((await sendMessage(admin.client, room.channel.id, { body: `Admin root ${index}` })).message);
      }
      expect(await bobUnread()).toBe(UNREAD_COUNT_CAP - 1);

      adminRoots.push((await sendMessage(admin.client, room.channel.id, { body: "Admin root at the cap" })).message);
      expect(await bobUnread()).toBe(UNREAD_COUNT_CAP);
      adminRoots.push((await sendMessage(admin.client, room.channel.id, { body: "Admin root past the cap" })).message);
      expect(await bobUnread()).toBe(UNREAD_COUNT_CAP);
      // Bob's own roots after the cap leave it at the cap.
      await sendMessage(bob.client, room.channel.id, { body: "Bob root past the cap" });
      expect(await bobUnread()).toBe(UNREAD_COUNT_CAP);
      // Admin's count is the four roots Bob wrote, exact.
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(4);

      // Deleting two of the 101 live roots by others brings back the exact count.
      await deleteMessage(admin.client, adminRoots[0]!.id);
      expect(await bobUnread()).toBe(UNREAD_COUNT_CAP);
      await deleteMessage(admin.client, adminRoots[1]!.id);
      expect(await bobUnread()).toBe(UNREAD_COUNT_CAP - 1);

      // A partial read leaves an exact count, and the read response carries it.
      const bobRead = await markConversationRead(bob.client, room.channel.id, {
        sequence: adminRoots[2]!.sequence,
      });
      expect(bobRead.readState.unreadCount).toBe(UNREAD_COUNT_CAP - 2);
    } finally {
      await app.stop();
    }
  });

  it("advances monotonically, caps at the newest Message, and treats older submissions as safe no-ops", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-monotonic", "Bob Monotonic");
      const room = await createChannel(admin.client, { slug: "monotonic-room", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      await sendMessage(admin.client, room.channel.id, { body: "Root one" }); // 1
      await sendMessage(admin.client, room.channel.id, { body: "Root two" }); // 2
      await sendMessage(bob.client, room.channel.id, { body: "Root three" }); // 3

      // Advance part-way: sequence 2 leaves Bob's root three unread for Admin.
      const partial = await markConversationRead(admin.client, room.channel.id, { sequence: 2 });
      expect(partial.readState).toEqual({
        conversationId: room.channel.id,
        readSequence: 2,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 3,
        unreadCount: 1,
        unreadMentionCount: 0,
      });
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);

      // An older submission is a safe no-op, not an error and not a regression.
      const older = await markConversationRead(admin.client, room.channel.id, { sequence: 1 });
      expect(older.response.status).toBe(200);
      expect(older.readState.readSequence).toBe(2);
      expect(older.readState.unreadCount).toBe(1);

      // A sequence beyond the newest Message is capped at the newest Message.
      const beyond = await markConversationRead(admin.client, room.channel.id, { sequence: 999 });
      expect(beyond.readState).toEqual({
        conversationId: room.channel.id,
        readSequence: 3,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 3,
        unreadCount: 0,
        unreadMentionCount: 0,
      });

      // Omitting the sequence advances to the newest Message; equal positions are no-ops.
      const bobNewest = await markConversationRead(bob.client, room.channel.id);
      expect(bobNewest.readState).toEqual({
        conversationId: room.channel.id,
        readSequence: 3,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 3,
        unreadCount: 0,
        unreadMentionCount: 0,
      });
      const bobAgain = await markConversationRead(bob.client, room.channel.id, { sequence: 3 });
      expect(bobAgain.readState.readSequence).toBe(3);
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(0);

      // A new root after reading is unread again.
      await sendMessage(admin.client, room.channel.id, { body: "Root four" }); // 4
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(1);
      const afterNewRoot = await markConversationRead(bob.client, room.channel.id, { sequence: 4 });
      expect(afterNewRoot.readState).toEqual({
        conversationId: room.channel.id,
        readSequence: 4,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 4,
        unreadCount: 0,
        unreadMentionCount: 0,
      });
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(0);
    });
  });

  it("never counts Replies toward Conversation unread and never lets an own Reply clear an unread root", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-replies", "Bob Replies");
      const room = await createChannel(admin.client, { slug: "replies-unread-room", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const root = await sendMessage(admin.client, room.channel.id, { body: "Root" }); // 1
      const bobRead = await markConversationRead(bob.client, room.channel.id, { sequence: 1 });
      expect(bobRead.readState.unreadCount).toBe(0);

      await sendMessage(admin.client, room.channel.id, { body: "Second root" }); // 2
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(1);

      // Bob replies in a Thread (3) while root 2 is still unread: Replies are
      // excluded from Conversation unread and the root stays unread.
      const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Bob reply while root unread",
      });
      expect(reply.message.sequence).toBe(3);

      const entry = await readConversationEntry(bob.client, room.channel.id);
      expect(entry.unreadCount).toBe(1);
      expect(entry.unreadMentionCount).toBe(0);
      const readState = await markConversationRead(bob.client, room.channel.id);
      expect(readState.readState.readSequence).toBe(3);
      expect(readState.readState.unreadCount).toBe(0);
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(0);
    });
  });

  it("initializes read positions at the newest Message for #general invite acceptance, Channel creation, join, and member add", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const generalId = admin.session.generalChannel.id;

      // Prior #general history exists before the first invitee accepts.
      await sendMessage(admin.client, generalId, { body: "General history one" });
      await sendMessage(admin.client, generalId, { body: "General history two" });
      const bob = await joinMember(app, admin.client, "bob-init", "Bob Init");
      expect((await readConversationEntry(bob.client, generalId)).unreadCount).toBe(0);
      expect((await readConversationEntry(admin.client, generalId)).unreadCount).toBe(0);

      await sendMessage(admin.client, generalId, { body: "General live one" });
      expect((await readConversationEntry(bob.client, generalId)).unreadCount).toBe(1);

      // A second invitee who accepts after more history also starts with no backlog.
      await sendMessage(admin.client, generalId, { body: "General history three" });
      const carol = await joinMember(app, admin.client, "carol-init", "Carol Init");
      expect((await readConversationEntry(carol.client, generalId)).unreadCount).toBe(0);
      // Bob's position is unchanged (old unread still counts).
      expect((await readConversationEntry(bob.client, generalId)).unreadCount).toBe(2);
      expect((await markConversationRead(bob.client, generalId)).readState.unreadCount).toBe(0);

      // Public Channel creation auto-joins the creator; joining later starts at newest.
      const room = await createChannel(admin.client, { slug: "join-init-room", visibility: "public" });
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(0);
      await sendMessage(admin.client, room.channel.id, { body: "Room history one" });
      await sendMessage(admin.client, room.channel.id, { body: "Room history two" });
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(0);
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(0);
      expect((await markConversationRead(bob.client, room.channel.id)).readState.readSequence).toBe(2);

      // Being added to a private Channel initializes at the newest sequence too.
      const privateRoom = await createChannel(admin.client, {
        slug: "add-init-private",
        visibility: "private",
      });
      await sendMessage(admin.client, privateRoom.channel.id, { body: "Private history" });
      const carolId = carol.session.user.id;
      expect(
        (
          await admin.client.post(`/api/channels/${privateRoom.channel.id}/members`, {
            json: { userId: carolId },
          })
        ).status,
      ).toBe(200);
      expect((await readConversationEntry(carol.client, privateRoom.channel.id)).unreadCount).toBe(0);
      expect(
        (await markConversationRead(carol.client, privateRoom.channel.id)).readState.readSequence,
      ).toBe(1);

      await sendMessage(admin.client, privateRoom.channel.id, { body: "Private live" });
      expect((await readConversationEntry(carol.client, privateRoom.channel.id)).unreadCount).toBe(1);
      expect((await readConversationEntry(admin.client, privateRoom.channel.id)).unreadCount).toBe(0);

      // Leaving and rejoining re-initializes the Conversation position at the
      // newest sequence (prior history is visible, not Unread).
      expect(
        (await admin.client.post(`/api/channels/${room.channel.id}/members`, {
          json: { userId: carolId },
        })).status,
      ).toBe(200);
      await markConversationRead(carol.client, room.channel.id);
      await sendMessage(admin.client, room.channel.id, { body: "Room after Carol joined" }); // 3
      expect((await readConversationEntry(carol.client, room.channel.id)).unreadCount).toBe(1);
      expect((await carol.client.post(`/api/channels/${room.channel.id}/leave`)).status).toBe(200);
      await sendMessage(admin.client, room.channel.id, { body: "Room while Carol away" }); // 4
      expect((await carol.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
      expect((await readConversationEntry(carol.client, room.channel.id)).unreadCount).toBe(0);
      expect(
        (await markConversationRead(carol.client, room.channel.id)).readState.readSequence,
      ).toBe(4);
    });
  });

  it("starts a new DM with the creator at the first Message and the recipient unread, and tracks later unread per participant", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-dm-read", "Bob DM Read");
      const bobId = bob.session.user.id;

      const first = await sendDirectMessage(admin.client, bobId, { body: "First DM Message" });
      const dmId = first.conversation.id;
      expect(first.conversation.unreadCount).toBe(0);
      expect(first.conversation.unreadMentionCount).toBe(0);

      // Recipient is unread; creator is not.
      const bobEntry = await readConversationEntry(bob.client, dmId);
      expect(bobEntry.unreadCount).toBe(1);
      expect(bobEntry.unreadMentionCount).toBe(0);
      expect((await readConversationEntry(admin.client, dmId)).unreadCount).toBe(0);

      // The creator's position was initialized at the first Message: an older
      // submission (0) is a no-op and the position stays at 1.
      const creatorOlder = await markConversationRead(admin.client, dmId, { sequence: 0 });
      expect(creatorOlder.readState).toEqual({
        conversationId: dmId,
        readSequence: 1,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 1,
        unreadCount: 0,
        unreadMentionCount: 0,
      });

      const bobRead = await markConversationRead(bob.client, dmId, { sequence: 1 });
      expect(bobRead.readState.unreadCount).toBe(0);

      // Bob sends a root (2): Admin is unread, Bob is not.
      await sendMessage(bob.client, dmId, { body: "Bob DM root" });
      expect((await readConversationEntry(admin.client, dmId)).unreadCount).toBe(1);
      expect((await readConversationEntry(bob.client, dmId)).unreadCount).toBe(0);

      // Bob reads to newest; Admin's unread (Bob's root) is untouched.
      expect((await markConversationRead(bob.client, dmId)).readState.readSequence).toBe(2);
      expect((await readConversationEntry(admin.client, dmId)).unreadCount).toBe(1);
      expect((await readConversationEntry(bob.client, dmId)).unreadCount).toBe(0);

      // Admin replies/roots (3): Admin's own Message does not clear Bob's unread,
      // and Admin still sees Bob's unread root until Admin reads it.
      await sendMessage(admin.client, dmId, { body: "Admin DM root" });
      expect((await readConversationEntry(admin.client, dmId)).unreadCount).toBe(1);
      expect((await readConversationEntry(bob.client, dmId)).unreadCount).toBe(1);
      const adminRead = await markConversationRead(admin.client, dmId, { sequence: 2 });
      expect(adminRead.readState.readSequence).toBe(2);
      expect(adminRead.readState.unreadCount).toBe(0);
      expect((await markConversationRead(bob.client, dmId)).readState.unreadCount).toBe(0);
    });
  });

  it("preserves read positions across deactivation and reactivation instead of reinitializing #general", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const generalId = admin.session.generalChannel.id;
      await sendMessage(admin.client, generalId, { body: "General before Bob" }); // 1
      const bob = await joinMember(app, admin.client, "bob-react", "Bob Reactivate");
      await sendMessage(admin.client, generalId, { body: "General seen by Bob" }); // 2
      expect((await readConversationEntry(bob.client, generalId)).unreadCount).toBe(1);
      expect((await markConversationRead(bob.client, generalId)).readState.readSequence).toBe(2);

      const bobId = bob.session.user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobId}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      await sendMessage(admin.client, generalId, { body: "General while Bob deactivated" }); // 3
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobId}`, {
            json: { status: "active" },
          })
        ).status,
      ).toBe(200);

      // Bob signs in again after reactivation; the existing read position (2) is
      // preserved, so the Message sent while deactivated remains Unread.
      const signIn = await bob.client.post("/api/auth/login", {
        json: { email: bob.email, password: bob.password },
      });
      expect(signIn.status).toBe(200);
      expect((await readConversationEntry(bob.client, generalId)).unreadCount).toBe(1);
      expect((await markConversationRead(bob.client, generalId)).readState.readSequence).toBe(3);
    });
  });
});

describe("POST /api/conversations/:conversationId/read authorization and validation", () => {
  it("rejects unauthenticated, disallowed-Origin, wrong-method, malformed, and invalid-body requests", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "read-auth-room", visibility: "public" });

      const anonymous = app.client();
      expect((await postConversationRead(anonymous, room.channel.id)).status).toBe(401);

      const missingOrigin = await postConversationRead(admin.client, room.channel.id, {
        origin: null,
      });
      expect(missingOrigin.status).toBe(403);
      expect(missingOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");
      const wrongOrigin = await postConversationRead(admin.client, room.channel.id, {
        origin: "https://evil.example",
      });
      expect(wrongOrigin.status).toBe(403);

      const getResponse = await admin.client.get(
        `/api/conversations/${room.channel.id}/read`,
      );
      expect(getResponse.status).toBe(405);
      expect(getResponse.headers.get("allow")).toBe("POST");

      const malformedJson = await admin.client.post(
        `/api/conversations/${room.channel.id}/read`,
        { body: "{not-json", headers: { "content-type": "application/json" } },
      );
      expect(malformedJson.status).toBe(400);

      for (const body of [
        { sequence: -1 },
        { sequence: 1.5 },
        { sequence: "1" },
        { sequence: true },
        { userId: "usr_other" },
        { sequence: 1, conversationId: "cnv_other" },
      ]) {
        const result = await postConversationRead(admin.client, room.channel.id, { body });
        expect(result.status, JSON.stringify(body)).toBe(422);
        expect(result.json<ApiErrorBody>().error.code).toBe("validation_failed");
      }
      // None of the rejected requests changed the position.
      const read = await markConversationRead(admin.client, room.channel.id);
      expect(read.readState.readSequence).toBe(0);
    });
  });

  it("enforces Conversation access: public members only, private Channels and DMs not-found for non-members including Admins", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-authz", "Bob Authz");
      const carol = await joinMember(app, admin.client, "carol-authz", "Carol Authz");

      const publicRoom = await createChannel(admin.client, {
        slug: "authz-public",
        visibility: "public",
      });
      const privateRoom = await createChannel(admin.client, {
        slug: "authz-private",
        visibility: "private",
      });
      const dm = await sendDirectMessage(admin.client, carol.session.user.id, {
        body: "DM for authz",
      });
      const dmId = dm.conversation.id;

      // Promote Bob to Admin: Admins gain no private-Channel or DM override.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bob.session.user.id}`, {
            json: { role: "admin" },
          })
        ).status,
      ).toBe(200);

      // Unknown Conversation and inaccessible private/DM are byte-identical not-found.
      const unknown = await postConversationRead(bob.client, "cnv_does_not_exist");
      expect(unknown.status).toBe(404);
      expect(unknown.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      const privateRead = await postConversationRead(bob.client, privateRoom.channel.id);
      expect(privateRead.status).toBe(404);
      expect(privateRead.bodyText).toBe(unknown.bodyText);
      const dmRead = await postConversationRead(bob.client, dmId);
      expect(dmRead.status).toBe(404);
      expect(dmRead.bodyText).toBe(unknown.bodyText);

      // Public non-member gets member_required.
      const publicRead = await postConversationRead(bob.client, publicRoom.channel.id);
      expect(publicRead.status).toBe(403);
      expect(publicRead.json<ApiErrorBody>().error.code).toBe("channel_member_required");

      // A Conversation member succeeds; a body targeting another User is rejected
      // and never changes that other User's unread state.
      expect((await bob.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
      await sendMessage(admin.client, publicRoom.channel.id, { body: "Public unread root" });
      expect((await readConversationEntry(bob.client, publicRoom.channel.id)).unreadCount).toBe(1);
      const rejected = await postConversationRead(admin.client, publicRoom.channel.id, {
        body: { sequence: 1, userId: bob.session.user.id },
      });
      expect(rejected.status).toBe(422);
      expect((await readConversationEntry(bob.client, publicRoom.channel.id)).unreadCount).toBe(1);

      // Private member and DM participant succeed even after losing Membership access checks elsewhere.
      expect((await postConversationRead(admin.client, privateRoom.channel.id)).status).toBe(200);
      expect((await postConversationRead(carol.client, dmId)).status).toBe(200);

      // Deactivated Members are rejected.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bob.session.user.id}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      expect((await postConversationRead(bob.client, publicRoom.channel.id)).status).toBe(401);
    });
  });
});
