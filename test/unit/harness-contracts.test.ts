import { describe, expect, it } from "vitest";

import type {
  Attachment,
  AuthSessionResponse,
  Avatar,
  ChannelSummary,
  ConversationReadState,
  ConversationSummary,
  MemberDirectoryEntry,
  MemberSummary,
  MentionItem,
  Message,
  ReactionSummary,
  ThreadReadState,
  ThreadSummary,
} from "../../src/shared/api";
import {
  assertAttachmentSummary,
  assertAuthSessionResponse,
  assertAvatar,
  assertChannelSummary,
  assertConversationReadState,
  assertConversationSummary,
  assertDmConversationSummary,
  assertMemberDirectoryEntry,
  assertMemberSummary,
  assertMentionItem,
  assertMentionSummary,
  assertMessageSummary,
  assertReactionSummaryList,
  assertThreadReadState,
  assertThreadSummary,
} from "../harness/contracts";

const RESPONSE = { bodyText: '{"stub":true}' };

function validAvatar(imageUrl: string | null = "/api/avatars/avt_01"): Avatar {
  return { initials: "AL", color: "#4f46e5", imageUrl };
}

function validMember(overrides: Partial<MemberDirectoryEntry> = {}): MemberDirectoryEntry {
  return {
    id: "usr_ada",
    handle: "ada",
    displayName: "Ada Lovelace",
    avatar: validAvatar(),
    ...overrides,
  };
}

function validChannel(overrides: Partial<ChannelSummary> = {}): ChannelSummary {
  return {
    id: "chn_general",
    slug: "general",
    visibility: "public",
    isGeneral: true,
    joined: true,
    topic: null,
    archivedAt: null,
    previousSlugs: [],
    ...overrides,
  };
}

function validAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "att_01",
    filename: "spec.png",
    contentType: "image/png",
    byteSize: 128,
    ...overrides,
  };
}

function validThreadSummary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    replyCount: 1,
    lastReplyAt: "2026-12-17T10:01:00.000Z",
    lastReplyAuthor: validMember({ id: "usr_bob", handle: "bob", displayName: "Bob" }),
    version: 1,
    ...overrides,
  };
}

function validReaction(overrides: Partial<ReactionSummary> = {}): ReactionSummary {
  return {
    emoji: "👍",
    count: 1,
    reactors: [validMember()],
    reactedByMe: true,
    ...overrides,
  };
}

function validMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_01",
    conversationId: "chn_general",
    sequence: 1,
    author: validMember(),
    body: "Hello @bob",
    attachments: [validAttachment()],
    mentions: [validMember({ id: "usr_bob", handle: "bob", displayName: "Bob" })],
    channelMention: null,
    clientMessageId: "cmid_01",
    rootMessageId: null,
    thread: validThreadSummary(),
    reactions: [validReaction()],
    reactionsVersion: 1,
    linkPreview: null,
    linkPreviewVersion: 0,
    threadParticipant: true,
    unreadReplyCount: 0,
    createdAt: "2026-12-17T10:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function validDmConversation(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: "dm_01",
    kind: "dm",
    channel: null,
    dm: { counterpart: validMember({ id: "usr_bob", handle: "bob", displayName: "Bob" }) },
    lastActivityAt: "2026-12-17T10:00:00.000Z",
    unreadCount: 0,
    unreadMentionCount: 0,
    unreadThreadReplyCount: 0,
    unreadThreads: [],
    notificationPreference: "all",
    favoritedAt: null,
    ...overrides,
  };
}

function validMentionItem(overrides: Partial<MentionItem> = {}): MentionItem {
  const message = validMessage();
  return {
    messageId: message.id,
    mentionedAt: "2026-12-17T10:00:00.000Z",
    unread: true,
    conversation: {
      id: "chn_general",
      kind: "channel",
      channel: validChannel(),
      dm: null,
    },
    thread: null,
    message,
    ...overrides,
  };
}

function validMemberSummary(overrides: Partial<MemberSummary> = {}): MemberSummary {
  return {
    id: "usr_ada",
    email: "ada@example.test",
    handle: "ada",
    displayName: "Ada Lovelace",
    avatar: validAvatar(),
    role: "admin",
    status: "active",
    createdAt: "2026-12-17T09:00:00.000Z",
    joinedAt: "2026-12-17T09:00:00.000Z",
    updatedAt: "2026-12-17T09:00:00.000Z",
    passwordReset: null,
    adminIssuedReset: null,
    ...overrides,
  };
}

