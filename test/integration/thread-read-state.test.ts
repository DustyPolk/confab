import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  fetchThread,
  joinViaInvite,
  markConversationRead,
  markThreadRead,
  postThreadRead,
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
  ConversationSummary,
  Message,
  MessageListResponse,
  ThreadResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Thread Read State Workspace",
  email: "admin-thread-read@example.test",
  handle: "admin-thread-read",
  displayName: "Admin Thread Read",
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

async function joinRoom(client: HttpClient, channelId: string): Promise<void> {
  const response = await client.post(`/api/channels/${channelId}/join`);
  expect(response.status).toBe(200);
}

async function listMessages(
  client: HttpClient,
  conversationId: string,
): Promise<Message[]> {
  const response = await client.get(`/api/conversations/${conversationId}/messages`);
  expect(response.status).toBe(200);
  return response.json<MessageListResponse>().messages;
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

const THREAD_STATE_KEYS = [
  "conversationId",
  "latestSequence",
  "markedUnread",
  "participant",
  "readRevision",
  "readSequence",
  "rootMessageId",
  "unreadMentionCount",
  "unreadReplyCount",
];

describe("Thread participation and Thread unread", () => {
  it("initializes root authors at the root and Reply authors at their own Reply, shows viewer-specific root indicators, and keeps existing positions", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-thread-read", "Bob Thread Read");
      const carol = await joinMember(app, admin.client, "carol-thread-read", "Carol Thread Read");
      const dave = await joinMember(app, admin.client, "dave-thread-read", "Dave Thread Read");
      const room = await createChannel(admin.client, { slug: "thread-read-room", visibility: "public" });
      for (const member of [bob, carol, dave]) {
        await joinRoom(member.client, room.channel.id);
      }

      // Root (1) by Admin; Admin Reply (2); Bob Reply (3); Carol Reply (4).
      const root = await sendMessage(admin.client, room.channel.id, { body: "Thread root" });
      const adminReply = await sendReply(admin.client, room.channel.id, root.message.id, {
        body: "Admin reply to own root",
      });
      const bobReply = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Bob first reply",
      });
      const carolReply = await sendReply(carol.client, room.channel.id, root.message.id, {
        body: "Carol reply",
      });
      expect(
        [root.message.sequence, adminReply.message.sequence, bobReply.message.sequence, carolReply.message.sequence],
      ).toEqual([1, 2, 3, 4]);

      // Root authors start at the root; Reply authors start at their own Reply,
      // so Replies before their first Reply are not newly unread.
      const adminThread = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(Object.keys(adminThread.response.json<ThreadResponse>()).sort()).toEqual([
        "latestSequence",
        "nextCursor",
        "replies",
        "replyCount",
        "root",
        "threadState",
      ]);
      expect(Object.keys(adminThread.threadState).sort()).toEqual(THREAD_STATE_KEYS);
      expect(adminThread.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root.message.id,
        participant: true,
        readSequence: 1,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 4,
        unreadReplyCount: 2,
        unreadMentionCount: 0,
      });
      expect(adminThread.root.threadParticipant).toBe(true);
      expect(adminThread.root.unreadReplyCount).toBe(2);
      // The shared versioned Thread summary is unchanged by read state.
      expect(Object.keys(adminThread.root.thread ?? {}).sort()).toEqual([
        "lastReplyAt",
        "lastReplyAuthor",
        "replyCount",
        "version",
      ]);
      expect(adminThread.root.thread?.replyCount).toBe(3);
      expect(adminThread.root.thread?.version).toBe(3);

      const bobThread = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(bobThread.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root.message.id,
        participant: true,
        readSequence: 3,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 4,
        unreadReplyCount: 1,
        unreadMentionCount: 0,
      });
      expect(bobThread.root.threadParticipant).toBe(true);
      expect(bobThread.root.unreadReplyCount).toBe(1);

      const carolThread = await fetchThread(carol.client, room.channel.id, root.message.id);
      expect(carolThread.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root.message.id,
        participant: true,
        readSequence: 4,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 4,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });

      // Non-participants can read the Thread but have no participation, no
      // read position, and no unread indicator.
      const daveThread = await fetchThread(dave.client, room.channel.id, root.message.id);
      expect(daveThread.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root.message.id,
        participant: false,
        readSequence: null,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 4,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      expect(daveThread.root.threadParticipant).toBe(false);
      expect(daveThread.root.unreadReplyCount).toBe(0);
      expect(daveThread.root.thread?.replyCount).toBe(3);

      // Main-timeline root Messages carry the same viewer-specific indicators.
      const adminRoot = (await listMessages(admin.client, room.channel.id))[0];
      expect(adminRoot?.threadParticipant).toBe(true);
      expect(adminRoot?.unreadReplyCount).toBe(2);
      const bobRoot = (await listMessages(bob.client, room.channel.id))[0];
      expect(bobRoot?.threadParticipant).toBe(true);
      expect(bobRoot?.unreadReplyCount).toBe(1);
      const carolRoot = (await listMessages(carol.client, room.channel.id))[0];
      expect(carolRoot?.threadParticipant).toBe(true);
      expect(carolRoot?.unreadReplyCount).toBe(0);
      const daveRoot = (await listMessages(dave.client, room.channel.id))[0];
      expect(daveRoot?.threadParticipant).toBe(false);
      expect(daveRoot?.unreadReplyCount).toBe(0);
      // Reply DTOs carry viewer-neutral Thread fields; the parent state is on threadState.
      const replies = await fetchThread(admin.client, room.channel.id, root.message.id);
      for (const reply of replies.replies) {
        expect(reply.threadParticipant).toBe(false);
        expect(reply.unreadReplyCount).toBe(0);
        expect(reply.thread).toBeNull();
      }

      // Advancing part-way leaves later Replies unread; an older submission is a
      // safe no-op; a beyond-newest submission is capped at the Thread frontier.
      const partial = await markThreadRead(admin.client, room.channel.id, root.message.id, {
        sequence: 2,
      });
      expect(Object.keys(partial.response.json<object>())).toEqual(["threadState"]);
      expect(partial.response.headers.get("cache-control")).toBe("no-store");
      expect(partial.response.bodyText).not.toContain("@example.test");
      expect(partial.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root.message.id,
        participant: true,
        readSequence: 2,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 4,
        unreadReplyCount: 2,
        unreadMentionCount: 0,
      });
      const older = await markThreadRead(admin.client, room.channel.id, root.message.id, {
        sequence: 1,
      });
      expect(older.response.status).toBe(200);
      expect(older.threadState.readSequence).toBe(2);
      expect(older.threadState.unreadReplyCount).toBe(2);

      // An existing participant who Replies keeps their position (never moves
      // backward or resets to the new Reply); the own Reply is never unread.
      const laterReply = await sendReply(admin.client, room.channel.id, root.message.id, {
        body: "Admin second reply",
      });
      expect(laterReply.message.sequence).toBe(5);
      const afterOwnReply = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(afterOwnReply.threadState.readSequence).toBe(2);
      expect(afterOwnReply.threadState.latestSequence).toBe(5);
      expect(afterOwnReply.threadState.unreadReplyCount).toBe(2);
      // Bob's unread now includes Admin's Reply 5 as well as Carol's Reply 4.
      const bobAfter = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(bobAfter.threadState.unreadReplyCount).toBe(2);
      expect(bobAfter.threadState.latestSequence).toBe(5);

      const capped = await markThreadRead(admin.client, room.channel.id, root.message.id, {
        sequence: 999,
      });
      expect(capped.threadState.readSequence).toBe(5);
      expect(capped.threadState.unreadReplyCount).toBe(0);

      // Omitting the sequence advances to the newest Message; equal is a no-op.
      const bobNewest = await markThreadRead(bob.client, room.channel.id, root.message.id);
      expect(bobNewest.threadState.readSequence).toBe(5);
      expect(bobNewest.threadState.unreadReplyCount).toBe(0);

      // Marking a Thread read advances only the requesting Member.
      const bobAfterRead = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(bobAfterRead.threadState.unreadReplyCount).toBe(0);
      expect((await listMessages(admin.client, room.channel.id))[0]?.unreadReplyCount).toBe(0);
    });
  });

  it("excludes own Replies and Tombstones from Thread unread, never inflates Conversation unread, and clears only the Thread that was read", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-thread-unread", "Bob Thread Unread");
      const carol = await joinMember(app, admin.client, "carol-thread-unread", "Carol Thread Unread");
      const room = await createChannel(admin.client, {
        slug: "thread-unread-room",
        visibility: "public",
      });
      await joinRoom(bob.client, room.channel.id);
      await joinRoom(carol.client, room.channel.id);

      // Root (1) by Admin; Bob Reply (2); Carol Reply (3); Bob Reply (4).
      const root = await sendMessage(admin.client, room.channel.id, { body: "Root one" });
      await sendReply(bob.client, room.channel.id, root.message.id, { body: "Bob reply one" });
      const carolReply = await sendReply(carol.client, room.channel.id, root.message.id, {
        body: "Carol reply one",
      });
      await sendReply(bob.client, room.channel.id, root.message.id, { body: "Bob reply two" });

      // Admin: 3 unread Replies, 0 Conversation unread (own root; Replies never count).
      expect((await fetchThread(admin.client, room.channel.id, root.message.id)).threadState.unreadReplyCount).toBe(3);
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(0);
      // Bob: read position 2; only Carol's Reply (3) is unread. Conversation
      // unread counts Admin's root (1) and never the Replies.
      const bobBefore = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(bobBefore.threadState.unreadReplyCount).toBe(1);
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(1);

      // Tombstoning a Reply removes it from Thread unread for other participants
      // and changes the versioned Thread summary; Conversation unread is unaffected.
      const deleted = await deleteMessage(carol.client, carolReply.message.id);
      expect(deleted.rootThread?.replyCount).toBe(2);
      expect(deleted.rootThread?.version).toBe(4);
      expect((await fetchThread(admin.client, room.channel.id, root.message.id)).threadState.unreadReplyCount).toBe(2);
      expect((await fetchThread(bob.client, room.channel.id, root.message.id)).threadState.unreadReplyCount).toBe(0);
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(0);
      expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(1);

      // Reading the Conversation to the newest Message clears Conversation unread
      // but does not clear unrelated Thread unread.
      const adminConversationRead = await markConversationRead(admin.client, room.channel.id);
      expect(adminConversationRead.readState.unreadCount).toBe(0);
      expect(adminConversationRead.readState.readSequence).toBe(4);
      expect((await fetchThread(admin.client, room.channel.id, root.message.id)).threadState.unreadReplyCount).toBe(2);
      expect((await listMessages(admin.client, room.channel.id))[0]?.unreadReplyCount).toBe(2);
      const bobConversationRead = await markConversationRead(bob.client, room.channel.id);
      expect(bobConversationRead.readState.unreadCount).toBe(0);
      expect((await fetchThread(bob.client, room.channel.id, root.message.id)).threadState.unreadReplyCount).toBe(0);

      // A second Thread: Bob roots (5), Carol replies (6); Admin is not a participant.
      const secondRoot = await sendMessage(bob.client, room.channel.id, { body: "Root two" });
      await sendReply(carol.client, room.channel.id, secondRoot.message.id, {
        body: "Reply on root two",
      });
      const adminSecondThread = await fetchThread(admin.client, room.channel.id, secondRoot.message.id);
      expect(adminSecondThread.threadState.participant).toBe(false);
      expect(adminSecondThread.threadState.unreadReplyCount).toBe(0);
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);

      // A third Thread where Admin is root author: Bob replies (8).
      const thirdRoot = await sendMessage(admin.client, room.channel.id, { body: "Root three" });
      await sendReply(bob.client, room.channel.id, thirdRoot.message.id, { body: "Reply on root three" });

      // Reading Thread one clears only Thread one; Conversation unread (Bob's root
      // two) and Admin's unread Replies on Thread three remain.
      const rootOneRead = await markThreadRead(admin.client, room.channel.id, root.message.id, {
        sequence: 4,
      });
      expect(rootOneRead.threadState.unreadReplyCount).toBe(0);
      expect((await fetchThread(admin.client, room.channel.id, thirdRoot.message.id)).threadState.unreadReplyCount).toBe(1);
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);
      expect((await listMessages(admin.client, room.channel.id)).find((message) => message.id === root.message.id)?.unreadReplyCount).toBe(0);
      expect((await listMessages(admin.client, room.channel.id)).find((message) => message.id === thirdRoot.message.id)?.unreadReplyCount).toBe(1);

      // Reading Thread three clears that Thread only.
      const rootThreeRead = await markThreadRead(admin.client, room.channel.id, thirdRoot.message.id);
      expect(rootThreeRead.threadState.unreadReplyCount).toBe(0);
      expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);
      expect((await markConversationRead(admin.client, room.channel.id)).readState.unreadCount).toBe(0);

      // A Tombstoned root keeps its Thread and participant state readable; its
      // Replies still count toward participant Thread unread and never toward
      // Conversation unread. Carol's position is 3 (her Reply); Bob's later
      // Reply (4) and nothing else is unread for her.
      await deleteMessage(admin.client, root.message.id);
      const carolTombstoneThread = await fetchThread(carol.client, room.channel.id, root.message.id);
      expect(carolTombstoneThread.root.deletedAt).not.toBeNull();
      expect(carolTombstoneThread.root.threadParticipant).toBe(true);
      expect(carolTombstoneThread.root.unreadReplyCount).toBe(1);
      expect(carolTombstoneThread.threadState.readSequence).toBe(3);
      expect(carolTombstoneThread.threadState.unreadReplyCount).toBe(1);
      // Carol's Conversation unread (Bob's root two and Admin's root three; the
      // Tombstoned root one no longer counts) is unaffected by Thread reading.
      const carolConversationUnread = (await readConversationEntry(carol.client, room.channel.id))
        .unreadCount;
      expect(carolConversationUnread).toBe(2);
      const carolRead = await markThreadRead(carol.client, room.channel.id, root.message.id);
      expect(carolRead.threadState.readSequence).toBe(4);
      expect(carolRead.threadState.unreadReplyCount).toBe(0);
      expect((await readConversationEntry(carol.client, room.channel.id)).unreadCount).toBe(
        carolConversationUnread,
      );
      // The Tombstoned root no longer counts toward Conversation unread, but it
      // remains openable to read its Thread, and its Replies never count there.
      expect((await markConversationRead(carol.client, room.channel.id)).readState.unreadCount).toBe(0);
    });
  });

  it("tracks DM Thread participation and unread without inflating Conversation unread", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-dm-thread-read", "Bob DM Thread Read");
      const dm = await sendDirectMessage(admin.client, bob.session.user.id, {
        body: "DM root for Thread",
      });
      const dmId = dm.conversation.id;

      expect((await readConversationEntry(bob.client, dmId)).unreadCount).toBe(1);
      expect((await readConversationEntry(admin.client, dmId)).unreadCount).toBe(0);
      const bobReply = await sendReply(bob.client, dmId, dm.message.id, {
        body: "Bob DM reply",
      });
      expect(bobReply.message.sequence).toBe(2);

      // Bob starts at his own Reply (2); Admin starts at the root (1) and sees
      // Bob's Reply as unread. Conversation unread excludes Replies.
      const bobThread = await fetchThread(bob.client, dmId, dm.message.id);
      expect(bobThread.threadState.participant).toBe(true);
      expect(bobThread.threadState.readSequence).toBe(2);
      expect(bobThread.threadState.unreadReplyCount).toBe(0);
      const adminThread = await fetchThread(admin.client, dmId, dm.message.id);
      expect(adminThread.threadState.participant).toBe(true);
      expect(adminThread.threadState.readSequence).toBe(1);
      expect(adminThread.threadState.unreadReplyCount).toBe(1);
      expect(adminThread.root.unreadReplyCount).toBe(1);
      expect((await readConversationEntry(admin.client, dmId)).unreadCount).toBe(0);
      expect((await readConversationEntry(bob.client, dmId)).unreadCount).toBe(1);

      // Opening the Thread advances only Admin's Thread position; Bob's
      // Conversation unread (Admin's root) is unaffected by Admin's Thread read.
      const adminRead = await markThreadRead(admin.client, dmId, dm.message.id);
      expect(adminRead.threadState.readSequence).toBe(2);
      expect(adminRead.threadState.unreadReplyCount).toBe(0);
      expect((await readConversationEntry(bob.client, dmId)).unreadCount).toBe(1);
      expect((await readConversationEntry(admin.client, dmId)).unreadCount).toBe(0);
      expect((await markConversationRead(bob.client, dmId)).readState.unreadCount).toBe(0);
    });
  });
});

