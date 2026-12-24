import { describe, expect, it } from "vitest";

import type {
  ConversationReadState,
  MentionItem,
  Message,
  ThreadReadState,
} from "../../src/shared/api";
import { applyReadStateToMentionItems } from "../../src/web/mention-list-state";

const AUTHOR = {
  id: "usr_ada",
  handle: "ada",
  displayName: "Ada",
  avatar: { initials: "AD", color: "#0369a1", imageUrl: null },
};

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_root",
    conversationId: "cnv_room",
    sequence: 1,
    author: AUTHOR,
    body: "Hello",
    attachments: [],
    mentions: [AUTHOR],
    channelMention: null,
    clientMessageId: "key-1",
    rootMessageId: null,
    thread: { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 },
    reactions: [],
    reactionsVersion: 0,
    linkPreview: null,
    linkPreviewVersion: 0,
    threadParticipant: false,
    unreadReplyCount: 0,
    createdAt: "2026-12-16T12:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function item(overrides: Partial<MentionItem> = {}): MentionItem {
  const rootMessage =
    overrides.message ??
    message();
  const rootId = rootMessage.rootMessageId ?? rootMessage.id;
  return {
    messageId: rootMessage.id,
    mentionedAt: rootMessage.createdAt,
    unread: true,
    conversation: {
      id: rootMessage.conversationId,
      kind: "channel",
      channel: {
        id: rootMessage.conversationId,
        slug: "room",
        visibility: "public",
        isGeneral: false,
        joined: true,
        topic: null,
        archivedAt: null,
        previousSlugs: [],
      },
      dm: null,
    },
    thread:
      rootMessage.rootMessageId === null
        ? null
        : {
            rootMessageId: rootId,
            rootAuthor: AUTHOR,
            rootExcerpt: "Root",
            rootDeleted: false,
          },
    message: rootMessage,
    ...overrides,
  };
}

function conversationState(overrides: Partial<ConversationReadState> = {}): ConversationReadState {
  return {
    conversationId: "cnv_room",
    readSequence: 0,
    readRevision: 0,
    markedUnread: false,
    latestSequence: 10,
    unreadCount: 0,
    unreadMentionCount: 1,
    ...overrides,
  };
}

function threadState(overrides: Partial<ThreadReadState> = {}): ThreadReadState {
  return {
    conversationId: "cnv_room",
    rootMessageId: "msg_root",
    participant: true,
    readSequence: 0,
    readRevision: 0,
    markedUnread: false,
    latestSequence: 10,
    unreadReplyCount: 0,
    unreadMentionCount: 1,
    ...overrides,
  };
}

describe("applyReadStateToMentionItems", () => {
  it("clears unread root Mentions at or before the Conversation read position only", () => {
    const rootRead = item({
      messageId: "msg_a",
      message: message({ id: "msg_a", sequence: 3 }),
    });
    const rootNewer = item({
      messageId: "msg_b",
      message: message({ id: "msg_b", sequence: 5 }),
    });
    const otherConversation = item({
      messageId: "msg_c",
      message: message({ id: "msg_c", conversationId: "cnv_other", sequence: 1 }),
    });
    const items = [rootRead, rootNewer, otherConversation];
    const updated = applyReadStateToMentionItems(items, {
      conversationReadState: conversationState({ readSequence: 3 }),
      threadReadState: null,
    });
    expect(updated.map((entry) => entry.unread)).toEqual([false, true, true]);

    // The same read position changes nothing and returns the same array.
    const same = applyReadStateToMentionItems(updated, {
      conversationReadState: conversationState({ readSequence: 3 }),
      threadReadState: null,
    });
    expect(same).toBe(updated);

    // Marking something before it unread makes the Mention unread again.
    const again = applyReadStateToMentionItems(updated, {
      conversationReadState: conversationState({ readSequence: 2 }),
      threadReadState: null,
    });
    expect(again.map((entry) => entry.unread)).toEqual([true, true, true]);
  });

  it("clears unread Reply Mentions at or before the Thread participant read position only", () => {
    const replyRead = item({
      messageId: "msg_r3",
      message: message({ id: "msg_r3", sequence: 3, rootMessageId: "msg_root" }),
    });
    const replyNewer = item({
      messageId: "msg_r5",
      message: message({ id: "msg_r5", sequence: 5, rootMessageId: "msg_root" }),
    });
    const replyOtherThread = item({
      messageId: "msg_other",
      message: message({ id: "msg_other", sequence: 2, rootMessageId: "msg_other_root" }),
    });
    const rootInThread = item({
      messageId: "msg_root",
      message: message({ id: "msg_root", sequence: 1 }),
    });
    const items = [replyRead, replyNewer, replyOtherThread, rootInThread];

    const updated = applyReadStateToMentionItems(items, {
      conversationReadState: null,
      threadReadState: threadState({ readSequence: 3 }),
    });
    expect(updated.map((entry) => entry.unread)).toEqual([false, true, true, true]);

    // A non-participant Thread state never marks Replies read, and Replies never
    // clear because of Conversation reads.
    const nonParticipant = applyReadStateToMentionItems(items, {
      conversationReadState: conversationState({ readSequence: 99 }),
      threadReadState: threadState({
        participant: false,
        readSequence: null,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      }),
    });
    // Conversation read still clears the root Mention only.
    expect(nonParticipant.map((entry) => entry.unread)).toEqual([true, true, true, false]);
  });

  it("applies a combined Thread + Conversation update atomically without resurrecting read items", () => {
    const rootRead = item({
      messageId: "msg_root_read",
      message: message({ id: "msg_root_read", sequence: 2 }),
    });
    const replyRead = item({
      messageId: "msg_reply",
      message: message({ id: "msg_reply", sequence: 4, rootMessageId: "msg_t" }),
    });
    const replyAlreadyRead = item({
      messageId: "msg_reply_old",
      unread: false,
      message: message({ id: "msg_reply_old", sequence: 1, rootMessageId: "msg_t" }),
    });
    const updated = applyReadStateToMentionItems([rootRead, replyRead, replyAlreadyRead], {
      conversationReadState: conversationState({ readSequence: 2, unreadMentionCount: 1 }),
      threadReadState: threadState({
        rootMessageId: "msg_t",
        readSequence: 4,
        unreadMentionCount: 0,
      }),
    });
    expect(updated.map((entry) => entry.unread)).toEqual([false, false, false]);
  });
});