function validAuthSession(overrides: Partial<AuthSessionResponse> = {}): AuthSessionResponse {
  return {
    user: {
      id: "usr_ada",
      email: "ada@example.test",
      handle: "ada",
      displayName: "Ada Lovelace",
      avatar: validAvatar(),
      createdAt: "2026-12-17T09:00:00.000Z",
    },
    membership: {
      role: "admin",
      status: "active",
      createdAt: "2026-12-17T09:00:00.000Z",
    },
    workspace: {
      id: "wks_01",
      name: "Confab",
      createdAt: "2026-12-17T09:00:00.000Z",
    },
    generalChannel: validChannel(),
    capabilities: {
      manageWorkspace: true,
      manageInvites: true,
      manageMembers: true,
      moderatePublicChannels: true,
      createChannels: true,
      joinPublicChannels: true,
      startDirectMessages: true,
      manageOwnProfile: true,
    },
    emailEnabled: false,
    ...overrides,
  };
}

const BAD_AVATARS: readonly unknown[] = [
  { initials: "AL", color: "#4f46e5" },
  { initials: "AL", color: "#4f46e5", imageUrl: "" },
  { initials: "AL", color: "#4f46e5", imageUrl: "/api/avatars/" },
  { initials: "AL", color: "#4f46e5", imageUrl: "https://evil.example/avatar.png" },
  { initials: "AL", color: "#4f46e5", imageUrl: 42 },
  { initials: "AL", color: "#4f46e5", imageUrl: null, extra: true },
];

