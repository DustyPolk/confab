import { describe, expect, it } from "vitest";

import {
  createChannel,
  deleteMessage,
  editMessage,
  fetchThread,
  markConversationRead,
  markThreadRead,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  type RunningApp,
} from "../harness";
import {
  addToChannel,
  conversationSummaryFor,
  inviteMentionMember,
  listRootMessages,
  rootByBody,
  setupMentionAdmin,
} from "./mention-fixtures";
import type { ThreadResponse } from "../../src/shared/api";

async function withApp<T>(fn: (app: RunningApp) => Promise<T>): Promise<T> {
  const app = await startApp();
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

async function fetchThreadBody(
  client: Parameters<typeof fetchThread>[0],
  conversationId: string,
  rootMessageId: string,
): Promise<ThreadResponse> {
  return fetchThread(client, conversationId, rootMessageId);
}

describe("mention-based Thread participation on send", () => {
  it("makes root- and Reply-mentioned Channel members Thread participants at the mentioning Message", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mention Participation", "admin-part");
      const bob = await inviteMentionMember(app, admin.client, "bob-part", {
        handle: "bob-part",
        displayName: "Bob Part",
      });
      const carol = await inviteMentionMember(app, admin.client, "carol-part", {
        handle: "carol-part",
        displayName: "Carol Part",
      });
      const room = await createChannel(admin.client, {
        slug: "mention-part-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await addToChannel(admin.client, room.channel.id, carol.user.id);

      // Root mention (sequence 1): Bob is a new participant at position 0
      // (root sequence - 1), so later Replies are unread for him.
      const rootMention = await sendMessage(admin.client, room.channel.id, {
        body: "Root ping @bob-part",
      });
      expect(rootMention.message.sequence).toBe(1);
      expect(rootMention.message.mentions).toEqual([bob.author]);
      const bobRootMentionThread = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootMention.message.id,
      );
      expect(bobRootMentionThread.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: rootMention.message.id,
        participant: true,
        readSequence: 0,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 1,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      expect(bobRootMentionThread.root.threadParticipant).toBe(true);
      expect(bobRootMentionThread.root.unreadReplyCount).toBe(0);
      // Root authors start at the root sequence; non-participants stay non-participants.
      const adminRootMentionThread = await fetchThreadBody(
        admin.client,
        room.channel.id,
        rootMention.message.id,
      );
      expect(adminRootMentionThread.threadState.participant).toBe(true);
      expect(adminRootMentionThread.threadState.readSequence).toBe(1);
      const carolRootMentionThread = await fetchThreadBody(
        carol.client,
        room.channel.id,
        rootMention.message.id,
      );
      expect(carolRootMentionThread.threadState.participant).toBe(false);
      expect(carolRootMentionThread.threadState.readSequence).toBeNull();
      expect(carolRootMentionThread.threadState.unreadReplyCount).toBe(0);

      // Replies after the mentioning root are unread for the mention-created
      // participant; the root author sees only others' Replies and the Reply
      // author starts at their own Reply.
      await sendReply(carol.client, room.channel.id, rootMention.message.id, {
        body: "Carol first reply",
      });
      await sendReply(admin.client, room.channel.id, rootMention.message.id, {
        body: "Admin later reply",
      });
      const bobAfterReplies = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootMention.message.id,
      );
      expect(bobAfterReplies.threadState.participant).toBe(true);
      expect(bobAfterReplies.threadState.readSequence).toBe(0);
      expect(bobAfterReplies.threadState.latestSequence).toBe(3);
      expect(bobAfterReplies.threadState.unreadReplyCount).toBe(2);
      expect(bobAfterReplies.threadState.unreadMentionCount).toBe(0);
      const carolAfterReplies = await fetchThreadBody(
        carol.client,
        room.channel.id,
        rootMention.message.id,
      );
      expect(carolAfterReplies.threadState.readSequence).toBe(2);
      expect(carolAfterReplies.threadState.unreadReplyCount).toBe(1);
      const adminAfterReplies = await fetchThreadBody(
        admin.client,
        room.channel.id,
        rootMention.message.id,
      );
      expect(adminAfterReplies.threadState.readSequence).toBe(1);
      expect(adminAfterReplies.threadState.unreadReplyCount).toBe(1);
      const bobList = await listRootMessages(bob.client, room.channel.id);
      const listedRoot = rootByBody(bobList.messages, "Root ping @bob-part");
      expect(listedRoot.threadParticipant).toBe(true);
      expect(listedRoot.unreadReplyCount).toBe(2);

      // A Reply mention (sequence 7 after earlier Replies 5 and 6) creates
      // participation at position 6: the mentioning Reply and later Replies are
      // unread while earlier Replies are not newly unread.
      const rootPlain = await sendMessage(admin.client, room.channel.id, {
        body: "Plain root",
      });
      expect(rootPlain.message.sequence).toBe(4);
      await sendReply(carol.client, room.channel.id, rootPlain.message.id, {
        body: "Earlier Reply one",
      });
      await sendReply(admin.client, room.channel.id, rootPlain.message.id, {
        body: "Earlier Reply two",
      });
      const mentionReply = await sendReply(carol.client, room.channel.id, rootPlain.message.id, {
        body: "Ping @bob-part in reply",
      });
      expect(mentionReply.message.sequence).toBe(7);
      expect(mentionReply.message.mentions).toEqual([bob.author]);
      const bobPlainThread = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootPlain.message.id,
      );
      expect(bobPlainThread.threadState.participant).toBe(true);
      expect(bobPlainThread.threadState.readSequence).toBe(6);
      expect(bobPlainThread.threadState.latestSequence).toBe(7);
      expect(bobPlainThread.threadState.unreadReplyCount).toBe(1);
      expect(bobPlainThread.root.threadParticipant).toBe(true);
      expect(bobPlainThread.root.unreadReplyCount).toBe(1);
      await sendReply(admin.client, room.channel.id, rootPlain.message.id, {
        body: "After the mention",
      });
      const bobPlainAfter = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootPlain.message.id,
      );
      expect(bobPlainAfter.threadState.readSequence).toBe(6);
      expect(bobPlainAfter.threadState.latestSequence).toBe(8);
      expect(bobPlainAfter.threadState.unreadReplyCount).toBe(2);

      // An existing Reply author keeps their advanced position when mentioned
      // later, and advancing the Thread read position is preserved across a
      // later mention and Reply.
      const rootExisting = await sendMessage(admin.client, room.channel.id, {
        body: "Existing participant root",
      });
      expect(rootExisting.message.sequence).toBe(9);
      await sendReply(bob.client, room.channel.id, rootExisting.message.id, {
        body: "Bob own reply",
      });
      await sendReply(admin.client, room.channel.id, rootExisting.message.id, {
        body: "Admin reply before mention",
      });
      await sendReply(carol.client, room.channel.id, rootExisting.message.id, {
        body: "Ping @bob-part again",
      });
      const bobExisting = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootExisting.message.id,
      );
      expect(bobExisting.threadState.participant).toBe(true);
      expect(bobExisting.threadState.readSequence).toBe(10);
      expect(bobExisting.threadState.latestSequence).toBe(12);
      expect(bobExisting.threadState.unreadReplyCount).toBe(2);
      const bobRead = await markThreadRead(
        bob.client,
        room.channel.id,
        rootExisting.message.id,
        { sequence: 12 },
      );
      expect(bobRead.threadState.readSequence).toBe(12);
      expect(bobRead.threadState.unreadReplyCount).toBe(0);
      await sendReply(admin.client, room.channel.id, rootExisting.message.id, {
        body: "After Bob read",
      });
      await sendReply(carol.client, room.channel.id, rootExisting.message.id, {
        body: "Ping @bob-part once more",
      });
      const bobExistingAfter = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootExisting.message.id,
      );
      expect(bobExistingAfter.threadState.readSequence).toBe(12);
      expect(bobExistingAfter.threadState.latestSequence).toBe(14);
      expect(bobExistingAfter.threadState.unreadReplyCount).toBe(2);

      // A root author who mentions themselves stays at the root sequence, not
      // at root - 1.
      const rootSelfMention = await sendMessage(bob.client, room.channel.id, {
        body: "Self note @bob-part",
      });
      expect(rootSelfMention.message.sequence).toBe(15);
      const bobSelfThread = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootSelfMention.message.id,
      );
      expect(bobSelfThread.threadState.readSequence).toBe(15);
      await sendReply(carol.client, room.channel.id, rootSelfMention.message.id, {
        body: "Reply to self-mention root",
      });
      const bobSelfAfter = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootSelfMention.message.id,
      );
      expect(bobSelfAfter.threadState.readSequence).toBe(15);
      expect(bobSelfAfter.threadState.latestSequence).toBe(16);
      expect(bobSelfAfter.threadState.unreadReplyCount).toBe(1);

      // A later root mention initializes at root sequence - 1 too (not 0).
      const rootLaterMention = await sendMessage(admin.client, room.channel.id, {
        body: "Late root ping @bob-part",
      });
      expect(rootLaterMention.message.sequence).toBe(17);
      const bobLaterThread = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootLaterMention.message.id,
      );
      expect(bobLaterThread.threadState.participant).toBe(true);
      expect(bobLaterThread.threadState.readSequence).toBe(16);
      expect(bobLaterThread.threadState.unreadReplyCount).toBe(0);
      await sendReply(carol.client, room.channel.id, rootLaterMention.message.id, {
        body: "Reply after late root mention",
      });
      const bobLaterAfter = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootLaterMention.message.id,
      );
      expect(bobLaterAfter.threadState.latestSequence).toBe(18);
      expect(bobLaterAfter.threadState.unreadReplyCount).toBe(1);

      // A Member who is neither a root/Reply author nor mentioned in a Thread
      // stays a non-participant with no Thread unread state even when it has
      // Replies.
      const uninvolvedRoot = await sendMessage(admin.client, room.channel.id, {
        body: "Uninvolved root",
      });
      await sendReply(admin.client, room.channel.id, uninvolvedRoot.message.id, {
        body: "Admin-only reply",
      });
      const carolUninvolvedThread = await fetchThreadBody(
        carol.client,
        room.channel.id,
        uninvolvedRoot.message.id,
      );
      expect(carolUninvolvedThread.threadState.participant).toBe(false);
      expect(carolUninvolvedThread.threadState.readSequence).toBeNull();
      expect(carolUninvolvedThread.threadState.unreadReplyCount).toBe(0);
      expect(carolUninvolvedThread.root.threadParticipant).toBe(false);
      expect(carolUninvolvedThread.root.unreadReplyCount).toBe(0);
    });
  }, 30_000);

  it("creates mention-based Thread participation in direct messages for roots and Replies", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "DM Mention Participation", "admin-dm-part");
      const bob = await inviteMentionMember(app, admin.client, "bob-dm-part", {
        handle: "bob-dm-part",
        displayName: "Bob DM Part",
      });

      // First DM Message is a root Mention of Bob: Bob becomes a participant at
      // position 0 (root sequence 1 - 1).
      const first = await sendDirectMessage(admin.client, bob.user.id, {
        body: "DM ping @bob-dm-part",
      });
      const dmId = first.conversation.id;
      expect(first.message.sequence).toBe(1);
      expect(first.message.mentions).toEqual([bob.author]);
      const bobFirstThread = await fetchThreadBody(bob.client, dmId, first.message.id);
      expect(bobFirstThread.threadState).toEqual({
        conversationId: dmId,
        rootMessageId: first.message.id,
        participant: true,
        readSequence: 0,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 1,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      expect(bobFirstThread.root.threadParticipant).toBe(true);
      const adminFirstThread = await fetchThreadBody(admin.client, dmId, first.message.id);
      expect(adminFirstThread.threadState.participant).toBe(true);
      expect(adminFirstThread.threadState.readSequence).toBe(1);

      // A Reply mention in a later DM Thread creates participation immediately
      // before the mentioning Reply; earlier Replies are not newly unread.
      const plainRoot = await sendMessage(admin.client, dmId, {
        body: "Plain DM root",
      });
      expect(plainRoot.message.sequence).toBe(2);
      await sendReply(admin.client, dmId, plainRoot.message.id, {
        body: "Earlier DM reply one",
      });
      await sendReply(admin.client, dmId, plainRoot.message.id, {
        body: "Earlier DM reply two",
      });
      const mentionReply = await sendReply(admin.client, dmId, plainRoot.message.id, {
        body: "DM reply ping @bob-dm-part",
      });
      expect(mentionReply.message.sequence).toBe(5);
      expect(mentionReply.message.mentions).toEqual([bob.author]);
      const bobPlainThread = await fetchThreadBody(bob.client, dmId, plainRoot.message.id);
      expect(bobPlainThread.threadState.participant).toBe(true);
      expect(bobPlainThread.threadState.readSequence).toBe(4);
      expect(bobPlainThread.threadState.latestSequence).toBe(5);
      expect(bobPlainThread.threadState.unreadReplyCount).toBe(1);

      // An existing DM Reply author keeps their position when mentioned later.
      const existingRoot = await sendMessage(admin.client, dmId, {
        body: "DM existing participant root",
      });
      expect(existingRoot.message.sequence).toBe(6);
      await sendReply(bob.client, dmId, existingRoot.message.id, {
        body: "Bob DM reply",
      });
      await sendReply(admin.client, dmId, existingRoot.message.id, {
        body: "DM reply ping @bob-dm-part after Bob participated",
      });
      const bobExisting = await fetchThreadBody(bob.client, dmId, existingRoot.message.id);
      expect(bobExisting.threadState.participant).toBe(true);
      expect(bobExisting.threadState.readSequence).toBe(7);
      expect(bobExisting.threadState.latestSequence).toBe(8);
      expect(bobExisting.threadState.unreadReplyCount).toBe(1);
    });
  }, 30_000);
});