describe("POST /api/conversations/:conversationId/threads/:rootMessageId/read authorization and validation", () => {
  it("treats non-participants as a no-op and enforces Conversation access and Thread-root validation", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-thread-authz", "Bob Thread Authz");
      const carol = await joinMember(app, admin.client, "carol-thread-authz", "Carol Thread Authz");
      const dave = await joinMember(app, admin.client, "dave-thread-authz", "Dave Thread Authz");

      const room = await createChannel(admin.client, { slug: "thread-authz-room", visibility: "public" });
      await joinRoom(bob.client, room.channel.id);
      await joinRoom(dave.client, room.channel.id);
      const otherRoom = await createChannel(admin.client, {
        slug: "thread-authz-other",
        visibility: "public",
      });
      const privateRoom = await createChannel(admin.client, {
        slug: "thread-authz-private",
        visibility: "private",
      });
      const dm = await sendDirectMessage(admin.client, bob.session.user.id, {
        body: "DM thread authz",
      });

      // Promote Dave to Admin: Admins get no private-Channel or DM override.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${dave.session.user.id}`, {
            json: { role: "admin" },
          })
        ).status,
      ).toBe(200);

      const root = await sendMessage(admin.client, room.channel.id, { body: "Authz root" });
      const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Authz reply",
      });
      const otherRoot = await sendMessage(admin.client, otherRoom.channel.id, {
        body: "Other room root",
      });
      const privateRoot = await sendMessage(admin.client, privateRoom.channel.id, {
        body: "Private root",
      });
      await sendReply(admin.client, privateRoom.channel.id, privateRoot.message.id, {
        body: "Private reply",
      });
      const dmRoot = await sendMessage(admin.client, dm.conversation.id, {
        body: "DM root",
      });

      // Dave is a Conversation member but not a Thread participant: marking read
      // is a 200 no-op that leaves the non-participant state and counts intact.
      expect((await readConversationEntry(dave.client, room.channel.id)).unreadCount).toBe(1);
      const noop = await markThreadRead(dave.client, room.channel.id, root.message.id, {
        sequence: 2,
      });
      expect(noop.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root.message.id,
        participant: false,
        readSequence: null,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 2,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      const noopAgain = await postThreadRead(dave.client, room.channel.id, root.message.id, {
        sequence: 1,
      });
      expect(noopAgain.status).toBe(200);
      expect(noopAgain.json<{ threadState: { participant: boolean; readSequence: number | null } }>().threadState)
        .toMatchObject({ participant: false, readSequence: null });
      // The no-op did not change Dave's Conversation unread or another Member's state.
      expect((await readConversationEntry(dave.client, room.channel.id)).unreadCount).toBe(1);
      expect((await fetchThread(admin.client, room.channel.id, root.message.id)).threadState.unreadReplyCount).toBe(1);

      // Thread-root validation: unknown, Reply IDs, and foreign roots are all
      // the same thread_not_found; unknown/inaccessible Conversations are not-found
      // or member_required exactly like Thread reads.
      const unknownRoot = await postThreadRead(admin.client, room.channel.id, "msg_does_not_exist");
      expect(unknownRoot.status).toBe(404);
      expect(unknownRoot.json<ApiErrorBody>().error.code).toBe("thread_not_found");
      const replyAsRoot = await postThreadRead(admin.client, room.channel.id, reply.message.id);
      expect(replyAsRoot.status).toBe(404);
      expect(replyAsRoot.json<ApiErrorBody>().error.code).toBe("thread_not_found");
      const foreignRoot = await postThreadRead(admin.client, room.channel.id, otherRoot.message.id);
      expect(foreignRoot.status).toBe(404);
      expect(foreignRoot.json<ApiErrorBody>().error.code).toBe("thread_not_found");
      const unknownConversation = await postThreadRead(admin.client, "cnv_missing", root.message.id);
      expect(unknownConversation.status).toBe(404);
      expect(unknownConversation.json<ApiErrorBody>().error.code).toBe("channel_not_found");

      // Public non-member gets member_required.
      const publicNonMember = await postThreadRead(carol.client, room.channel.id, root.message.id);
      expect(publicNonMember.status).toBe(403);
      expect(publicNonMember.json<ApiErrorBody>().error.code).toBe("channel_member_required");

      // Private Channel and DM non-participants (including Admin Dave) get the
      // byte-identical not-found response as an unknown Conversation.
      const missing = await postThreadRead(dave.client, "cnv_missing", root.message.id);
      for (const [client, conversationId, rootId] of [
        [carol.client, privateRoom.channel.id, privateRoot.message.id],
        [dave.client, privateRoom.channel.id, privateRoot.message.id],
        [carol.client, dm.conversation.id, dmRoot.message.id],
        [dave.client, dm.conversation.id, dmRoot.message.id],
      ] as const) {
        const response = await postThreadRead(client, conversationId, rootId);
        expect(response.status).toBe(404);
        expect(response.bodyText).toBe(missing.bodyText);
      }

      // Admin (root author) and Bob (Reply author) can advance their own positions.
      expect((await postThreadRead(admin.client, room.channel.id, root.message.id)).status).toBe(200);
      expect((await postThreadRead(bob.client, room.channel.id, root.message.id)).status).toBe(200);
    });
  });

  it("rejects unauthenticated, disallowed-Origin, wrong-method, malformed, and invalid-body requests", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "thread-authz-validate", visibility: "public" });
      const root = await sendMessage(admin.client, room.channel.id, { body: "Validation root" });
      const path = `/api/conversations/${room.channel.id}/threads/${root.message.id}/read`;

      expect((await postThreadRead(app.client(), room.channel.id, root.message.id)).status).toBe(401);
      expect(
        (
          await postThreadRead(admin.client, room.channel.id, root.message.id, {
            origin: null,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await postThreadRead(admin.client, room.channel.id, root.message.id, {
            origin: "https://evil.example",
          })
        ).status,
      ).toBe(403);
      const getResponse = await admin.client.get(path);
      expect(getResponse.status).toBe(405);
      expect(getResponse.headers.get("allow")).toBe("POST");
      const malformed = await admin.client.post(path, {
        body: "{not-json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);

      for (const body of [
        { sequence: -1 },
        { sequence: 1.5 },
        { sequence: "1" },
        { userId: "usr_other" },
        { readSequence: 1 },
      ]) {
        const response = await postThreadRead(admin.client, room.channel.id, root.message.id, {
          body,
        });
        expect(response.status, JSON.stringify(body)).toBe(422);
        expect(response.json<ApiErrorBody>().error.code).toBe("validation_failed");
      }
      // None of the rejected requests advanced the root author's Thread position.
      const thread = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(thread.threadState.readSequence).toBe(1);
    });
  });
});