describe("harness contract assertions", () => {
  it("validates Avatars with null or /api/avatars/:id imageUrl and rejects drifted shapes", () => {
    expect(assertAvatar(RESPONSE, validAvatar(null))).toEqual(validAvatar(null));
    expect(assertAvatar(RESPONSE, validAvatar("/api/avatars/avt_123"))).toEqual(
      validAvatar("/api/avatars/avt_123"),
    );

    for (const bad of BAD_AVATARS) {
      expect(() => assertAvatar(RESPONSE, bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("validates email-free MemberDirectoryEntry and rejects leaked email or malformed Avatar", () => {
    expect(assertMemberDirectoryEntry(RESPONSE, validMember())).toEqual(validMember());

    expect(() =>
      assertMemberDirectoryEntry(RESPONSE, { ...validMember(), email: "ada@example.test" }),
    ).toThrow();
    expect(() => assertMemberDirectoryEntry(RESPONSE, { ...validMember(), role: "admin" })).toThrow();
    for (const badAvatar of BAD_AVATARS) {
      expect(() =>
        assertMemberDirectoryEntry(RESPONSE, { ...validMember(), avatar: badAvatar }),
      ).toThrow();
    }
  });

  it("validates ChannelSummary and ConversationSummary (Channel and DM) with exact keys and Avatar guards", () => {
    expect(assertChannelSummary(RESPONSE, validChannel())).toEqual(validChannel());
    expect(() => assertChannelSummary(RESPONSE, { ...validChannel(), extra: 1 })).toThrow();

    const channelConv: ConversationSummary = {
      id: "chn_general",
      kind: "channel",
      channel: validChannel(),
      dm: null,
      lastActivityAt: null,
      unreadCount: 0,
      unreadMentionCount: 0,
      unreadThreadReplyCount: 0,
      unreadThreads: [],
      notificationPreference: "mentions",
      favoritedAt: null,
    };
    expect(assertConversationSummary(RESPONSE, channelConv)).toEqual(channelConv);
    expect(() => assertDmConversationSummary(RESPONSE, channelConv)).toThrow();
    expect(() =>
      assertConversationSummary(RESPONSE, { ...channelConv, unreadThreadReplyCount: -1 }),
    ).toThrow();
    expect(() => {
      const { unreadThreadReplyCount: _omit, ...missingThreadReplies } = channelConv;
      return assertConversationSummary(RESPONSE, missingThreadReplies);
    }).toThrow();
    expect(() =>
      assertConversationSummary(RESPONSE, { ...channelConv, notificationPreference: "loud" }),
    ).toThrow();
    expect(() => {
      const { notificationPreference: _omit, ...missingPref } = channelConv;
      return assertConversationSummary(RESPONSE, missingPref);
    }).toThrow();

    const dmConv = validDmConversation();
    expect(assertDmConversationSummary(RESPONSE, dmConv)).toEqual(dmConv);
    expect(assertConversationSummary(RESPONSE, dmConv)).toEqual(dmConv);

    // Rejects leaked email or drifted Avatar imageUrl on DM counterpart.
    expect(() =>
      assertDmConversationSummary(RESPONSE, {
        ...dmConv,
        dm: { counterpart: { ...validMember(), email: "bob@example.test" } },
      }),
    ).toThrow();
    for (const badAvatar of BAD_AVATARS) {
      expect(() =>
        assertDmConversationSummary(RESPONSE, {
          ...dmConv,
          dm: { counterpart: { ...validMember(), avatar: badAvatar } },
        }),
      ).toThrow();
    }
  });

  it("validates Message, ThreadSummary, ReactionSummaryList, Mention, and Attachment contracts", () => {
    const root = validMessage();
    expect(assertMessageSummary(RESPONSE, root)).toEqual(root);

    const reply = validMessage({
      id: "msg_02",
      sequence: 2,
      rootMessageId: "msg_01",
      thread: null,
      threadParticipant: false,
      unreadReplyCount: 0,
    });
    expect(assertMessageSummary(RESPONSE, reply)).toEqual(reply);

    const tombstone = validMessage({
      body: "",
      attachments: [],
      mentions: [],
      channelMention: null,
      reactions: [],
      deletedAt: "2026-12-17T10:05:00.000Z",
    });
    expect(assertMessageSummary(RESPONSE, tombstone)).toEqual(tombstone);

    expect(assertThreadSummary(RESPONSE, validThreadSummary())).toEqual(validThreadSummary());
    expect(assertReactionSummaryList(RESPONSE, [validReaction()])).toEqual([validReaction()]);
    expect(assertAttachmentSummary(RESPONSE, validAttachment())).toEqual(validAttachment());
    expect(assertMentionSummary(RESPONSE, validMember())).toEqual(validMember());

    // Rejects leaked email on author, mention, lastReplyAuthor, and reaction reactor.
    expect(() =>
      assertMessageSummary(RESPONSE, {
        ...root,
        author: { ...root.author, email: "ada@example.test" },
      }),
    ).toThrow();
    expect(() =>
      assertMessageSummary(RESPONSE, {
        ...root,
        mentions: [{ ...validMember({ handle: "bob" }), email: "bob@example.test" }],
      }),
    ).toThrow();
    expect(() =>
      assertMessageSummary(RESPONSE, {
        ...root,
        thread: {
          ...validThreadSummary(),
          lastReplyAuthor: { ...validMember({ handle: "bob" }), email: "bob@example.test" },
        },
      }),
    ).toThrow();
    expect(() =>
      assertMessageSummary(RESPONSE, {
        ...root,
        reactions: [
          validReaction({
            reactors: [{ ...validMember(), email: "ada@example.test" } as MemberDirectoryEntry],
          }),
        ],
      }),
    ).toThrow();

    // Rejects drifted/malformed Avatar imageUrl on author, mention, lastReplyAuthor, and reactor.
    for (const badAvatar of BAD_AVATARS) {
      expect(() =>
        assertMessageSummary(RESPONSE, {
          ...root,
          author: { ...root.author, avatar: badAvatar },
        }),
      ).toThrow();
      expect(() =>
        assertMessageSummary(RESPONSE, {
          ...root,
          mentions: [{ ...validMember({ handle: "bob" }), avatar: badAvatar }],
        }),
      ).toThrow();
      expect(() =>
        assertThreadSummary(RESPONSE, {
          ...validThreadSummary(),
          lastReplyAuthor: { ...validMember({ handle: "bob" }), avatar: badAvatar },
        }),
      ).toThrow();
      expect(() =>
        assertReactionSummaryList(RESPONSE, [
          {
            ...validReaction(),
            reactors: [{ ...validMember(), avatar: badAvatar }],
          },
        ]),
      ).toThrow();
    }

    // Rejects reserved mention handles and extra keys.
    expect(() =>
      assertMentionSummary(RESPONSE, validMember({ handle: "channel" })),
    ).toThrow();
    expect(() => assertMessageSummary(RESPONSE, { ...root, unexpected: true })).toThrow();
    expect(() => assertAttachmentSummary(RESPONSE, { ...validAttachment(), objectKey: "k" })).toThrow();

    // Rejects root/reply thread and tombstone invariant violations.
    expect(() => assertMessageSummary(RESPONSE, { ...root, thread: null })).toThrow();
    expect(() =>
      assertMessageSummary(RESPONSE, { ...reply, thread: validThreadSummary() }),
    ).toThrow();
    expect(() =>
      assertMessageSummary(RESPONSE, { ...tombstone, body: "still here" }),
    ).toThrow();
    expect(() =>
      assertMessageSummary(RESPONSE, { ...tombstone, attachments: [validAttachment()] }),
    ).toThrow();
    expect(() =>
      assertMessageSummary(RESPONSE, { ...tombstone, reactions: [validReaction()] }),
    ).toThrow();
    expect(() =>
      assertMessageSummary(RESPONSE, { ...tombstone, mentions: [validMember()] }),
    ).toThrow();
  });

  it("validates MentionItem across Channel and DM contexts and rejects leaked email or drifted Avatars", () => {
    const channelMention = validMentionItem();
    expect(assertMentionItem(RESPONSE, channelMention)).toEqual(channelMention);

    const dmReply = validMessage({
      id: "msg_dm_reply",
      conversationId: "dm_01",
      rootMessageId: "msg_dm_root",
      thread: null,
      threadParticipant: false,
      unreadReplyCount: 0,
    });
    const dmReplyMention = validMentionItem({
      messageId: dmReply.id,
      conversation: {
        id: "dm_01",
        kind: "dm",
        channel: null,
        dm: { counterpart: validMember({ id: "usr_bob", handle: "bob", displayName: "Bob" }) },
      },
      thread: {
        rootMessageId: "msg_dm_root",
        rootAuthor: validMember({ id: "usr_bob", handle: "bob", displayName: "Bob" }),
        rootExcerpt: "Root excerpt",
        rootDeleted: false,
      },
      message: dmReply,
    });
    expect(assertMentionItem(RESPONSE, dmReplyMention)).toEqual(dmReplyMention);

    // Rejects leaked email or bad Avatar on DM counterpart or Thread rootAuthor.
    expect(() =>
      assertMentionItem(RESPONSE, {
        ...dmReplyMention,
        conversation: {
          ...dmReplyMention.conversation,
          dm: { counterpart: { ...validMember(), email: "bob@example.test" } },
        },
      }),
    ).toThrow();
    expect(() =>
      assertMentionItem(RESPONSE, {
        ...dmReplyMention,
        thread: {
          ...dmReplyMention.thread!,
          rootAuthor: { ...validMember(), email: "bob@example.test" },
        },
      }),
    ).toThrow();
    expect(() =>
      assertMentionItem(RESPONSE, {
        ...dmReplyMention,
        thread: {
          ...dmReplyMention.thread!,
          rootAuthor: {
            ...validMember(),
            avatar: { initials: "BB", color: "#4f46e5", imageUrl: "https://evil.test/x.png" },
          },
        },
      }),
    ).toThrow();
  });

  it("validates ConversationReadState and ThreadReadState with exact keys", () => {
    const convState: ConversationReadState = {
      conversationId: "chn_general",
      readSequence: 2,
      readRevision: 0,
      markedUnread: false,
      latestSequence: 5,
      unreadCount: 3,
      unreadMentionCount: 1,
    };
    expect(assertConversationReadState(RESPONSE, convState)).toEqual(convState);
    expect(() =>
      assertConversationReadState(RESPONSE, { ...convState, readSequence: 6 }),
    ).toThrow();
    expect(() => assertConversationReadState(RESPONSE, { ...convState, extra: true })).toThrow();

    const nonParticipant: ThreadReadState = {
      conversationId: "chn_general",
      rootMessageId: "msg_01",
      participant: false,
      readSequence: null,
      readRevision: 0,
      markedUnread: false,
      latestSequence: 5,
      unreadReplyCount: 0,
      unreadMentionCount: 0,
    };
    expect(assertThreadReadState(RESPONSE, nonParticipant)).toEqual(nonParticipant);
    expect(() =>
      assertThreadReadState(RESPONSE, { ...nonParticipant, unreadMentionCount: 1 }),
    ).toThrow();
    expect(() =>
      assertThreadReadState(RESPONSE, { ...nonParticipant, extra: true }),
    ).toThrow();
  });

  it("validates MemberSummary and AuthSessionResponse with strict Avatar guards", () => {
    expect(assertMemberSummary(RESPONSE, validMemberSummary())).toEqual(validMemberSummary());
    expect(() =>
      assertMemberSummary(RESPONSE, {
        ...validMemberSummary(),
        avatar: { initials: "AL", color: "#4f46e5", imageUrl: "https://evil.test/a.png" },
      }),
    ).toThrow();

    expect(assertAuthSessionResponse(RESPONSE, validAuthSession())).toEqual(validAuthSession());
    expect(() =>
      assertAuthSessionResponse(RESPONSE, {
        ...validAuthSession(),
        user: {
          ...validAuthSession().user,
          avatar: { initials: "AL", color: "#4f46e5", imageUrl: "/api/avatars/" },
        },
      }),
    ).toThrow();
  });
});