describe("mention-based Thread participation lifecycle on edits and deletions", () => {
  it("reconciles mention-based participation when edits add, remove, and re-add Mentions", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mention Edit Lifecycle", "admin-edit");
      const bob = await inviteMentionMember(app, admin.client, "bob-edit", {
        handle: "bob-edit",
        displayName: "Bob Edit",
      });
      const carol = await inviteMentionMember(app, admin.client, "carol-edit", {
        handle: "carol-edit",
        displayName: "Carol Edit",
      });
      const room = await createChannel(admin.client, {
        slug: "mention-edit-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await addToChannel(admin.client, room.channel.id, carol.user.id);

      // Root edit adds, removes, and re-adds a Mention: a mention-only
      // participant appears at root - 1, disappears on removal, and is
      // initialized again at the root when re-mentioned.
      const root1 = await sendMessage(admin.client, room.channel.id, {
        body: "Root one",
      });
      expect(root1.message.sequence).toBe(1);
      await sendReply(carol.client, room.channel.id, root1.message.id, {
        body: "Reply under root one",
      });
      expect(
        (await fetchThreadBody(bob.client, room.channel.id, root1.message.id)).threadState.participant,
      ).toBe(false);

      const root1Mentioned = await editMessage(admin.client, root1.message.id, {
        body: "Root one @bob-edit",
      });
      expect(root1Mentioned.message.mentions).toEqual([bob.author]);
      const bobRoot1AfterAdd = await fetchThreadBody(bob.client, room.channel.id, root1.message.id);
      expect(bobRoot1AfterAdd.threadState).toMatchObject({
        participant: true,
        readSequence: 0,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 2,
        unreadReplyCount: 1,
        unreadMentionCount: 0,
      });
      expect(bobRoot1AfterAdd.root.threadParticipant).toBe(true);
      expect(bobRoot1AfterAdd.root.unreadReplyCount).toBe(1);
      const bobSummaryAfterRootAdd = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummaryAfterRootAdd.unreadCount).toBe(1);
      expect(bobSummaryAfterRootAdd.unreadMentionCount).toBe(1);

      const root1Removed = await editMessage(admin.client, root1.message.id, {
        body: "Root one without mention",
      });
      expect(root1Removed.message.mentions).toEqual([]);
      const bobRoot1AfterRemove = await fetchThreadBody(bob.client, room.channel.id, root1.message.id);
      expect(bobRoot1AfterRemove.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root1.message.id,
        participant: false,
        readSequence: null,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 2,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      expect(bobRoot1AfterRemove.root.threadParticipant).toBe(false);
      expect(bobRoot1AfterRemove.root.unreadReplyCount).toBe(0);
      const bobSummaryAfterRootRemove = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummaryAfterRootRemove.unreadCount).toBe(1);
      expect(bobSummaryAfterRootRemove.unreadMentionCount).toBe(0);

      const root1Readded = await editMessage(admin.client, root1.message.id, {
        body: "Root one @bob-edit again",
      });
      expect(root1Readded.message.mentions).toEqual([bob.author]);
      const bobRoot1AfterReadd = await fetchThreadBody(bob.client, room.channel.id, root1.message.id);
      expect(bobRoot1AfterReadd.threadState).toMatchObject({
        participant: true,
        readSequence: 0,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 2,
        unreadReplyCount: 1,
      });

      // Reply edits add/remove/re-add Mentions: participation starts immediately
      // before the edited Reply, so earlier Replies stay read.
      const root2 = await sendMessage(admin.client, room.channel.id, {
        body: "Root two",
      });
      expect(root2.message.sequence).toBe(3);
      await sendReply(admin.client, room.channel.id, root2.message.id, {
        body: "Reply one",
      });
      const replyTwo = await sendReply(carol.client, room.channel.id, root2.message.id, {
        body: "Reply two",
      });
      await sendReply(admin.client, room.channel.id, root2.message.id, {
        body: "Reply three",
      });
      expect(replyTwo.message.sequence).toBe(5);
      const replyTwoMentioned = await editMessage(carol.client, replyTwo.message.id, {
        body: "Reply two @bob-edit",
      });
      expect(replyTwoMentioned.message.mentions).toEqual([bob.author]);
      expect(replyTwoMentioned.rootThread?.replyCount).toBe(3);
      const bobRoot2AfterAdd = await fetchThreadBody(bob.client, room.channel.id, root2.message.id);
      expect(bobRoot2AfterAdd.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root2.message.id,
        participant: true,
        readSequence: 4,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 6,
        unreadReplyCount: 2,
        unreadMentionCount: 1,
      });
      const bobSummaryAfterReplyAdd = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummaryAfterReplyAdd.unreadMentionCount).toBe(2);

      const replyTwoRemoved = await editMessage(carol.client, replyTwo.message.id, {
        body: "Reply two without mention",
      });
      expect(replyTwoRemoved.message.mentions).toEqual([]);
      const bobRoot2AfterRemove = await fetchThreadBody(bob.client, room.channel.id, root2.message.id);
      expect(bobRoot2AfterRemove.threadState).toMatchObject({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(1);

      const replyTwoReadded = await editMessage(carol.client, replyTwo.message.id, {
        body: "Reply two @bob-edit again",
      });
      expect(replyTwoReadded.message.mentions).toEqual([bob.author]);
      const bobRoot2AfterReadd = await fetchThreadBody(bob.client, room.channel.id, root2.message.id);
      expect(bobRoot2AfterReadd.threadState).toMatchObject({
        participant: true,
        readSequence: 4,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 6,
        unreadReplyCount: 2,
        unreadMentionCount: 1,
      });

      // Removing one of two Mentions in a Thread keeps the participant and
      // their original position; removing the last Mention releases the
      // mention-only participant.
      const root3 = await sendMessage(admin.client, room.channel.id, {
        body: "Root three",
      });
      expect(root3.message.sequence).toBe(7);
      const replyThree = await sendReply(carol.client, room.channel.id, root3.message.id, {
        body: "First mention @bob-edit",
      });
      const replyFour = await sendReply(admin.client, room.channel.id, root3.message.id, {
        body: "Second mention @bob-edit",
      });
      expect([replyThree.message.sequence, replyFour.message.sequence]).toEqual([8, 9]);
      const bobRoot3Initial = await fetchThreadBody(bob.client, room.channel.id, root3.message.id);
      expect(bobRoot3Initial.threadState).toMatchObject({
        participant: true,
        readSequence: 7,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 9,
        unreadReplyCount: 2,
        unreadMentionCount: 2,
      });
      await editMessage(carol.client, replyThree.message.id, {
        body: "First Reply no mention now",
      });
      const bobRoot3Partial = await fetchThreadBody(bob.client, room.channel.id, root3.message.id);
      expect(bobRoot3Partial.threadState).toMatchObject({
        participant: true,
        readSequence: 7,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 9,
        unreadReplyCount: 2,
        unreadMentionCount: 1,
      });
      await editMessage(admin.client, replyFour.message.id, {
        body: "Second Reply no mention now",
      });
      const bobRoot3Released = await fetchThreadBody(bob.client, room.channel.id, root3.message.id);
      expect(bobRoot3Released.threadState).toMatchObject({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });

      // A Member who authored a Reply in the Thread keeps participating when
      // their only Mention is removed.
      const root4 = await sendMessage(admin.client, room.channel.id, {
        body: "Root four",
      });
      expect(root4.message.sequence).toBe(10);
      const root4MentionReply = await sendReply(admin.client, room.channel.id, root4.message.id, {
        body: "Mentioning @bob-edit",
      });
      expect(root4MentionReply.message.sequence).toBe(11);
      await sendReply(bob.client, room.channel.id, root4.message.id, {
        body: "Bob own reply",
      });
      await editMessage(admin.client, root4MentionReply.message.id, {
        body: "No longer mentioning",
      });
      const bobRoot4 = await fetchThreadBody(bob.client, room.channel.id, root4.message.id);
      expect(bobRoot4.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root4.message.id,
        participant: true,
        readSequence: 10,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 12,
        unreadReplyCount: 1,
        unreadMentionCount: 0,
      });

      // A root author who mentions themselves keeps the root position, and
      // removing that self-Mention never removes the root-author participant.
      const root5 = await sendMessage(bob.client, room.channel.id, {
        body: "Root five",
      });
      expect(root5.message.sequence).toBe(13);
      await editMessage(bob.client, root5.message.id, { body: "Root five @bob-edit" });
      const bobRoot5Mentioned = await fetchThreadBody(bob.client, room.channel.id, root5.message.id);
      expect(bobRoot5Mentioned.threadState).toMatchObject({
        participant: true,
        readSequence: 13,
      });
      await sendReply(carol.client, room.channel.id, root5.message.id, {
        body: "Reply on root five",
      });
      await editMessage(bob.client, root5.message.id, { body: "Root five no self mention" });
      const bobRoot5After = await fetchThreadBody(bob.client, room.channel.id, root5.message.id);
      expect(bobRoot5After.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root5.message.id,
        participant: true,
        readSequence: 13,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 14,
        unreadReplyCount: 1,
        unreadMentionCount: 0,
      });

      // Final derivation: only surviving Mentions remain unread.
      const bobFinalSummary = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobFinalSummary.unreadCount).toBe(4);
      expect(bobFinalSummary.unreadMentionCount).toBe(2);
      expect((await conversationSummaryFor(carol.client, room.channel.id)).unreadMentionCount).toBe(
        0,
      );
      expect((await conversationSummaryFor(admin.client, room.channel.id)).unreadMentionCount).toBe(
        0,
      );
    });
  }, 30_000);

  it("removes mention-created participation and unread Mentions on deletion while keeping authors and other Mentions", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mention Delete Lifecycle", "admin-del");
      const bob = await inviteMentionMember(app, admin.client, "bob-del", {
        handle: "bob-del",
        displayName: "Bob Del",
      });
      const carol = await inviteMentionMember(app, admin.client, "carol-del", {
        handle: "carol-del",
        displayName: "Carol Del",
      });
      const room = await createChannel(admin.client, {
        slug: "mention-delete-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await addToChannel(admin.client, room.channel.id, carol.user.id);

      // Deleting a root that mentioned Bob removes Bob's mention-only
      // participation and the root's Mentions, while keeping its Replies and
      // the Reply author's participation.
      const rootA = await sendMessage(admin.client, room.channel.id, {
        body: "Root A @bob-del",
      });
      await sendReply(carol.client, room.channel.id, rootA.message.id, {
        body: "Reply A",
      });
      const bobRootA = await fetchThreadBody(bob.client, room.channel.id, rootA.message.id);
      expect(bobRootA.threadState).toMatchObject({
        participant: true,
        readSequence: 0,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 2,
        unreadReplyCount: 1,
      });
      let bobSummary = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummary.unreadCount).toBe(1);
      expect(bobSummary.unreadMentionCount).toBe(1);
      const rootADeleted = await deleteMessage(admin.client, rootA.message.id);
      expect(rootADeleted.message.deletedAt).not.toBeNull();
      expect(rootADeleted.message.mentions).toEqual([]);
      expect(rootADeleted.message.body).toBe("");
      const bobRootADeleted = await fetchThreadBody(bob.client, room.channel.id, rootA.message.id);
      expect(bobRootADeleted.root.deletedAt).not.toBeNull();
      expect(bobRootADeleted.root.mentions).toEqual([]);
      expect(bobRootADeleted.replies.map((reply) => reply.body)).toEqual(["Reply A"]);
      expect(bobRootADeleted.threadState).toMatchObject({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      const carolRootADeleted = await fetchThreadBody(
        carol.client,
        room.channel.id,
        rootA.message.id,
      );
      expect(carolRootADeleted.threadState).toMatchObject({
        participant: true,
        readSequence: 2,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      bobSummary = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummary.unreadCount).toBe(0);
      expect(bobSummary.unreadMentionCount).toBe(0);

      // Deleting a mentioning Reply releases a mention-only participant.
      const rootB = await sendMessage(admin.client, room.channel.id, {
        body: "Root B",
      });
      await sendReply(carol.client, room.channel.id, rootB.message.id, {
        body: "Reply B1",
      });
      const replyBMention = await sendReply(admin.client, room.channel.id, rootB.message.id, {
        body: "Reply B2 @bob-del",
      });
      await sendReply(carol.client, room.channel.id, rootB.message.id, {
        body: "Reply B3",
      });
      const bobRootB = await fetchThreadBody(bob.client, room.channel.id, rootB.message.id);
      expect(bobRootB.threadState).toMatchObject({
        participant: true,
        readSequence: 4,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 6,
        unreadReplyCount: 2,
        unreadMentionCount: 1,
      });
      bobSummary = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummary.unreadCount).toBe(1);
      expect(bobSummary.unreadMentionCount).toBe(1);
      const replyBDeleted = await deleteMessage(admin.client, replyBMention.message.id);
      expect(replyBDeleted.message.mentions).toEqual([]);
      expect(replyBDeleted.rootThread?.replyCount).toBe(2);
      const bobRootBAfter = await fetchThreadBody(bob.client, room.channel.id, rootB.message.id);
      expect(bobRootBAfter.threadState).toMatchObject({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      expect(bobRootBAfter.replies.map((reply) => reply.deletedAt === null)).toEqual([true, false, true]);
      bobSummary = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummary.unreadCount).toBe(1);
      expect(bobSummary.unreadMentionCount).toBe(0);

      // Deleting the mentioning Reply keeps Bob participating because he
      // authored another Reply in the Thread.
      const rootC = await sendMessage(admin.client, room.channel.id, {
        body: "Root C",
      });
      const replyCMention = await sendReply(admin.client, room.channel.id, rootC.message.id, {
        body: "Ping @bob-del",
      });
      await sendReply(bob.client, room.channel.id, rootC.message.id, {
        body: "Bob reply C",
      });
      await deleteMessage(admin.client, replyCMention.message.id);
      const bobRootC = await fetchThreadBody(bob.client, room.channel.id, rootC.message.id);
      expect(bobRootC.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: rootC.message.id,
        participant: true,
        readSequence: 7,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 9,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });

      // Deleting one of two mentioning Replies keeps Bob participating through
      // the remaining Mention; deleting the last Mention releases him.
      const rootD = await sendMessage(admin.client, room.channel.id, {
        body: "Root D",
      });
      const replyD1 = await sendReply(carol.client, room.channel.id, rootD.message.id, {
        body: "Ping @bob-del",
      });
      const replyD2 = await sendReply(admin.client, room.channel.id, rootD.message.id, {
        body: "Ping again @bob-del",
      });
      await deleteMessage(carol.client, replyD1.message.id);
      const bobRootDPartial = await fetchThreadBody(bob.client, room.channel.id, rootD.message.id);
      expect(bobRootDPartial.threadState).toMatchObject({
        participant: true,
        readSequence: 10,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 12,
        unreadReplyCount: 1,
        unreadMentionCount: 1,
      });
      await deleteMessage(admin.client, replyD2.message.id);
      const bobRootDReleased = await fetchThreadBody(bob.client, room.channel.id, rootD.message.id);
      expect(bobRootDReleased.threadState).toMatchObject({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });

      // Deleting a mentioning root keeps existing Replies, keeps mention-
      // created participants who authored a Reply there, and clears the root's
      // Mentions.
      const rootE = await sendMessage(admin.client, room.channel.id, {
        body: "Root E @bob-del",
      });
      await sendReply(bob.client, room.channel.id, rootE.message.id, {
        body: "Bob reply E",
      });
      await sendReply(carol.client, room.channel.id, rootE.message.id, {
        body: "Carol reply E",
      });
      const rootEDeleted = await deleteMessage(admin.client, rootE.message.id);
      expect(rootEDeleted.message.mentions).toEqual([]);
      const bobRootE = await fetchThreadBody(bob.client, room.channel.id, rootE.message.id);
      expect(bobRootE.root.deletedAt).not.toBeNull();
      expect(bobRootE.root.mentions).toEqual([]);
      // Replies are returned newest-first by sequence: Carol's (15) then Bob's (14).
      expect(bobRootE.replies.map((reply) => reply.body)).toEqual(["Carol reply E", "Bob reply E"]);
      expect(bobRootE.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: rootE.message.id,
        participant: true,
        readSequence: 12,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 15,
        unreadReplyCount: 1,
        unreadMentionCount: 0,
      });
      const carolRootE = await fetchThreadBody(carol.client, room.channel.id, rootE.message.id);
      expect(carolRootE.threadState).toMatchObject({
        participant: true,
        readSequence: 15,
        unreadReplyCount: 0,
      });

      // Deleting a mentioning root keeps Bob participating when another Reply
      // still mentions him.
      const rootF = await sendMessage(admin.client, room.channel.id, {
        body: "Root F @bob-del",
      });
      const replyF = await sendReply(carol.client, room.channel.id, rootF.message.id, {
        body: "Ping @bob-del in reply",
      });
      await deleteMessage(admin.client, rootF.message.id);
      const bobRootF = await fetchThreadBody(bob.client, room.channel.id, rootF.message.id);
      expect(bobRootF.root.deletedAt).not.toBeNull();
      expect(bobRootF.root.mentions).toEqual([]);
      expect(bobRootF.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: rootF.message.id,
        participant: true,
        readSequence: 15,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 17,
        unreadReplyCount: 1,
        unreadMentionCount: 1,
      });
      await deleteMessage(carol.client, replyF.message.id);
      const bobRootFAfter = await fetchThreadBody(bob.client, room.channel.id, rootF.message.id);
      expect(bobRootFAfter.threadState).toMatchObject({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      expect(bobRootFAfter.replies[0]?.mentions).toEqual([]);

      // No surviving Mention rows can surface unread mention counts or leak to
      // other Members.
      const finalSummary = await conversationSummaryFor(bob.client, room.channel.id);
      expect(finalSummary.unreadMentionCount).toBe(0);
      expect((await conversationSummaryFor(carol.client, room.channel.id)).unreadMentionCount).toBe(
        0,
      );
      expect((await conversationSummaryFor(admin.client, room.channel.id)).unreadMentionCount).toBe(
        0,
      );
      // Root B still has two live Replies, so Bob still sees the root as unread;
      // mentioning Messages themselves are Tombstoned and excluded.
      expect(finalSummary.unreadCount).toBeGreaterThan(0);
    });
  }, 30_000);
});

