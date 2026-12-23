import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  connectRealtime,
  createChannel,
  deleteMessage,
  editMessage,
  fetchMentions,
  fetchThread,
  markConversationRead,
  markThreadRead,
  realtimeEventsOfType,
  sendMessage,
  sendReply,
  startApp,
  waitForRealtimeEvent,
  type AppWebSocket,
  type RunningApp,
} from "../harness";
import {
  addToChannel,
  conversationSummaryFor,
  inviteMentionMember,
  setupMentionAdmin,
} from "./mention-fixtures";
import type { AuthSessionResponse } from "../../src/shared/api";

async function withApp<T>(fn: (app: RunningApp) => Promise<T>): Promise<T> {
  const app = await startApp();
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function closeAll(sockets: readonly AppWebSocket[]): Promise<void> {
  await Promise.all(sockets.map((socket) => socket.close().catch(() => undefined)));
}

function readStatesOn(socket: AppWebSocket, conversationId: string) {
  return realtimeEventsOfType(socket, "read-state.updated").filter(
    (event) => event.payload.conversationId === conversationId,
  );
}

describe("live mention counts, participation, and read-state delivery", () => {
  it("delivers mention counts and Thread participation only to affected Users' tabs across sends, edits, deletes, and reads", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mentions Realtime", "admin-rt");
      const bob = await inviteMentionMember(app, admin.client, "bob-rt", {
        handle: "bob-rt",
        displayName: "Bob RT",
      });
      const carol = await inviteMentionMember(app, admin.client, "carol-rt", {
        handle: "carol-rt",
        displayName: "Carol RT",
      });
      const room = await createChannel(admin.client, {
        slug: "mention-rt-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await addToChannel(admin.client, room.channel.id, carol.user.id);
      const roomId = room.channel.id;

      const adminSocket = await connectRealtime(app, admin.client);
      const bobTabA = await connectRealtime(app, bob.client);
      const bobTabB = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminSocket, bobTabA, bobTabB, carolSocket];
      try {
        // A root Mention updates Bob's tabs' unread mention count; Carol gets
        // her own count (0) and the author gets no read-state event.
        const rootA = await sendMessage(admin.client, roomId, { body: "Root ping @bob-rt" });
        for (const tab of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            tab,
            "message.created",
            (event) => event.payload.message.id === rootA.message.id,
          );
          const event = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 1,
          );
          expect(event.payload.threadReadState).toBeNull();
          expect(event.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 1,
            unreadCount: 1,
            unreadMentionCount: 1,
          });
        }
        await waitForRealtimeEvent(
          carolSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === roomId &&
            candidate.payload.conversationReadState?.latestSequence === 1,
        );
        expect(
          readStatesOn(carolSocket, roomId).every(
            (event) => event.payload.conversationReadState?.unreadMentionCount === 0,
          ),
        ).toBe(true);
        await sleep(100);
        expect(readStatesOn(adminSocket, roomId)).toEqual([]);

        // Plain root: unread count advances without a mention count.
        const plainRoot = await sendMessage(admin.client, roomId, { body: "Plain root" });
        for (const tab of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 2,
          );
          expect(event.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 2,
            unreadCount: 2,
            unreadMentionCount: 1,
          });
        }
        await waitForRealtimeEvent(
          carolSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === roomId &&
            candidate.payload.conversationReadState?.latestSequence === 2,
        );

        // A Reply Mention creates Thread participation for Bob (position 2),
        // updates his Thread and Conversation mention counts on both tabs, and
        // gives Admin only his own Thread state (no mention counts).
        const replyB = await sendReply(carol.client, roomId, plainRoot.message.id, {
          body: "Reply ping @bob-rt",
        });
        for (const tab of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            tab,
            "message.created",
            (event) => event.payload.message.id === replyB.message.id,
          );
          const threadEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === plainRoot.message.id &&
              candidate.payload.threadReadState.latestSequence === 3 &&
              candidate.payload.threadReadState.unreadMentionCount === 1,
          );
          expect(threadEvent.payload.conversationReadState).toBeNull();
          expect(threadEvent.payload.threadReadState).toEqual({
            conversationId: roomId,
            rootMessageId: plainRoot.message.id,
            participant: true,
            readSequence: 2,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 3,
            unreadReplyCount: 1,
            unreadMentionCount: 1,
          });
          const conversationEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 3,
          );
          expect(conversationEvent.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 3,
            unreadCount: 2,
            unreadMentionCount: 2,
          });
        }
        await waitForRealtimeEvent(
          adminSocket,
          "message.created",
          (event) => event.payload.message.id === replyB.message.id,
        );
        const adminThreadEvent = await waitForRealtimeEvent(
          adminSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.threadReadState?.rootMessageId === plainRoot.message.id &&
            candidate.payload.threadReadState.latestSequence === 3,
        );
        expect(adminThreadEvent.payload.conversationReadState).toBeNull();
        expect(adminThreadEvent.payload.threadReadState).toMatchObject({
          participant: true,
          readSequence: 2,
          unreadReplyCount: 1,
          unreadMentionCount: 0,
        });
        await sleep(100);
        expect(
          readStatesOn(carolSocket, roomId).filter(
            (event) =>
              event.payload.threadReadState?.rootMessageId === plainRoot.message.id ||
              event.payload.conversationReadState?.latestSequence === 3,
          ),
        ).toEqual([]);
        expect(
          realtimeEventsOfType(adminSocket, "read-state.updated").every(
            (event) => (event.payload.conversationReadState?.unreadMentionCount ?? 0) === 0,
          ),
        ).toBe(true);

        // Reply edit adds a Mention: Bob becomes a participant in the Thread at
        // position 4; only Bob's tabs receive the Updated Conversation and
        // Thread state.
        const editRoot = await sendMessage(admin.client, roomId, { body: "Editable root" });
        for (const tab of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 4,
          );
          expect(event.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 4,
            unreadCount: 3,
            unreadMentionCount: 2,
          });
        }
        await waitForRealtimeEvent(
          carolSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === roomId &&
            candidate.payload.conversationReadState?.latestSequence === 4,
        );
        const editReply = await sendReply(admin.client, roomId, editRoot.message.id, {
          body: "Editable reply",
        });
        for (const tab of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            tab,
            "message.created",
            (event) => event.payload.message.id === editReply.message.id,
          );
        }
        await sleep(100);
        for (const tab of [bobTabA, bobTabB]) {
          expect(
            readStatesOn(tab, roomId).filter(
              (event) => event.payload.threadReadState?.rootMessageId === editRoot.message.id,
            ),
          ).toEqual([]);
        }
        const adminReadStatesBeforeEdit = realtimeEventsOfType(adminSocket, "read-state.updated").length;
        const carolReadStatesBeforeEdit = realtimeEventsOfType(carolSocket, "read-state.updated").length;

        await editMessage(admin.client, editReply.message.id, {
          body: "Editable reply ping @bob-rt",
        });
        for (const tab of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            tab,
            "message.updated",
            (candidate) =>
              candidate.payload.message.id === editReply.message.id &&
              candidate.payload.message.mentions.length === 1,
          );
          const conversationEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 5 &&
              candidate.payload.conversationReadState.unreadMentionCount === 3,
          );
          expect(conversationEvent.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 5,
            unreadCount: 3,
            unreadMentionCount: 3,
          });
          const threadEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === editRoot.message.id &&
              candidate.payload.threadReadState.participant === true,
          );
          expect(threadEvent.payload.threadReadState).toEqual({
            conversationId: roomId,
            rootMessageId: editRoot.message.id,
            participant: true,
            readSequence: 4,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 5,
            unreadReplyCount: 1,
            unreadMentionCount: 1,
          });
        }
        await waitForRealtimeEvent(
          adminSocket,
          "message.updated",
          (event) => event.payload.message.id === editReply.message.id,
        );
        await waitForRealtimeEvent(
          carolSocket,
          "message.updated",
          (event) => event.payload.message.id === editReply.message.id,
        );
        await sleep(100);
        expect(realtimeEventsOfType(adminSocket, "read-state.updated")).toHaveLength(
          adminReadStatesBeforeEdit,
        );
        expect(realtimeEventsOfType(carolSocket, "read-state.updated")).toHaveLength(
          carolReadStatesBeforeEdit,
        );

        // Removing the Mention releases Bob's Thread participation and clears
        // the mention unread count on both of his tabs.
        await editMessage(admin.client, editReply.message.id, {
          body: "Editable reply no mention",
        });
        for (const tab of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            tab,
            "message.updated",
            (candidate) =>
              candidate.payload.message.id === editReply.message.id &&
              candidate.payload.message.mentions.length === 0,
          );
          const conversationEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 5 &&
              candidate.payload.conversationReadState.unreadMentionCount === 2,
          );
          expect(conversationEvent.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 5,
            unreadCount: 3,
            unreadMentionCount: 2,
          });
          const threadEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === editRoot.message.id &&
              candidate.payload.threadReadState.participant === false,
          );
          expect(threadEvent.payload.threadReadState).toEqual({
            conversationId: roomId,
            rootMessageId: editRoot.message.id,
            participant: false,
            readSequence: null,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 5,
            unreadReplyCount: 0,
            unreadMentionCount: 0,
          });
        }

        // Deleting a mentioning root removes its Mentions and Bob's
        // mention-only participation; Bob's tabs receive the updated
        // Conversation count and a non-participant Thread state.
        const tombRoot = await sendMessage(admin.client, roomId, {
          body: "Delete ping @bob-rt",
        });
        for (const tab of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 6 &&
              candidate.payload.conversationReadState.unreadMentionCount === 3,
          );
          expect(event.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 6,
            unreadCount: 4,
            unreadMentionCount: 3,
          });
        }
        await waitForRealtimeEvent(
          carolSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === roomId &&
            candidate.payload.conversationReadState?.latestSequence === 6 &&
            candidate.payload.conversationReadState.unreadCount === 4,
        );
        const adminReadStatesBeforeRootDelete = realtimeEventsOfType(
          adminSocket,
          "read-state.updated",
        ).length;
        await deleteMessage(admin.client, tombRoot.message.id);
        for (const tab of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            tab,
            "message.deleted",
            (event) => event.payload.message.id === tombRoot.message.id,
          );
          const conversationEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 6 &&
              candidate.payload.conversationReadState.unreadMentionCount === 2,
          );
          expect(conversationEvent.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 6,
            unreadCount: 3,
            unreadMentionCount: 2,
          });
          const threadEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === tombRoot.message.id,
          );
          expect(threadEvent.payload.threadReadState).toEqual({
            conversationId: roomId,
            rootMessageId: tombRoot.message.id,
            participant: false,
            readSequence: null,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 6,
            unreadReplyCount: 0,
            unreadMentionCount: 0,
          });
        }
        await waitForRealtimeEvent(
          carolSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === roomId &&
            candidate.payload.conversationReadState?.latestSequence === 6 &&
            candidate.payload.conversationReadState.unreadCount === 3,
        );
        await sleep(100);
        expect(realtimeEventsOfType(adminSocket, "read-state.updated")).toHaveLength(
          adminReadStatesBeforeRootDelete,
        );

        // Deleting a mentioning Reply updates Bob's Thread and Conversation
        // mention counts and the root's unread Reply count; Admin gets only his
        // own Thread state.
        const tombReply = await sendReply(carol.client, roomId, plainRoot.message.id, {
          body: "Delete reply ping @bob-rt",
        });
        for (const tab of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            tab,
            "message.created",
            (event) => event.payload.message.id === tombReply.message.id,
          );
          const conversationEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 7 &&
              candidate.payload.conversationReadState.unreadMentionCount === 3,
          );
          expect(conversationEvent.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 7,
            unreadCount: 3,
            unreadMentionCount: 3,
          });
          const threadEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === plainRoot.message.id &&
              candidate.payload.threadReadState.latestSequence === 7 &&
              candidate.payload.threadReadState.unreadMentionCount === 2,
          );
          expect(threadEvent.payload.threadReadState).toEqual({
            conversationId: roomId,
            rootMessageId: plainRoot.message.id,
            participant: true,
            readSequence: 2,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 7,
            unreadReplyCount: 2,
            unreadMentionCount: 2,
          });
        }
        await waitForRealtimeEvent(
          adminSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.threadReadState?.rootMessageId === plainRoot.message.id &&
            candidate.payload.threadReadState.latestSequence === 7,
        );
        const adminThreadBeforeReplyDelete = readStatesOn(adminSocket, roomId).length;
        const carolReadStatesBeforeReplyDelete = realtimeEventsOfType(
          carolSocket,
          "read-state.updated",
        ).length;
        await deleteMessage(carol.client, tombReply.message.id);
        for (const tab of [bobTabA, bobTabB]) {
          await waitForRealtimeEvent(
            tab,
            "message.deleted",
            (event) => event.payload.message.id === tombReply.message.id,
          );
          const conversationEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 7 &&
              candidate.payload.conversationReadState.unreadMentionCount === 2,
          );
          expect(conversationEvent.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 7,
            unreadCount: 3,
            unreadMentionCount: 2,
          });
          const threadEvent = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === plainRoot.message.id &&
              candidate.payload.threadReadState.latestSequence === 7 &&
              candidate.payload.threadReadState.unreadReplyCount === 1 &&
              candidate.payload.threadReadState.unreadMentionCount === 1,
          );
          expect(threadEvent.payload.threadReadState).toEqual({
            conversationId: roomId,
            rootMessageId: plainRoot.message.id,
            participant: true,
            readSequence: 2,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 7,
            unreadReplyCount: 1,
            unreadMentionCount: 1,
          });
        }
        await waitForRealtimeEvent(
          adminSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.threadReadState?.rootMessageId === plainRoot.message.id &&
            candidate.payload.threadReadState.latestSequence === 7 &&
            candidate.payload.threadReadState.unreadReplyCount === 1,
        );
        await sleep(100);
        expect(readStatesOn(adminSocket, roomId).length).toBeGreaterThanOrEqual(
          adminThreadBeforeReplyDelete,
        );
        expect(realtimeEventsOfType(carolSocket, "read-state.updated")).toHaveLength(
          carolReadStatesBeforeReplyDelete,
        );

        // Reading the Thread clears the Reply mention only and sends Bob's tabs
        // a combined Thread + Conversation read-state update; the root mention
        // remains unread.
        const adminReadStatesBeforeThreadRead = readStatesOn(adminSocket, roomId).length;
        const carolReadStatesBeforeThreadRead = realtimeEventsOfType(
          carolSocket,
          "read-state.updated",
        ).length;
        await markThreadRead(bob.client, roomId, plainRoot.message.id, { sequence: 7 });
        for (const tab of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.threadReadState?.rootMessageId === plainRoot.message.id &&
              candidate.payload.threadReadState.readSequence === 7 &&
              candidate.payload.conversationReadState !== null,
          );
          expect(event.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 0,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 7,
            unreadCount: 3,
            unreadMentionCount: 1,
          });
          expect(event.payload.threadReadState).toEqual({
            conversationId: roomId,
            rootMessageId: plainRoot.message.id,
            participant: true,
            readSequence: 7,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 7,
            unreadReplyCount: 0,
            unreadMentionCount: 0,
          });
        }
        await sleep(100);
        expect(readStatesOn(adminSocket, roomId)).toHaveLength(adminReadStatesBeforeThreadRead);
        expect(realtimeEventsOfType(carolSocket, "read-state.updated")).toHaveLength(
          carolReadStatesBeforeThreadRead,
        );

        // Reading the Conversation clears the remaining root mention and
        // unread root for Bob's tabs only.
        await markConversationRead(bob.client, roomId, { sequence: 2 });
        for (const tab of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.readSequence === 2,
          );
          expect(event.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 2,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 7,
            unreadCount: 1,
            unreadMentionCount: 0,
          });
          expect(event.payload.threadReadState).toBeNull();
        }
        await sleep(100);
        expect(readStatesOn(adminSocket, roomId)).toHaveLength(adminReadStatesBeforeThreadRead);
        expect(realtimeEventsOfType(carolSocket, "read-state.updated")).toHaveLength(
          carolReadStatesBeforeThreadRead,
        );
        const bobMentionsAfterReads = await fetchMentions(bob.client);
        expect(bobMentionsAfterReads.mentions.map((item) => item.unread)).toEqual([false, false]);

        // A self-Mention still updates the author's own unread mention count
        // without counting their own root as unread.
        const selfRoot = await sendMessage(admin.client, roomId, { body: "Self ping @admin-rt" });
        const adminSelfEvent = await waitForRealtimeEvent(
          adminSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === roomId &&
            candidate.payload.conversationReadState?.latestSequence === 8,
        );
        expect(adminSelfEvent.payload.conversationReadState).toEqual({
          conversationId: roomId,
          readSequence: 0,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 8,
          unreadCount: 0,
          unreadMentionCount: 1,
        });
        expect(adminSelfEvent.payload.threadReadState).toBeNull();
        for (const tab of [bobTabA, bobTabB]) {
          const event = await waitForRealtimeEvent(
            tab,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.latestSequence === 8,
          );
          expect(event.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 2,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 8,
            unreadCount: 2,
            unreadMentionCount: 0,
          });
        }
        const carolSelfEvent = await waitForRealtimeEvent(
          carolSocket,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === roomId &&
            candidate.payload.conversationReadState?.latestSequence === 8,
        );
        expect(carolSelfEvent.payload.conversationReadState?.unreadMentionCount).toBe(0);
        expect(carolSelfEvent.payload.conversationReadState?.unreadCount).toBe(4);
        expect(selfRoot.message.sequence).toBe(8);

        // Across the entire exchange, no read-state event delivered to Admin or
        // Carol ever exposes another Member's nonzero mention count (Admin's
        // only nonzero count is the final self-Mention).
        expect(
          readStatesOn(carolSocket, roomId).every(
            (event) => (event.payload.conversationReadState?.unreadMentionCount ?? 0) === 0,
          ),
        ).toBe(true);
        expect(
          realtimeEventsOfType(adminSocket, "read-state.updated")
            .filter(
              (event) =>
                event.payload.conversationId === roomId &&
                event.payload.conversationReadState?.latestSequence !== 8,
            )
            .every(
              (event) =>
                (event.payload.conversationReadState?.unreadMentionCount ?? 0) === 0 &&
                (event.payload.threadReadState?.unreadMentionCount ?? 0) === 0,
            ),
        ).toBe(true);
      } finally {
        await closeAll(sockets);
      }
    });
  }, 30_000);

  it("persists Mentions, participation, and unread mention state across restart and reconciles after reconnect", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-mention-realtime-"));
    let bobPassword = "";
    let bobEmail = "";
    let adminEmail = "";
    let adminPassword = "";
    let roomId = "";

    try {
      const first = await startApp({ dataDir });
      try {
        const admin = await setupMentionAdmin(first, "Mentions Persist", "admin-persist");
        const bob = await inviteMentionMember(first, admin.client, "bob-persist", {
          handle: "bob-persist",
          displayName: "Bob Persist",
        });
        adminEmail = admin.email;
        adminPassword = admin.password;
        bobEmail = bob.email;
        bobPassword = bob.password;
        const room = await createChannel(admin.client, {
          slug: "mention-persist-room",
          visibility: "public",
        });
        roomId = room.channel.id;
        await addToChannel(admin.client, roomId, bob.user.id);

        const root = await sendMessage(admin.client, roomId, {
          body: "Persist ping @bob-persist",
        });
        await sleep(10);
        const reply = await sendReply(admin.client, roomId, root.message.id, {
          body: "Persist reply ping @bob-persist",
        });
        expect([root.message.sequence, reply.message.sequence]).toEqual([1, 2]);
        // Bob reads the Thread, clearing the Reply mention but not the root
        // mention or the Conversation unread root.
        const threadRead = await markThreadRead(bob.client, roomId, root.message.id, { sequence: 2 });
        expect(threadRead.threadState).toMatchObject({
          participant: true,
          readSequence: 2,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 2,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        });
        const beforeStop = await fetchMentions(bob.client);
        expect(beforeStop.mentions.map((item) => item.unread)).toEqual([false, true]);
      } finally {
        await first.stop();
      }

      const second = await startApp({ dataDir });
      try {
        const adminClient = second.client();
        const adminLogin = await adminClient.post("/api/auth/login", {
          json: { email: adminEmail, password: adminPassword },
        });
        expect(adminLogin.status).toBe(200);
        const bobClient = second.client();
        const bobLogin = await bobClient.post("/api/auth/login", {
          json: { email: bobEmail, password: bobPassword },
        });
        expect(bobLogin.status).toBe(200);
        const bobSession = bobLogin.json<AuthSessionResponse>();

        // Mentions, participation, and derived read/unread state survived the
        // restart.
        const mentions = await fetchMentions(bobClient);
        expect(mentions.mentions.map((item) => item.thread?.rootExcerpt ?? null)).toEqual([
          "Persist ping @bob-persist",
          null,
        ]);
        expect(mentions.mentions.map((item) => item.unread)).toEqual([false, true]);
        const thread = await fetchThread(bobClient, roomId, mentions.mentions[1]!.messageId);
        expect(thread.threadState).toMatchObject({
          participant: true,
          readSequence: 2,
          readRevision: expect.any(Number),
          markedUnread: false,
          latestSequence: 2,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        });
        const summary = await conversationSummaryFor(bobClient, roomId);
        expect(summary.unreadCount).toBe(1);
        expect(summary.unreadMentionCount).toBe(1);

        // A fresh socket after restart receives no replayed events; reading the
        // Conversation delivers the updated state and clears the root mention.
        const bobSocket = await connectRealtime(second, bobClient);
        try {
          await sleep(100);
          expect(readStatesOn(bobSocket, roomId)).toEqual([]);
          await markConversationRead(bobClient, roomId, { sequence: 1 });
          const event = await waitForRealtimeEvent(
            bobSocket,
            "read-state.updated",
            (candidate) =>
              candidate.payload.conversationId === roomId &&
              candidate.payload.conversationReadState?.readSequence === 1,
          );
          expect(event.payload.conversationReadState).toEqual({
            conversationId: roomId,
            readSequence: 1,
            readRevision: expect.any(Number),
            markedUnread: false,
            latestSequence: 2,
            unreadCount: 0,
            unreadMentionCount: 0,
          });
          expect(event.payload.threadReadState).toBeNull();
          const afterRead = await fetchMentions(bobClient);
          expect(afterRead.mentions.map((item) => item.unread)).toEqual([false, false]);

          // While Bob's socket is disconnected, a new root mention arrives.
          // Reconnecting does not replay the missed event, and the HTTP
          // re-fetch returns the updated Mentions and unread counts.
          await bobSocket.close();
          await sleep(50);
          await sleep(10);
          const offlineRoot = await sendMessage(adminClient, roomId, {
            body: "Offline ping @bob-persist",
          });
          expect(offlineRoot.message.sequence).toBe(3);
          const reconnected = await connectRealtime(second, bobClient);
          try {
            await sleep(100);
            expect(readStatesOn(reconnected, roomId)).toEqual([]);
            const recovered = await fetchMentions(bobClient);
            expect(recovered.mentions.map((item) => item.messageId)).toEqual([
              offlineRoot.message.id,
              mentions.mentions[0]!.messageId,
              mentions.mentions[1]!.messageId,
            ]);
            expect(recovered.mentions[0]?.unread).toBe(true);
            const recoveredSummary = await conversationSummaryFor(bobClient, roomId);
            expect(recoveredSummary.unreadCount).toBe(1);
            expect(recoveredSummary.unreadMentionCount).toBe(1);
            const offlineThread = await fetchThread(bobClient, roomId, offlineRoot.message.id);
            expect(offlineThread.threadState).toMatchObject({
              participant: true,
              readSequence: 2,
              readRevision: expect.any(Number),
              markedUnread: false,
              latestSequence: 3,
              unreadReplyCount: 0,
              unreadMentionCount: 0,
            });
            const readThread = await markThreadRead(bobClient, roomId, offlineRoot.message.id, {
              sequence: 3,
            });
            expect(readThread.threadState.participant).toBe(true);
            // Root mention unread is unaffected by the Thread read.
            expect((await conversationSummaryFor(bobClient, roomId)).unreadMentionCount).toBe(1);
            await markConversationRead(bobClient, roomId, { sequence: 3 });
            expect((await conversationSummaryFor(bobClient, roomId)).unreadMentionCount).toBe(0);
            expect(bobSession.user.handle).toBe("bob-persist");
          } finally {
            await reconnected.close();
          }
        } finally {
          await bobSocket.close().catch(() => undefined);
        }
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
