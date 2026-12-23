import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  deleteMessage,
  fetchThread,
  joinViaInvite,
  markConversationRead,
  markThreadRead,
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
import type { ReadStateUpdatedEvent } from "../../src/shared/realtime";
import type {
  AuthSessionResponse,
  ConversationListResponse,
  ConversationReadState,
  MessageListResponse,
  ThreadReadState,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Read State Realtime Workspace",
  email: "admin-read-rt@example.test",
  handle: "admin-read-rt",
  displayName: "Admin Read RT",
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

async function readConversationEntry(
  client: HttpClient,
  conversationId: string,
): Promise<ConversationListResponse["conversations"][number]> {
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

async function closeAll(sockets: readonly AppWebSocket[]): Promise<void> {
  await Promise.all(sockets.map((socket) => socket.close()));
}

const PAYLOAD_KEYS = ["conversationId", "conversationReadState", "threadReadState"];
const CONVERSATION_READ_STATE_KEYS = [
  "conversationId",
  "latestSequence",
  "markedUnread",
  "readRevision",
  "readSequence",
  "unreadCount",
  "unreadMentionCount",
];
const THREAD_READ_STATE_KEYS = [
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

function expectReadStateEventKeys(event: ReadStateUpdatedEvent): void {
  expect(Object.keys(event.payload).sort()).toEqual(PAYLOAD_KEYS);
}

function conversationState(event: ReadStateUpdatedEvent): ConversationReadState | null {
  return event.payload.conversationReadState;
}

function threadState(event: ReadStateUpdatedEvent): ThreadReadState | null {
  return event.payload.threadReadState;
}

describe("read-state.updated realtime delivery", () => {
  it("delivers Conversation read states per User to all their tabs, never to the author or non-members", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-conv-rt", "Bob Conv RT");
      const carol = await joinMember(app, admin.client, "carol-conv-rt", "Carol Conv RT");
      const room = await createChannel(admin.client, { slug: "read-rt-room", visibility: "public" });
      await joinRoom(bob.client, room.channel.id);

      const adminTabA = await connectRealtime(app, admin.client);
      const adminTabB = await connectRealtime(app, admin.client);
      const bobTabA = await connectRealtime(app, bob.client);
      const bobTabB = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminTabA, adminTabB, bobTabA, bobTabB, carolSocket];
      try {
        const first = await sendMessage(admin.client, room.channel.id, {
          body: "SECRET_CONVERSATION_BODY_ONE",
        });

        // The author's tabs get message.created but never a read-state event for
        // their own Message; each of Bob's tabs gets Bob's unread state.
        for (const socket of [adminTabA, adminTabB]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === first.message.id,
          );
        }
        for (const socket of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) => candidate.payload.conversationId === room.channel.id,
          );
          expect(Object.keys(event).sort()).toEqual(["payload", "type"]);
          expectReadStateEventKeys(event);
          expect(conversationState(event)).toEqual({
            conversationId: room.channel.id,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 1,
            unreadCount: 1,
            unreadMentionCount: 0,
          });
          expect(threadState(event)).toBeNull();
          expect(Object.keys(conversationState(event) ?? {}).sort()).toEqual(
            CONVERSATION_READ_STATE_KEYS,
          );
        }

        // Bob marks read from tab A: both of Bob's tabs sync; Admin and Carol
        // receive nothing.
        const bobRead = await markConversationRead(bob.client, room.channel.id, { sequence: 1 });
        expect(bobRead.readState.unreadCount).toBe(0);
        for (const socket of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === room.channel.id &&
              candidate.payload.conversationReadState?.readSequence === 1,
          );
          expect(conversationState(event)).toEqual({
            conversationId: room.channel.id,
            readSequence: 1,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 1,
            unreadCount: 0,
            unreadMentionCount: 0,
          });
        }

        // Bob sends a root: Admin's tabs receive Admin's unread update; Bob's
        // tabs (author) receive none; Carol (non-member) receives nothing.
        const second = await sendMessage(bob.client, room.channel.id, {
          body: "SECRET_CONVERSATION_BODY_TWO",
        });
        for (const socket of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === second.message.id,
          );
        }
        for (const socket of [adminTabA, adminTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) => candidate.payload.conversationId === room.channel.id,
          );
          expect(conversationState(event)).toEqual({
            conversationId: room.channel.id,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 2,
            unreadCount: 1,
            unreadMentionCount: 0,
          });
        }

        // Bob marks read from his second tab: both tabs sync to the new frontier.
        await markConversationRead(bob.client, room.channel.id);
        for (const socket of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === room.channel.id &&
              candidate.payload.conversationReadState?.readSequence === 2,
          );
          expect(conversationState(event)).toEqual({
            conversationId: room.channel.id,
            readSequence: 2,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 2,
            unreadCount: 0,
            unreadMentionCount: 0,
          });
        }

        // A #general fence proves the non-member and author sockets are live and
        // proves read-state events never leak another Member's unread counts.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after read-state checks",
        });
        for (const socket of sockets) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
        }
        const readStateEvents = sockets.flatMap((socket) =>
          realtimeEventsOfType(socket, "read-state.updated"),
        );
        expect(
          readStateEvents.filter(
            (event) => event.payload.conversationId === room.channel.id,
          ).every((event) => typeof event.payload.conversationReadState?.unreadCount === "number"),
        ).toBe(true);
        expect(
          realtimeEventsOfType(carolSocket, "read-state.updated").filter(
            (event) => event.payload.conversationId === room.channel.id,
          ),
        ).toEqual([]);
        // Admin's only room read-state event is the unread update from Bob's
        // root; Bob's later read events never reach Admin's sockets.
        const adminRoomReadStates = realtimeEventsOfType(adminTabA, "read-state.updated").filter(
          (event) => event.payload.conversationId === room.channel.id,
        );
        expect(adminRoomReadStates).toHaveLength(1);
        expect(conversationState(adminRoomReadStates[0]!)).toEqual({
          conversationId: room.channel.id,
          readSequence: 0,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 2,
          unreadCount: 1,
          unreadMentionCount: 0,
        });
        // Bob's own root never produces a read-state event for Bob.
        expect(
          realtimeEventsOfType(bobTabA, "read-state.updated").filter(
            (event) =>
              event.payload.conversationId === room.channel.id &&
              event.payload.conversationReadState?.latestSequence === 2 &&
              event.payload.conversationReadState.unreadCount === 1,
          ),
        ).toEqual([]);
        expect(JSON.stringify(readStateEvents)).not.toContain("@example.test");
        expect(JSON.stringify(readStateEvents)).not.toContain("SECRET_CONVERSATION_BODY");
        expect(JSON.stringify(readStateEvents)).not.toContain("Fence after read");

        // Admin's unread state is unchanged by Bob's reads and is reported by HTTP.
        expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);
        expect((await readConversationEntry(bob.client, room.channel.id)).unreadCount).toBe(0);
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("delivers Thread read states only to participants, excluding the Reply author, and updates on Reply Tombstones and Thread reads", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-thread-rt", "Bob Thread RT");
      const carol = await joinMember(app, admin.client, "carol-thread-rt", "Carol Thread RT");
      const room = await createChannel(admin.client, { slug: "thread-read-rt-room", visibility: "public" });
      await joinRoom(bob.client, room.channel.id);
      await joinRoom(carol.client, room.channel.id);

      const adminTabA = await connectRealtime(app, admin.client);
      const adminTabB = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminTabA, adminTabB, bobSocket, carolSocket];
      try {
        const root = await sendMessage(admin.client, room.channel.id, { body: "Thread root RT" });
        for (const socket of sockets) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === root.message.id,
          );
        }

        // Bob replies: Admin (root author) gets Thread state read 1 with one
        // unread Reply; Bob (Reply author) and Carol (non-participant) get none.
        const bobReply = await sendReply(bob.client, room.channel.id, root.message.id, {
          body: "Bob live reply",
        });
        for (const socket of [adminTabA, adminTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) => candidate.payload.threadReadState?.rootMessageId === root.message.id,
          );
          expectReadStateEventKeys(event);
          expect(conversationState(event)).toBeNull();
          expect(threadState(event)).toEqual({
            conversationId: room.channel.id,
            rootMessageId: root.message.id,
            participant: true,
            readSequence: 1,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 2,
            unreadReplyCount: 1,
            unreadMentionCount: 0,
          });
          expect(Object.keys(threadState(event) ?? {}).sort()).toEqual(THREAD_READ_STATE_KEYS);
        }
        for (const socket of [bobSocket, carolSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === bobReply.message.id,
          );
          expect(
            realtimeEventsOfType(socket, "read-state.updated").filter(
              (event) => event.payload.threadReadState?.rootMessageId === root.message.id,
            ),
          ).toEqual([]);
        }

        // Admin opens/reads the Thread: both Admin tabs sync; Bob and Carol get nothing.
        const adminThreadRead = await markThreadRead(admin.client, room.channel.id, root.message.id, {
          sequence: 2,
        });
        expect(adminThreadRead.threadState.unreadReplyCount).toBe(0);
        for (const socket of [adminTabA, adminTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === root.message.id &&
              candidate.payload.threadReadState.readSequence === 2,
          );
          expect(threadState(event)).toEqual({
            conversationId: room.channel.id,
            rootMessageId: root.message.id,
            participant: true,
            readSequence: 2,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 2,
            unreadReplyCount: 0,
            unreadMentionCount: 0,
          });
        }
        for (const socket of [bobSocket, carolSocket]) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(
            realtimeEventsOfType(socket, "read-state.updated").filter(
              (event) =>
                event.payload.threadReadState?.rootMessageId === root.message.id &&
                event.payload.threadReadState.readSequence === 2 &&
                event.payload.threadReadState.unreadReplyCount === 0,
            ),
          ).toEqual([]);
        }

        // Carol replies: both Admin and Bob (participants) get their own unread
        // state; Carol (author) gets none.
        const carolReply = await sendReply(carol.client, room.channel.id, root.message.id, {
          body: "Carol live reply",
        });
        for (const socket of [adminTabA, adminTabB, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === root.message.id &&
              candidate.payload.threadReadState?.latestSequence === 3,
          );
        }
        const adminCarolState = threadState(
          realtimeEventsOfType(adminTabA, "read-state.updated").find(
            (event) => event.payload.threadReadState?.latestSequence === 3,
          )!,
        );
        expect(adminCarolState).toEqual({
          conversationId: room.channel.id,
          rootMessageId: root.message.id,
          participant: true,
          readSequence: 2,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 3,
          unreadReplyCount: 1,
          unreadMentionCount: 0,
        });
        const bobCarolState = threadState(
          realtimeEventsOfType(bobSocket, "read-state.updated").find(
            (event) => event.payload.threadReadState?.latestSequence === 3,
          )!,
        );
        expect(bobCarolState).toEqual({
          conversationId: room.channel.id,
          rootMessageId: root.message.id,
          participant: true,
          readSequence: 2,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 3,
          unreadReplyCount: 1,
          unreadMentionCount: 0,
        });
        await waitForRealtimeEvent(
          carolSocket,
          "message.created",
          (event) => event.payload.message.id === carolReply.message.id,
        );
        expect(
          realtimeEventsOfType(carolSocket, "read-state.updated").filter(
            (event) => event.payload.threadReadState?.rootMessageId === root.message.id,
          ),
        ).toEqual([]);

        // Bob marks the Thread read to newest: Bob's state clears, Admin's does not.
        await markThreadRead(bob.client, room.channel.id, root.message.id);
        const bobMarked = await waitForRealtimeEvent(
          bobSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.threadReadState?.rootMessageId === root.message.id &&
            candidate.payload.threadReadState.readSequence === 3,
        );
        expect(threadState(bobMarked)).toEqual({
          conversationId: room.channel.id,
          rootMessageId: root.message.id,
          participant: true,
          readSequence: 3,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 3,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        });
        expect((await fetchThread(admin.client, room.channel.id, root.message.id)).threadState.unreadReplyCount).toBe(1);

        // Carol deletes her Reply: Admin's Thread unread drops to 0 and Bob gets
        // his own (already 0) state; Carol (the Reply author) receives no read-state event.
        await deleteMessage(carol.client, carolReply.message.id);
        const adminAfterDelete = await waitForRealtimeEvent(
          adminTabA,
          "read-state.updated",
          (candidate) =>
            candidate.payload.threadReadState?.rootMessageId === root.message.id &&
            candidate.payload.threadReadState.readSequence === 2 &&
            candidate.payload.threadReadState.latestSequence === 3 &&
            candidate.payload.threadReadState.unreadReplyCount === 0,
        );
        expect(threadState(adminAfterDelete)).toEqual({
          conversationId: room.channel.id,
          rootMessageId: root.message.id,
          participant: true,
          readSequence: 2,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 3,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        });
        expect(
          realtimeEventsOfType(carolSocket, "read-state.updated").filter(
            (event) => event.payload.threadReadState?.rootMessageId === root.message.id,
          ),
        ).toEqual([]);

        // Deleting the root emits Conversation read-state updates (never Thread
        // state) to other members only; Admin (author) gets none.
        await deleteMessage(admin.client, root.message.id);
        const bobAfterRootDelete = await waitForRealtimeEvent(
          bobSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === room.channel.id &&
            candidate.payload.conversationReadState !== null &&
            candidate.payload.conversationReadState.latestSequence === 3,
        );
        expect(bobAfterRootDelete.payload.threadReadState).toBeNull();
        expect(conversationState(bobAfterRootDelete)).toEqual({
          conversationId: room.channel.id,
          readSequence: 0,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 3,
          unreadCount: 0,
          unreadMentionCount: 0,
        });
        await waitForRealtimeEvent(
          adminTabA,
          "message.deleted",
          (event) => event.payload.message.id === root.message.id,
        );
        expect(
          realtimeEventsOfType(adminTabA, "read-state.updated").filter(
            (event) =>
              event.payload.conversationId === room.channel.id &&
              event.payload.conversationReadState?.latestSequence === 3 &&
              event.payload.conversationReadState.unreadCount === 0,
          ),
        ).toEqual([]);
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("delivers DM creation and reply read states only to the two fixed participants", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-dm-rt", "Bob DM RT");
      const carol = await joinMember(app, admin.client, "carol-dm-rt", "Carol DM RT");

      const adminTabA = await connectRealtime(app, admin.client);
      const adminTabB = await connectRealtime(app, admin.client);
      const bobTabA = await connectRealtime(app, bob.client);
      const bobTabB = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminTabA, adminTabB, bobTabA, bobTabB, carolSocket];
      try {
        const first = await sendDirectMessage(admin.client, bob.session.user.id, {
          body: "DM read-state root",
        });
        const dmId = first.conversation.id;

        // Bob's tabs get the recipient's unread Conversation read state; Admin
        // (creator/author) gets none. Conversation.updated still carries Bob's unread count.
        for (const socket of [bobTabA, bobTabB]) {
          const bobConversation = await waitForRealtimeEvent(
            socket,
            "conversation.updated",
            (candidate) => candidate.payload.conversationId === dmId,
          );
          expect(bobConversation.payload.conversation?.unreadCount).toBe(1);
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) => candidate.payload.conversationId === dmId,
          );
          expect(conversationState(event)).toEqual({
            conversationId: dmId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 1,
            unreadCount: 1,
            unreadMentionCount: 0,
          });
          expect(threadState(event)).toBeNull();
        }
        for (const socket of [adminTabA, adminTabB]) {
          await waitForRealtimeEvent(
            socket,
            "conversation.updated",
            (candidate) => candidate.payload.conversationId === dmId,
          );
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === first.message.id,
          );
          expect(
            realtimeEventsOfType(socket, "read-state.updated").filter(
              (event) => event.payload.conversationId === dmId,
            ),
          ).toEqual([]);
        }

        // Bob reads the DM: both Bob tabs sync; Admin's tabs (creator at first
        // Message) already had no unread and receive nothing.
        await markConversationRead(bob.client, dmId, { sequence: 1 });
        for (const socket of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === dmId &&
              candidate.payload.conversationReadState?.readSequence === 1,
          );
          expect(conversationState(event)?.unreadCount).toBe(0);
        }

        // Bob sends a DM root (2): Admin's tabs get unread 1; Bob's tabs get none.
        const second = await sendMessage(bob.client, dmId, { body: "Bob DM root RT" });
        for (const socket of [adminTabA, adminTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "read-state.updated",
            (candidate) => candidate.payload.conversationId === dmId,
          );
          expect(conversationState(event)).toEqual({
            conversationId: dmId,
            readSequence: 1,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 2,
            unreadCount: 1,
            unreadMentionCount: 0,
          });
        }
        for (const socket of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === second.message.id,
          );
          expect(
            realtimeEventsOfType(socket, "read-state.updated").filter(
              (event) =>
                event.payload.conversationId === dmId &&
                event.payload.conversationReadState?.latestSequence === 2,
            ),
          ).toEqual([]);
        }

        // Non-participant Carol receives no DM events at all; a #general fence
        // proves her socket is live and no DM read state leaked to her.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after DM read state",
        });
        await waitForRealtimeEvent(
          carolSocket,
          "message.created",
          (event) => event.payload.message.id === fence.message.id,
        );
        expect(
          realtimeEventsOfType(carolSocket, "read-state.updated").filter(
            (event) => event.payload.conversationId === dmId,
          ),
        ).toEqual([]);
        expect(
          realtimeEventsOfType(carolSocket, "message.created").filter(
            (event) => event.payload.conversationId === dmId,
          ),
        ).toEqual([]);
        expect(JSON.stringify(realtimeEventsOfType(carolSocket, "read-state.updated"))).not.toContain(
          "DM read-state root",
        );
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("syncs read state across tabs, does not replay missed events on reconnect, and persists read positions across restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-read-state-restart-"));
    try {
      const bobEmail = "bob-read-persist@example.test";
      const bobHandle = "bob-read-persist";
      let bobPassword = uniquePassword("bob-read-persist");
      let roomId = "";

      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        const bob = await joinMember(first, admin.client, bobHandle, "Bob Read Persist");
        bobPassword = bob.password;
        const room = await createChannel(admin.client, { slug: "read-persist-room", visibility: "public" });
        roomId = room.channel.id;
        await joinRoom(bob.client, room.channel.id);

        const adminTabA = await connectRealtime(first, admin.client);
        const adminTabB = await connectRealtime(first, admin.client);
        try {
          const bobRoot = await sendMessage(bob.client, room.channel.id, { body: "Bob root one" });
          for (const socket of [adminTabA, adminTabB]) {
            const event = await waitForRealtimeEvent(
              socket,
              "read-state.updated",
              (candidate) => candidate.payload.conversationId === room.channel.id,
            );
            expect(conversationState(event)?.unreadCount).toBe(1);
          }

          // Marking read in tab A syncs tab B (and tab A) to the same state.
          await markConversationRead(admin.client, room.channel.id, { sequence: 1 });
          for (const socket of [adminTabA, adminTabB]) {
            const event = await waitForRealtimeEvent(
              socket,
              "read-state.updated",
              (candidate) =>
                candidate.payload.conversationId === room.channel.id &&
                candidate.payload.conversationReadState?.readSequence === 1,
            );
            expect(conversationState(event)?.unreadCount).toBe(0);
          }

          // Tab B goes offline; a new root arrives while it is disconnected.
          await adminTabB.close();
          await sendMessage(bob.client, room.channel.id, { body: "Bob root two" });
          const offlineEvent = await waitForRealtimeEvent(
            adminTabA,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === room.channel.id &&
              candidate.payload.conversationReadState?.latestSequence === 2,
          );
          expect(conversationState(offlineEvent)?.unreadCount).toBe(1);

          // Reconnecting does not replay the missed read-state event; HTTP
          // re-fetch is authoritative.
          const adminTabB2 = await connectRealtime(first, admin.client);
          const fence = await sendMessage(bob.client, admin.session.generalChannel.id, {
            body: "Fence after reconnect",
          });
          await waitForRealtimeEvent(
            adminTabB2,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
          expect(
            realtimeEventsOfType(adminTabB2, "read-state.updated").filter(
              (event) => event.payload.conversationId === room.channel.id,
            ),
          ).toEqual([]);
          await waitForRealtimeEvent(
            adminTabB2,
            "read-state.updated",
            (event) => event.payload.conversationId === admin.session.generalChannel.id,
          );
          expect((await readConversationEntry(admin.client, room.channel.id)).unreadCount).toBe(1);
          const messages = await admin.client.get(
            `/api/conversations/${room.channel.id}/messages`,
          );
          expect(messages.json<MessageListResponse>().messages).toHaveLength(2);

          // Reading again from the reconnected tab updates both sockets.
          await markConversationRead(admin.client, room.channel.id, { sequence: 2 });
          for (const socket of [adminTabA, adminTabB2]) {
            const event = await waitForRealtimeEvent(
              socket,
              "read-state.updated",
              (candidate) =>
                candidate.payload.conversationId === room.channel.id &&
                candidate.payload.conversationReadState?.readSequence === 2,
            );
            expect(conversationState(event)?.unreadCount).toBe(0);
          }

          // Seed a Thread and mark it read before the restart: Admin roots (3),
          // Bob replies (4), Admin reads the Thread to newest (4).
          const root = await sendMessage(admin.client, room.channel.id, { body: "Thread root persist" });
          const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
            body: "Bob reply persist",
          });
          expect([root.message.sequence, reply.message.sequence]).toEqual([3, 4]);
          const threadRead = await markThreadRead(admin.client, room.channel.id, root.message.id, {
            sequence: 4,
          });
          expect(threadRead.threadState).toMatchObject({
            participant: true,
            readSequence: 4,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 4,
            unreadReplyCount: 0,
          });
          await adminTabB2.close();
          await adminTabA.close();
        } catch (error) {
          await Promise.all([adminTabA.close(), adminTabB.close()]);
          throw error;
        }
      } finally {
        await first.stop();
      }

      const second = await startApp({ dataDir });
      try {
        const adminLogin = second.client();
        const adminSignIn = await adminLogin.post("/api/auth/login", {
          json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
        });
        expect(adminSignIn.status).toBe(200);
        const adminSession = adminSignIn.json<AuthSessionResponse>();

        // Admin's Conversation read position (2) and Thread read position (4)
        // survived the restart; the Thread's own Reply is not unread.
        expect((await readConversationEntry(adminLogin, roomId)).unreadCount).toBe(0);
        const timeline = await adminLogin.get(`/api/conversations/${roomId}/messages`);
        expect(timeline.status).toBe(200);
        const roots = timeline.json<MessageListResponse>().messages;
        const root = roots.find((message) => message.body === "Thread root persist");
        expect(root).toBeDefined();
        expect(root?.unreadReplyCount).toBe(0);
        const thread = await fetchThread(adminLogin, roomId, root!.id);
        expect(thread.threadState).toEqual({
          conversationId: roomId,
          rootMessageId: root!.id,
          participant: true,
          readSequence: 4,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 4,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        });

        // Bob's read position was never advanced (0): Admin's Thread root is
        // Unread for Bob, while Bob's own roots and Reply are not.
        const bobLogin = second.client();
        const bobSignIn = await bobLogin.post("/api/auth/login", {
          json: { email: bobEmail, password: bobPassword },
        });
        expect(bobSignIn.status).toBe(200);
        expect((await readConversationEntry(bobLogin, roomId)).unreadCount).toBe(1);
        const bobThread = await fetchThread(bobLogin, roomId, root!.id);
        expect(bobThread.threadState.participant).toBe(true);
        expect(bobThread.threadState.readSequence).toBe(4);
        expect(bobThread.threadState.unreadReplyCount).toBe(0);
        // A read-state event after restart reaches the signed-in Member's tabs.
        const adminSocket = await connectRealtime(second, adminLogin);
        try {
          const read = await markConversationRead(adminLogin, roomId, { sequence: 4 });
          expect(read.readState.readSequence).toBe(4);
          const event = await waitForRealtimeEvent(
            adminSocket,
            "read-state.updated",
            (candidate) => candidate.payload.conversationId === roomId,
          );
          expect(conversationState(event)).toEqual({
            conversationId: roomId,
            readSequence: 4,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 4,
            unreadCount: 0,
            unreadMentionCount: 0,
          });
          expect(adminSession.user.id).toBeTruthy();
        } finally {
          await adminSocket.close();
        }
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps existing session.revoked and conversation.updated behavior intact alongside read-state events", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin.client, "bob-still-rt", "Bob Still RT");
      const room = await createChannel(admin.client, { slug: "still-rt-room", visibility: "public" });
      const bobSocket = await connectRealtime(app, bob.client);
      const adminSocket = await connectRealtime(app, admin.client);
      try {
        // Joining still delivers the per-User Conversation summary with a real
        // unread count (0, initialized at the newest sequence).
        const seedRoot = await sendMessage(admin.client, room.channel.id, { body: "Seed before join" });
        await waitForRealtimeEvent(
          adminSocket,
          "message.created",
          (event) => event.payload.message.id === seedRoot.message.id,
        );
        expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
        const joined = await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (event) => event.payload.conversationId === room.channel.id,
        );
        expect(joined.payload.conversation?.unreadCount).toBe(0);
        expect(joined.payload.conversation?.lastActivityAt).toBe(seedRoot.message.createdAt);

        // Logout still sends session.revoked and closes the socket.
        const logout = await bob.client.post("/api/auth/logout");
        expect(logout.status).toBe(200);
        const revoked = await waitForRealtimeEvent(
          bobSocket,
          "session.revoked",
          (event) => event.payload.reason === "session_revoked",
        );
        expect(revoked.payload.reason).toBe("session_revoked");
      } finally {
        await closeAll([bobSocket, adminSocket]);
      }
    });
  });
});