describe("unread mention counts and read derivation", () => {
  it("derives per-Conversation and per-Thread unread mention counts and clears them only by the matching read", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mention Unread Counts", "admin-unread");
      const bob = await inviteMentionMember(app, admin.client, "bob-unread", {
        handle: "bob-unread",
        displayName: "Bob Unread",
      });
      const carol = await inviteMentionMember(app, admin.client, "carol-unread", {
        handle: "carol-unread",
        displayName: "Carol Unread",
      });
      const room = await createChannel(admin.client, {
        slug: "mention-unread-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await addToChannel(admin.client, room.channel.id, carol.user.id);

      // Root mention (1), plain root (2), and a Reply mention (3) in the plain
      // root's Thread. Bob participates in both Threads: at 0 for the root
      // mention and at 2 for the Reply mention.
      const rootMention1 = await sendMessage(admin.client, room.channel.id, {
        body: "Ping @bob-unread once",
      });
      const rootPlain = await sendMessage(admin.client, room.channel.id, {
        body: "Plain root",
      });
      await sendReply(carol.client, room.channel.id, rootPlain.message.id, {
        body: "Reply ping @bob-unread",
      });
      expect([rootMention1.message.sequence, rootPlain.message.sequence]).toEqual([1, 2]);

      // Bob: two unread roots (1 and 2) and two unread mentions (root 1 +
      // Reply 3). Replies never inflate unread root counts.
      const bobInitial = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobInitial.unreadCount).toBe(2);
      expect(bobInitial.unreadMentionCount).toBe(2);
      // Carol authored the Reply and was never mentioned: roots still count,
      // Reply and Bob's Mentions do not affect her mention count.
      const carolInitial = await conversationSummaryFor(carol.client, room.channel.id);
      expect(carolInitial.unreadCount).toBe(2);
      expect(carolInitial.unreadMentionCount).toBe(0);
      // Admin authored both roots and the Reply does not count as root unread.
      const adminInitial = await conversationSummaryFor(admin.client, room.channel.id);
      expect(adminInitial.unreadCount).toBe(0);
      expect(adminInitial.unreadMentionCount).toBe(0);

      // Root mentions belong to the Conversation, Reply mentions to the Thread.
      const bobRootPlainThread = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootPlain.message.id,
      );
      expect(bobRootPlainThread.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: rootPlain.message.id,
        participant: true,
        readSequence: 2,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 3,
        unreadReplyCount: 1,
        unreadMentionCount: 1,
      });
      const bobRootMentionThread = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootMention1.message.id,
      );
      expect(bobRootMentionThread.threadState).toMatchObject({
        participant: true,
        readSequence: 0,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 1,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      const carolRootMentionThread = await fetchThreadBody(
        carol.client,
        room.channel.id,
        rootMention1.message.id,
      );
      expect(carolRootMentionThread.threadState).toMatchObject({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });

      // Reading the Conversation clears root unread and the root mention, but
      // not the Reply mention or Thread unread Replies.
      const bobConversationRead = await markConversationRead(bob.client, room.channel.id, {
        sequence: 2,
      });
      expect(bobConversationRead.readState).toEqual({
        conversationId: room.channel.id,
        readSequence: 2,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 3,
        unreadCount: 0,
        unreadMentionCount: 1,
      });
      const bobAfterConversationRead = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobAfterConversationRead.unreadCount).toBe(0);
      expect(bobAfterConversationRead.unreadMentionCount).toBe(1);
      const bobRootPlainAfterConv = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootPlain.message.id,
      );
      expect(bobRootPlainAfterConv.threadState.unreadReplyCount).toBe(1);
      expect(bobRootPlainAfterConv.threadState.unreadMentionCount).toBe(1);

      // Reading the Thread clears its unread Replies and Reply mention, which
      // also clears the Conversation's unread mention count.
      const bobThreadRead = await markThreadRead(bob.client, room.channel.id, rootPlain.message.id, {
        sequence: 3,
      });
      expect(bobThreadRead.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: rootPlain.message.id,
        participant: true,
        readSequence: 3,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 3,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      const bobAfterThreadRead = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobAfterThreadRead.unreadCount).toBe(0);
      expect(bobAfterThreadRead.unreadMentionCount).toBe(0);
      expect(bobAfterThreadRead.unreadCount).toBe(0);
      // Thread reads never advance the Conversation read position.
      const bobConversationState = await markConversationRead(bob.client, room.channel.id, {
        sequence: 2,
      });
      expect(bobConversationState.readState.readSequence).toBe(2);

      // A new root mention (4) and Reply mention (5): reading the Thread first
      // clears only the Reply mention; the root mention stays unread until the
      // Conversation is read.
      const rootMention2 = await sendMessage(admin.client, room.channel.id, {
        body: "Second ping @bob-unread",
      });
      expect(rootMention2.message.sequence).toBe(4);
      await sendReply(carol.client, room.channel.id, rootMention2.message.id, {
        body: "Second reply ping @bob-unread",
      });
      const bobBeforeReverse = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobBeforeReverse.unreadCount).toBe(1);
      expect(bobBeforeReverse.unreadMentionCount).toBe(2);
      const bobRootMention2Thread = await fetchThreadBody(
        bob.client,
        room.channel.id,
        rootMention2.message.id,
      );
      expect(bobRootMention2Thread.threadState).toMatchObject({
        participant: true,
        readSequence: 3,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 5,
        unreadReplyCount: 1,
        unreadMentionCount: 1,
      });
      const bobThreadRead2 = await markThreadRead(bob.client, room.channel.id, rootMention2.message.id, {
        sequence: 5,
      });
      expect(bobThreadRead2.threadState.unreadReplyCount).toBe(0);
      expect(bobThreadRead2.threadState.unreadMentionCount).toBe(0);
      const bobAfterThreadRead2 = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobAfterThreadRead2.unreadCount).toBe(1);
      expect(bobAfterThreadRead2.unreadMentionCount).toBe(1);
      const bobConversationRead2 = await markConversationRead(bob.client, room.channel.id, {
        sequence: 4,
      });
      expect(bobConversationRead2.readState.unreadCount).toBe(0);
      expect(bobConversationRead2.readState.unreadMentionCount).toBe(0);
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(0);

      // DM parity: Reply mentions count as Conversation mention unread and
      // Thread mention unread; Conversation reads clear only root mentions and
      // Thread reads clear only Reply mentions.
      const dmPlain = await sendDirectMessage(admin.client, bob.user.id, {
        body: "DM plain root",
      });
      const dmId = dmPlain.conversation.id;
      await sendReply(admin.client, dmId, dmPlain.message.id, {
        body: "DM reply ping @bob-unread",
      });
      const bobDmAfterReply = await conversationSummaryFor(bob.client, dmId);
      expect(bobDmAfterReply.unreadCount).toBe(1);
      expect(bobDmAfterReply.unreadMentionCount).toBe(1);
      const bobDmThread = await fetchThreadBody(bob.client, dmId, dmPlain.message.id);
      expect(bobDmThread.threadState).toEqual({
        conversationId: dmId,
        rootMessageId: dmPlain.message.id,
        participant: true,
        readSequence: 1,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 2,
        unreadReplyCount: 1,
        unreadMentionCount: 1,
      });
      const bobDmConversationRead = await markConversationRead(bob.client, dmId, { sequence: 1 });
      expect(bobDmConversationRead.readState.unreadCount).toBe(0);
      expect(bobDmConversationRead.readState.unreadMentionCount).toBe(1);
      const bobDmThreadRead = await markThreadRead(bob.client, dmId, dmPlain.message.id, {
        sequence: 2,
      });
      expect(bobDmThreadRead.threadState.unreadReplyCount).toBe(0);
      expect(bobDmThreadRead.threadState.unreadMentionCount).toBe(0);
      expect((await conversationSummaryFor(bob.client, dmId)).unreadMentionCount).toBe(0);

      const dmRootMention = await sendMessage(admin.client, dmId, {
        body: "DM root ping @bob-unread",
      });
      expect(dmRootMention.message.sequence).toBe(3);
      const bobDmRootMention = await conversationSummaryFor(bob.client, dmId);
      expect(bobDmRootMention.unreadCount).toBe(1);
      expect(bobDmRootMention.unreadMentionCount).toBe(1);
      const bobDmRootMentionThread = await fetchThreadBody(bob.client, dmId, dmRootMention.message.id);
      expect(bobDmRootMentionThread.threadState).toMatchObject({
        participant: true,
        readSequence: 2,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 3,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      // Reading the Thread does not clear the root mention.
      await markThreadRead(bob.client, dmId, dmRootMention.message.id, { sequence: 3 });
      expect((await conversationSummaryFor(bob.client, dmId)).unreadMentionCount).toBe(1);
      const bobDmConversationRead2 = await markConversationRead(bob.client, dmId, { sequence: 3 });
      expect(bobDmConversationRead2.readState.unreadCount).toBe(0);
      expect(bobDmConversationRead2.readState.unreadMentionCount).toBe(0);

      // Direct Mentions follow position rules regardless of authorship: a
      // self-mention in the Admin's own unread root is unread for the Admin
      // (own root Messages are still excluded from unreadCount).
      const selfMention = await sendMessage(admin.client, room.channel.id, {
        body: "Self ping @admin-unread",
      });
      expect(selfMention.message.sequence).toBe(6);
      const adminAfterSelfMention = await conversationSummaryFor(admin.client, room.channel.id);
      expect(adminAfterSelfMention.unreadCount).toBe(0);
      expect(adminAfterSelfMention.unreadMentionCount).toBe(1);
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(0);
      expect((await conversationSummaryFor(carol.client, room.channel.id)).unreadMentionCount).toBe(
        0,
      );
    });
  }, 30_000);
});
