import { describe, expect, it } from "vitest";

import {
  addReaction,
  createChannel,
  deleteMessage,
  editMessage,
  fetchMentions,
  fetchThread,
  markConversationRead,
  markThreadRead,
  requestMentions,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uploadPendingAttachment,
  type RunningApp,
} from "../harness";
import {
  addToChannel,
  conversationSummaryFor,
  inviteMentionMember,
  removeFromChannel,
  setupMentionAdmin,
} from "./mention-fixtures";
import type { ApiErrorBody, ConversationListResponse } from "../../src/shared/api";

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

describe("GET /api/mentions", () => {
  it("lists the acting Member's direct Mentions newest-first with Conversation and Thread context and derived read state", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mentions View", "admin-view");
      const bob = await inviteMentionMember(app, admin.client, "bob-view", {
        handle: "bob-view",
        displayName: "Bob View",
      });
      const carol = await inviteMentionMember(app, admin.client, "carol-view", {
        handle: "carol-view",
        displayName: "Carol View",
      });
      const room = await createChannel(admin.client, {
        slug: "mentions-view-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await addToChannel(admin.client, room.channel.id, carol.user.id);

      // Each Mention gets a distinct Mention timestamp so newest-first ordering
      // is deterministic.
      const upload = await uploadPendingAttachment(admin.client, {
        filename: "context.txt",
        contentType: "text/plain",
        bytes: new Uint8Array([1, 2, 3]),
      });
      const m1 = await sendMessage(admin.client, room.channel.id, {
        body: "Root ping @bob-view",
        attachmentIds: [upload.attachment.id],
      });
      await sleep(10);
      const m2 = await sendMessage(admin.client, room.channel.id, {
        body: "Plain root",
      });
      await sleep(10);
      const m3 = await sendReply(carol.client, room.channel.id, m2.message.id, {
        body: "Reply ping @bob-view",
      });
      await sleep(10);
      const m4 = await sendDirectMessage(admin.client, bob.user.id, {
        body: "DM ping @bob-view",
      });
      const dmId = m4.conversation.id;
      await sleep(10);
      const m5 = await sendReply(admin.client, dmId, m4.message.id, {
        body: "DM reply ping @bob-view",
      });
      await sleep(10);
      const m6 = await sendMessage(admin.client, room.channel.id, {
        body: "Self ping @admin-view",
      });

      // Viewer-specific Reactions and canonical Message fields travel with the
      // Mention item.
      await addReaction(carol.client, m1.message.id, "👍");
      await addReaction(bob.client, m1.message.id, "👍");

      const bobMentions = await fetchMentions(bob.client);
      expect(bobMentions.nextCursor).toBeNull();
      expect(bobMentions.mentions.map((item) => item.messageId)).toEqual([
        m5.message.id,
        m4.message.id,
        m3.message.id,
        m1.message.id,
      ]);
      expect(bobMentions.mentions.map((item) => item.unread)).toEqual([true, true, true, true]);

      const dmReplyItem = bobMentions.mentions[0]!;
      expect(dmReplyItem.mentionedAt).toBe(m5.message.createdAt);
      expect(dmReplyItem.conversation).toEqual({
        id: dmId,
        kind: "dm",
        channel: null,
        dm: { counterpart: admin.author },
      });
      expect(dmReplyItem.thread).toEqual({
        rootMessageId: m4.message.id,
        rootAuthor: admin.author,
        rootExcerpt: "DM ping @bob-view",
        rootDeleted: false,
      });
      expect(dmReplyItem.message.rootMessageId).toBe(m4.message.id);
      expect(dmReplyItem.message.body).toBe("DM reply ping @bob-view");
      expect(dmReplyItem.message.mentions).toEqual([bob.author]);
      expect(dmReplyItem.message.thread).toBeNull();

      const dmRootItem = bobMentions.mentions[1]!;
      expect(dmRootItem.thread).toBeNull();
      expect(dmRootItem.message.thread?.replyCount).toBe(1);
      expect(dmRootItem.message.thread?.lastReplyAuthor).toEqual(admin.author);
      expect(dmRootItem.conversation.kind).toBe("dm");

      const replyItem = bobMentions.mentions[2]!;
      expect(replyItem.conversation).toEqual({
        id: room.channel.id,
        kind: "channel",
        channel: {
          id: room.channel.id,
          slug: "mentions-view-room",
          visibility: "public",
          isGeneral: false,
          joined: true,
          topic: null,
          archivedAt: null,
          previousSlugs: [],
        },
        dm: null,
      });
      expect(replyItem.thread).toEqual({
        rootMessageId: m2.message.id,
        rootAuthor: admin.author,
        rootExcerpt: "Plain root",
        rootDeleted: false,
      });
      expect(replyItem.message.rootMessageId).toBe(m2.message.id);
      expect(replyItem.message.mentions).toEqual([bob.author]);

      const rootItem = bobMentions.mentions[3]!;
      expect(rootItem.thread).toBeNull();
      expect(rootItem.message.body).toBe("Root ping @bob-view");
      expect(rootItem.message.attachments).toEqual([upload.attachment]);
      expect(rootItem.message.reactions).toHaveLength(1);
      expect(rootItem.message.reactions[0]?.emoji).toBe("👍");
      expect(rootItem.message.reactions[0]?.count).toBe(2);
      expect(rootItem.message.reactions[0]?.reactedByMe).toBe(true);
      expect(
        rootItem.message.reactions[0]?.reactors.map((reactor) => reactor.id).sort(),
      ).toEqual([bob.user.id, carol.user.id].sort());
      expect(rootItem.message.thread?.replyCount).toBe(0);
      expect(rootItem.message.mentions).toEqual([bob.author]);

      // Every direct Mention of the acting Member is listed, and no other
      // Member's Mentions or email addresses leak.
      const adminMentions = await fetchMentions(admin.client);
      expect(adminMentions.mentions.map((item) => item.messageId)).toEqual([m6.message.id]);
      expect(adminMentions.mentions[0]?.unread).toBe(true);
      expect(adminMentions.mentions[0]?.thread).toBeNull();
      expect(adminMentions.mentions[0]?.conversation.kind).toBe("channel");
      const carolMentions = await fetchMentions(carol.client);
      expect(carolMentions.mentions).toEqual([]);
      expect(carolMentions.nextCursor).toBeNull();
      for (const [response, emails] of [
        [bobMentions.response, [bob.email, admin.email, carol.email]] as const,
        [adminMentions.response, [bob.email, admin.email, carol.email]] as const,
      ]) {
        expect(response.bodyText).not.toContain("@example.test");
        for (const email of emails) {
          expect(response.bodyText).not.toContain(email);
        }
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
      expect(bobMentions.response.bodyText).not.toContain("Self ping @admin-view");

      // Reading the Conversation clears root Mentions only; Reply Mentions and
      // Thread unread state remain until the Thread is read.
      const roomRead = await markConversationRead(bob.client, room.channel.id, { sequence: 4 });
      expect(roomRead.readState.unreadMentionCount).toBe(1);
      const dmRead = await markConversationRead(bob.client, dmId, { sequence: 1 });
      expect(dmRead.readState.unreadMentionCount).toBe(1);
      const bobAfterConversationRead = await fetchMentions(bob.client);
      expect(bobAfterConversationRead.mentions.map((item) => item.messageId)).toEqual([
        m5.message.id,
        m4.message.id,
        m3.message.id,
        m1.message.id,
      ]);
      expect(bobAfterConversationRead.mentions.map((item) => item.unread)).toEqual([
        true,
        false,
        true,
        false,
      ]);
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(1);
      expect((await conversationSummaryFor(bob.client, dmId)).unreadMentionCount).toBe(1);

      // Reading both Threads clears the Reply Mentions.
      await markThreadRead(bob.client, room.channel.id, m2.message.id, { sequence: 3 });
      await markThreadRead(bob.client, dmId, m4.message.id, { sequence: 2 });
      const bobAfterThreadRead = await fetchMentions(bob.client);
      expect(bobAfterThreadRead.mentions.map((item) => item.unread)).toEqual([
        false,
        false,
        false,
        false,
      ]);
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(0);
      expect((await conversationSummaryFor(bob.client, dmId)).unreadMentionCount).toBe(0);

      // Reverse order: a new root mention plus a Reply mention in the same
      // Thread. Reading the Thread clears only the Reply mention while the root
      // mention stays unread until the Conversation is read.
      await sleep(10);
      const rootMention = await sendMessage(admin.client, room.channel.id, {
        body: "Second root ping @bob-view",
      });
      await sleep(10);
      const replyMention = await sendReply(carol.client, room.channel.id, rootMention.message.id, {
        body: "Second reply ping @bob-view",
      });
      const bobBeforeReverse = await fetchMentions(bob.client);
      expect(bobBeforeReverse.mentions.slice(0, 2).map((item) => item.messageId)).toEqual([
        replyMention.message.id,
        rootMention.message.id,
      ]);
      expect(bobBeforeReverse.mentions.slice(0, 2).map((item) => item.unread)).toEqual([
        true,
        true,
      ]);
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(2);
      const rootMentionThread = await fetchThread(
        bob.client,
        room.channel.id,
        rootMention.message.id,
      );
      expect(rootMentionThread.threadState).toMatchObject({
        participant: true,
        readSequence: 4,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 6,
        unreadReplyCount: 1,
        unreadMentionCount: 1,
      });
      const threadRead = await markThreadRead(bob.client, room.channel.id, rootMention.message.id, {
        sequence: 6,
      });
      expect(threadRead.threadState.unreadMentionCount).toBe(0);
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(1);
      const bobAfterReverseThreadRead = await fetchMentions(bob.client);
      expect(bobAfterReverseThreadRead.mentions[0]?.messageId).toBe(replyMention.message.id);
      expect(bobAfterReverseThreadRead.mentions[0]?.unread).toBe(false);
      expect(bobAfterReverseThreadRead.mentions[1]?.messageId).toBe(rootMention.message.id);
      expect(bobAfterReverseThreadRead.mentions[1]?.unread).toBe(true);
      const conversationRead = await markConversationRead(bob.client, room.channel.id, {
        sequence: 5,
      });
      expect(conversationRead.readState.unreadMentionCount).toBe(0);
      const bobAfterReverseConversationRead = await fetchMentions(bob.client);
      expect(bobAfterReverseConversationRead.mentions.every((item) => !item.unread)).toBe(true);
    });
  }, 30_000);

  it("filters inaccessible Conversations, Tombstones, and deleted Mentions while paging without gaps or duplicates", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mentions Access", "admin-page");
      const bob = await inviteMentionMember(app, admin.client, "bob-page", {
        handle: "bob-page",
        displayName: "Bob Page",
      });
      const pub = await createChannel(admin.client, {
        slug: "view-pub",
        visibility: "public",
      });
      const priv = await createChannel(admin.client, {
        slug: "view-priv",
        visibility: "private",
      });
      await addToChannel(admin.client, pub.channel.id, bob.user.id);
      await addToChannel(admin.client, priv.channel.id, bob.user.id);

      // Creation order interleaves accessible and inaccessible Mentions, with a
      // Tombstoned mentioning root in the middle.
      const pub1 = await sendMessage(admin.client, pub.channel.id, {
        body: "pub one @bob-page",
      });
      await sleep(10);
      const priv1 = await sendMessage(admin.client, priv.channel.id, {
        body: "priv one @bob-page",
      });
      await sleep(10);
      const pub2 = await sendMessage(admin.client, pub.channel.id, {
        body: "pub two @bob-page",
      });
      await sleep(10);
      const tomb = await sendMessage(admin.client, pub.channel.id, {
        body: "tomb @bob-page",
      });
      await sleep(10);
      const priv2 = await sendMessage(admin.client, priv.channel.id, {
        body: "priv two @bob-page",
      });
      await sleep(10);
      const pub3 = await sendMessage(admin.client, pub.channel.id, {
        body: "pub three @bob-page",
      });

      // Bob loses access to the private Channel, the Tombstoned Message loses
      // its Mention, and Bob is promoted to Admin (Admins have no override).
      await removeFromChannel(admin.client, priv.channel.id, bob.user.id);
      await deleteMessage(admin.client, tomb.message.id);
      const promote = await admin.client.patch(`/api/admin/members/${bob.user.id}`, {
        json: { role: "admin" },
      });
      expect(promote.status).toBe(200);

      const all = await fetchMentions(bob.client);
      expect(all.nextCursor).toBeNull();
      expect(all.mentions.map((item) => item.messageId)).toEqual([
        pub3.message.id,
        pub2.message.id,
        pub1.message.id,
      ]);
      const listedIds = new Set(all.mentions.map((item) => item.messageId));
      for (const hidden of [priv1, priv2, tomb]) {
        expect(listedIds.has(hidden.message.id)).toBe(false);
      }
      expect(all.response.bodyText).not.toContain("priv one");
      expect(all.response.bodyText).not.toContain("priv two");
      expect(all.response.bodyText).not.toContain("tomb @bob-page");

      // Conversation summaries expose counts only for accessible Conversations.
      const bobListResponse = await bob.client.get("/api/conversations");
      expect(bobListResponse.status).toBe(200);
      const bobConversations = bobListResponse.json<ConversationListResponse>().conversations;
      expect(bobConversations.some((conversation) => conversation.id === priv.channel.id)).toBe(false);
      expect(bobConversations.find((entry) => entry.id === pub.channel.id)?.unreadMentionCount).toBe(3);
      expect((await conversationSummaryFor(bob.client, pub.channel.id)).unreadCount).toBe(3);

      // Pages of one and two items advance past the filtered rows with no gaps
      // or duplicates.
      const page1 = await fetchMentions(bob.client, { limit: 2 });
      expect(page1.mentions.map((item) => item.messageId)).toEqual([
        pub3.message.id,
        pub2.message.id,
      ]);
      expect(page1.nextCursor).not.toBeNull();
      const page2 = await fetchMentions(bob.client, { before: page1.nextCursor, limit: 2 });
      expect(page2.mentions.map((item) => item.messageId)).toEqual([pub1.message.id]);
      expect(page2.nextCursor).toBeNull();

      const single1 = await fetchMentions(bob.client, { limit: 1 });
      expect(single1.mentions.map((item) => item.messageId)).toEqual([pub3.message.id]);
      const single2 = await fetchMentions(bob.client, { before: single1.nextCursor, limit: 1 });
      expect(single2.mentions.map((item) => item.messageId)).toEqual([pub2.message.id]);
      const single3 = await fetchMentions(bob.client, { before: single2.nextCursor, limit: 1 });
      expect(single3.mentions.map((item) => item.messageId)).toEqual([pub1.message.id]);
      expect(single3.nextCursor).toBeNull();
      const seen = [
        ...single1.mentions,
        ...single2.mentions,
        ...single3.mentions,
      ].map((item) => item.messageId);
      expect(new Set(seen).size).toBe(3);

      // An Admin without private-Channel access still gets the same not-found
      // and never sees the private Mentions.
      const privateMessages = await bob.client.get(
        `/api/conversations/${encodeURIComponent(priv.channel.id)}/messages`,
      );
      expect(privateMessages.status).toBe(404);
      expect((await fetchMentions(bob.client)).mentions).toHaveLength(3);

      // Leaving the public Channel filters its Mentions and counts too.
      expect((await bob.client.post(`/api/channels/${pub.channel.id}/leave`)).status).toBe(200);
      const afterLeave = await fetchMentions(bob.client);
      expect(afterLeave.mentions).toEqual([]);
      const afterLeaveConversations = await bob.client.get("/api/conversations");
      expect(
        afterLeaveConversations
          .json<ConversationListResponse>()
          .conversations.some((entry) => entry.id === pub.channel.id),
      ).toBe(false);
    });
  }, 30_000);

  it("reconciles edited Mentions and derives newly added older Mentions from read positions", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mentions Edit View", "admin-edit-view");
      const bob = await inviteMentionMember(app, admin.client, "bob-edit-view", {
        handle: "bob-edit-view",
        displayName: "Bob Edit View",
      });
      const carol = await inviteMentionMember(app, admin.client, "carol-edit-view", {
        handle: "carol-edit-view",
        displayName: "Carol Edit View",
      });
      const room = await createChannel(admin.client, {
        slug: "mentions-edit-view",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await addToChannel(admin.client, room.channel.id, carol.user.id);

      const root1 = await sendMessage(admin.client, room.channel.id, {
        body: "Old root",
      });
      const bobRoot = await sendMessage(bob.client, room.channel.id, {
        body: "Bob root",
      });
      const earlyReply = await sendReply(carol.client, room.channel.id, bobRoot.message.id, {
        body: "Early reply",
      });
      const lateReply = await sendReply(admin.client, room.channel.id, bobRoot.message.id, {
        body: "Late reply",
      });
      expect(
        [root1.message.sequence, bobRoot.message.sequence, earlyReply.message.sequence, lateReply.message.sequence],
      ).toEqual([1, 2, 3, 4]);
      // Bob reads the Conversation to the newest root (2) and reads the Thread
      // to its newest Reply (4).
      await markConversationRead(bob.client, room.channel.id, { sequence: 2 });
      await markThreadRead(bob.client, room.channel.id, bobRoot.message.id, { sequence: 4 });

      // Adding a Mention to the older root derives read state from the
      // Conversation position (1 <= 2), so the Mention appears read; it still
      // creates participation at root - 1.
      await sleep(10);
      const root1Edited = await editMessage(admin.client, root1.message.id, {
        body: "Old root @bob-edit-view",
      });
      expect(root1Edited.message.mentions).toEqual([bob.author]);
      const root1Thread = await fetchThread(bob.client, room.channel.id, root1.message.id);
      expect(root1Thread.threadState).toMatchObject({
        participant: true,
        readSequence: 0,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 1,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      const afterRootAdd = await fetchMentions(bob.client);
      expect(afterRootAdd.mentions.map((item) => item.messageId)).toEqual([root1.message.id]);
      expect(afterRootAdd.mentions[0]?.unread).toBe(false);
      expect(afterRootAdd.mentions[0]?.thread).toBeNull();
      // Editing a Message while keeping an unchanged Mention preserves that
      // Mention row's timestamp and ordering.
      const root1MentionedAt = afterRootAdd.mentions[0]!.mentionedAt;
      await editMessage(admin.client, root1.message.id, {
        body: "Old root @bob-edit-view updated",
      });
      const afterRetainedMentionEdit = await fetchMentions(bob.client);
      expect(afterRetainedMentionEdit.mentions.map((item) => item.messageId)).toEqual([
        root1.message.id,
      ]);
      expect(afterRetainedMentionEdit.mentions[0]?.mentionedAt).toBe(root1MentionedAt);

      // Adding a Mention to an older Reply inside a read Thread appears read;
      // removing it makes it disappear; adding it again brings it back.
      await sleep(10);
      await editMessage(carol.client, earlyReply.message.id, {
        body: "Early reply @bob-edit-view",
      });
      const afterReplyAdd = await fetchMentions(bob.client);
      expect(afterReplyAdd.mentions.map((item) => item.messageId)).toEqual([
        earlyReply.message.id,
        root1.message.id,
      ]);
      expect(afterReplyAdd.mentions[0]?.unread).toBe(false);
      expect(afterReplyAdd.mentions[0]?.thread).toEqual({
        rootMessageId: bobRoot.message.id,
        rootAuthor: bob.author,
        rootExcerpt: "Bob root",
        rootDeleted: false,
      });
      await editMessage(carol.client, earlyReply.message.id, {
        body: "Early reply without mention",
      });
      const afterReplyRemove = await fetchMentions(bob.client);
      expect(afterReplyRemove.mentions.map((item) => item.messageId)).toEqual([root1.message.id]);
      await editMessage(carol.client, earlyReply.message.id, {
        body: "Early reply @bob-edit-view again",
      });
      const afterReplyReadd = await fetchMentions(bob.client);
      expect(afterReaddIds(afterReplyReadd)).toEqual([earlyReply.message.id, root1.message.id]);
      expect(afterReplyReadd.mentions[0]?.unread).toBe(false);

      // A new Thread where Bob is the root author (read at 5) starts with two
      // unread Replies. Adding Mentions to those older Replies (6 and 7) makes
      // them unread because their sequences are after Bob's Thread position.
      await sleep(10);
      const bobRootTwo = await sendMessage(bob.client, room.channel.id, {
        body: "Bob root two",
      });
      const replySix = await sendReply(carol.client, room.channel.id, bobRootTwo.message.id, {
        body: "Reply six",
      });
      const replySeven = await sendReply(admin.client, room.channel.id, bobRootTwo.message.id, {
        body: "Reply seven",
      });
      await sleep(10);
      await editMessage(carol.client, replySix.message.id, {
        body: "Reply six @bob-edit-view",
      });
      const mentionsWithReplySix = await fetchMentions(bob.client);
      expect(mentionsWithReplySix.mentions[0]?.messageId).toBe(replySix.message.id);
      expect(mentionsWithReplySix.mentions[0]?.unread).toBe(true);
      const bobRootTwoThreadAfterSix = await fetchThread(
        bob.client,
        room.channel.id,
        bobRootTwo.message.id,
      );
      expect(bobRootTwoThreadAfterSix.threadState).toMatchObject({
        participant: true,
        readSequence: 5,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 7,
        unreadReplyCount: 2,
        unreadMentionCount: 1,
      });
      let bobSummary = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummary.unreadMentionCount).toBe(1);
      // Bob authored both live roots and read root 1, so Replies/Mentions
      // never inflate his Conversation unread root count.
      expect(bobSummary.unreadCount).toBe(0);

      await sleep(10);
      await editMessage(admin.client, replySeven.message.id, {
        body: "Reply seven @bob-edit-view",
      });
      const mentionsWithBothReplies = await fetchMentions(bob.client);
      expect(mentionsWithBothReplies.mentions.slice(0, 2).map((item) => item.messageId)).toEqual([
        replySeven.message.id,
        replySix.message.id,
      ]);
      expect(mentionsWithBothReplies.mentions.slice(0, 2).map((item) => item.unread)).toEqual([
        true,
        true,
      ]);
      const bobRootTwoThreadAfterSeven = await fetchThread(
        bob.client,
        room.channel.id,
        bobRootTwo.message.id,
      );
      expect(bobRootTwoThreadAfterSeven.threadState.unreadMentionCount).toBe(2);
      bobSummary = await conversationSummaryFor(bob.client, room.channel.id);
      expect(bobSummary.unreadMentionCount).toBe(2);

      // Removing the Mention from the older Reply leaves the newer one.
      await editMessage(carol.client, replySix.message.id, {
        body: "Reply six without mention",
      });
      const mentionsAfterSixRemoved = await fetchMentions(bob.client);
      expect(mentionsAfterSixRemoved.mentions.some((item) => item.messageId === replySix.message.id)).toBe(
        false,
      );
      expect(mentionsAfterSixRemoved.mentions[0]?.messageId).toBe(replySeven.message.id);
      expect(mentionsAfterSixRemoved.mentions[0]?.unread).toBe(true);
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(1);
      const bobRootTwoThreadAfterRemove = await fetchThread(
        bob.client,
        room.channel.id,
        bobRootTwo.message.id,
      );
      expect(bobRootTwoThreadAfterRemove.threadState.unreadMentionCount).toBe(1);

      // Reading the Thread clears the remaining Reply Mention and its unread
      // status; removing the Mention then makes the item disappear.
      await markThreadRead(bob.client, room.channel.id, bobRootTwo.message.id, { sequence: 7 });
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(0);
      const mentionsAfterThreadRead = await fetchMentions(bob.client);
      expect(mentionsAfterThreadRead.mentions.find((item) => item.messageId === replySeven.message.id)?.unread).toBe(
        false,
      );
      await editMessage(admin.client, replySeven.message.id, {
        body: "Reply seven without mention",
      });
      const mentionsAfterSevenRemoved = await fetchMentions(bob.client);
      expect(mentionsAfterSevenRemoved.mentions.map((item) => item.messageId)).toEqual([
        earlyReply.message.id,
        root1.message.id,
      ]);
      // Removing the older root Mention releases the mention-only participant.
      await editMessage(admin.client, root1.message.id, {
        body: "Old root without mention",
      });
      const root1ThreadAfterRemove = await fetchThread(bob.client, room.channel.id, root1.message.id);
      expect(root1ThreadAfterRemove.threadState).toMatchObject({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      });
      await editMessage(carol.client, earlyReply.message.id, {
        body: "Early reply without mention at the end",
      });
      const finalMentions = await fetchMentions(bob.client);
      expect(finalMentions.mentions).toEqual([]);
      expect(finalMentions.nextCursor).toBeNull();
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(0);
    });
  }, 30_000);

  it("defaults to 50 items, caps pages at 100, and pages all Mentions without duplicates", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mentions Paging", "admin-cap");
      const bob = await inviteMentionMember(app, admin.client, "bob-cap", {
        handle: "bob-cap",
        displayName: "Bob Cap",
      });
      const room = await createChannel(admin.client, {
        slug: "mentions-cap-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);

      const sentIds: string[] = [];
      for (let index = 1; index <= 101; index += 1) {
        const sent = await sendMessage(admin.client, room.channel.id, {
          body: `Mention ${index} @bob-cap`,
        });
        sentIds.push(sent.message.id);
      }

      // Default page size is 50.
      const defaultPage = await fetchMentions(bob.client);
      expect(defaultPage.mentions).toHaveLength(50);
      expect(defaultPage.nextCursor).not.toBeNull();

      // A page limit above the cap is capped at 100.
      const capped = await fetchMentions(bob.client, { limit: 1000 });
      expect(capped.mentions).toHaveLength(100);
      expect(capped.nextCursor).not.toBeNull();
      const cappedRemainder = await fetchMentions(bob.client, {
        before: capped.nextCursor,
        limit: 1000,
      });
      expect(cappedRemainder.mentions).toHaveLength(1);
      expect(cappedRemainder.nextCursor).toBeNull();

      // Walking default pages yields every Mention exactly once.
      const collected: string[] = defaultPage.mentions.map((item) => item.messageId);
      let cursor = defaultPage.nextCursor;
      let pages = 1;
      while (cursor !== null) {
        const page = await fetchMentions(bob.client, { before: cursor });
        pages += 1;
        expect(page.mentions.length).toBeLessThanOrEqual(50);
        collected.push(...page.mentions.map((item) => item.messageId));
        cursor = page.nextCursor;
      }
      expect(pages).toBe(3);
      expect(collected).toHaveLength(101);
      expect(new Set(collected).size).toBe(101);
      expect([...collected].sort()).toEqual([...sentIds].sort());
      expect((await conversationSummaryFor(bob.client, room.channel.id)).unreadMentionCount).toBe(
        101,
      );
    });
  }, 30_000);

  it("rejects unauthenticated, deactivated, wrong-method, and malformed queries", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Mentions Auth", "admin-auth-view");
      const bob = await inviteMentionMember(app, admin.client, "bob-auth-view", {
        handle: "bob-auth-view",
        displayName: "Bob Auth View",
      });
      const room = await createChannel(admin.client, {
        slug: "mentions-auth-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await sendMessage(admin.client, room.channel.id, {
        body: "Ping @bob-auth-view",
      });

      const anonymous = app.client();
      const anonymousResponse = await requestMentions(anonymous);
      expect(anonymousResponse.status).toBe(401);

      const postResponse = await admin.client.post("/api/mentions", { json: {} });
      expect(postResponse.status).toBe(405);
      expect(postResponse.headers.get("allow")).toBe("GET");

      for (const query of [
        { limit: "0" },
        { limit: "-1" },
        { limit: "1.5" },
        { limit: "abc" },
        { before: "not-a-cursor" },
        { before: `${new Date().toISOString()}|` },
      ]) {
        const response = await requestMentions(admin.client, query);
        expect(response.status, JSON.stringify(query)).toBe(422);
        expect(response.json<ApiErrorBody>().error.code).toBe("validation_failed");
      }

      const bobMentions = await fetchMentions(bob.client);
      expect(bobMentions.mentions).toHaveLength(1);
      expect(bobMentions.response.bodyText).not.toContain("@example.test");
      expect(bobMentions.response.bodyText).not.toContain("bob-auth-view@example.test");

      // Deactivation revokes the session, so mentions cannot be read.
      const deactivate = await admin.client.patch(`/api/admin/members/${bob.user.id}`, {
        json: { status: "deactivated" },
      });
      expect(deactivate.status).toBe(200);
      expect((await requestMentions(bob.client)).status).toBe(401);
    });
  }, 30_000);
});

function afterReaddIds(result: Awaited<ReturnType<typeof fetchMentions>>): string[] {
  return result.mentions.map((item) => item.messageId);
}
