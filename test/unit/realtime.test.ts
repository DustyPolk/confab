import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { SESSION_ROLL_INTERVAL_MS } from "../../src/worker/auth/session";
import { authenticateRealtimeUpgrade } from "../../src/worker/domain/auth";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

import type {
  ConversationReadState,
  ConversationSummary,
  Message,
  ReactionSummary,
  ThreadReadState,
  ThreadSummary,
} from "../../src/shared/api";
import {
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_JITTER_RATIO,
  RECONNECT_MAX_DELAY_MS,
  REALTIME_CLOSE_CODES,
  REALTIME_CLOSE_REASONS,
  REALTIME_PATH,
  buildConversationReadStateUpdatedEvent,
  buildConversationRemovedEvent,
  buildConversationUpdatedEvent,
  buildMessageCreatedEvent,
  buildMessageDeletedEvent,
  buildMessageUpdatedEvent,
  buildChannelMembersUpdatedEvent,
  buildAdminResetUpdatedEvent,
  buildTwoFactorUpdatedEvent,
  buildLaterUpdatedEvent,
  buildFavoriteUpdatedEvent,
  buildNotificationPreferenceUpdatedEvent,
  buildPresenceSnapshotEvent,
  buildPresenceUpdatedEvent,
  buildMessageRefreshedEvent,
  buildRealtimeUrl,
  buildReadStateUpdatedEvent,
  buildSessionRevokedEvent,
  buildThreadReadStateUpdatedEvent,
  buildUserUpdatedEvent,
  computeReconnectDelay,
  isWebSocketUpgradeRequest,
  parseRealtimeEvent,
  parseRealtimeEventJson,
} from "../../src/shared/realtime";

const EMPTY_THREAD: ThreadSummary = {
  replyCount: 0,
  lastReplyAt: null,
  lastReplyAuthor: null,
  version: 0,
};

function sampleMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_abc",
    conversationId: "cnv_room",
    sequence: 4,
    author: {
      id: "usr_ada",
      handle: "ada",
      displayName: "Ada Lovelace",
      avatar: { initials: "AL", color: "#0369a1", imageUrl: null },
    },
    body: "Hello world",
    attachments: [],
    mentions: [],
    channelMention: null,
    clientMessageId: "client-key-1",
    rootMessageId: null,
    thread: EMPTY_THREAD,
    reactions: [],
    reactionsVersion: 0,
    linkPreview: null,
    linkPreviewVersion: 0,
    threadParticipant: true,
    unreadReplyCount: 0,
    createdAt: "2026-12-16T12:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

const REPLY_AUTHOR = {
  id: "usr_bob",
  handle: "bob",
  displayName: "Bob Reply",
  avatar: { initials: "BR", color: "#0f766e", imageUrl: null },
};

function sampleReply(overrides: Partial<Message> = {}): Message {
  return sampleMessage({
    id: "msg_reply",
    rootMessageId: "msg_root",
    thread: null,
    sequence: 5,
    threadParticipant: false,
    unreadReplyCount: 0,
    ...overrides,
  });
}

function sampleRootThread(): ThreadSummary {
  return {
    replyCount: 1,
    lastReplyAt: "2026-12-16T12:00:05.000Z",
    lastReplyAuthor: REPLY_AUTHOR,
    version: 1,
  };
}

function tombstoneMessage(overrides: Partial<Message> = {}): Message {
  return sampleMessage({
    body: "",
    deletedAt: "2026-12-16T12:05:00.000Z",
    thread: { ...EMPTY_THREAD, version: 0 },
    ...overrides,
  });
}

function tombstoneReply(overrides: Partial<Message> = {}): Message {
  return sampleReply({
    body: "",
    deletedAt: "2026-12-16T12:05:05.000Z",
    ...overrides,
  });
}

const REACTOR_ADA = {
  id: "usr_ada",
  handle: "ada",
  displayName: "Ada Lovelace",
  avatar: { initials: "AL", color: "#0369a1", imageUrl: null },
};

const REACTOR_BOB = {
  id: "usr_bob",
  handle: "bob",
  displayName: "Bob Reply",
  avatar: { initials: "BR", color: "#0f766e", imageUrl: null },
};

function sampleReaction(overrides: Partial<ReactionSummary> = {}): ReactionSummary {
  return {
    emoji: "😀",
    count: 1,
    reactors: [REACTOR_ADA],
    reactedByMe: true,
    ...overrides,
  };
}

function reactedMessage(overrides: Partial<Message> = {}): Message {
  return sampleMessage({
    reactions: [sampleReaction()],
    reactionsVersion: 1,
    linkPreview: null,
    linkPreviewVersion: 0,
    ...overrides,
  });
}

function sampleDmSummary(): ConversationSummary {
  return {
    id: "cnv_dm",
    kind: "dm",
    channel: null,
    dm: {
      counterpart: {
        id: "usr_bob",
        handle: "bob",
        displayName: "Bob",
        avatar: { initials: "BO", color: "#0369a1", imageUrl: null },
      },
    },
    lastActivityAt: "2026-12-16T12:00:00.000Z",
    unreadCount: 0,
    unreadMentionCount: 0,
    unreadThreadReplyCount: 0,
    unreadThreads: [],
    notificationPreference: "all",
    favoritedAt: null,
  };
}

function sampleChannelSummary(): ConversationSummary {
  return {
    id: "cnv_chan",
    kind: "channel",
    channel: {
      id: "cnv_chan",
      slug: "general",
      visibility: "public",
      isGeneral: true,
      joined: true,
      topic: null,
      archivedAt: null,
      previousSlugs: [],
    },
    dm: null,
    lastActivityAt: null,
    unreadCount: 0,
    unreadMentionCount: 0,
    unreadThreadReplyCount: 0,
    unreadThreads: [],
    notificationPreference: "mentions",
    favoritedAt: null,
  };
}

describe("realtime event builders", () => {
  it("builds message.created with the canonical Message and top-level routing fields", () => {
    const message = sampleMessage();
    expect(buildMessageCreatedEvent(message)).toEqual({
      type: "message.created",
      payload: {
        conversationId: "cnv_room",
        sequence: 4,
        clientMessageId: "client-key-1",
        rootMessageId: null,
        message,
        rootThread: null,
      },
    });
  });

  it("builds a Reply message.created with the root's updated Thread metadata", () => {
    const reply = sampleReply();
    const rootThread = sampleRootThread();
    expect(buildMessageCreatedEvent(reply, rootThread)).toEqual({
      type: "message.created",
      payload: {
        conversationId: "cnv_room",
        sequence: 5,
        clientMessageId: "client-key-1",
        rootMessageId: "msg_root",
        message: reply,
        rootThread,
      },
    });
  });

  it("builds message.updated for an edited root and an edited Reply with current Thread metadata", () => {
    const editedRoot = sampleMessage({
      body: "Hello edited world",
      editedAt: "2026-12-16T12:03:00.000Z",
    });
    expect(buildMessageUpdatedEvent(editedRoot)).toEqual({
      type: "message.updated",
      payload: {
        conversationId: "cnv_room",
        sequence: 4,
        rootMessageId: null,
        message: editedRoot,
        rootThread: null,
      },
    });

    const editedReply = sampleReply({
      body: "Reply edited",
      editedAt: "2026-12-16T12:03:05.000Z",
    });
    const rootThread = sampleRootThread();
    expect(buildMessageUpdatedEvent(editedReply, rootThread)).toEqual({
      type: "message.updated",
      payload: {
        conversationId: "cnv_room",
        sequence: 5,
        rootMessageId: "msg_root",
        message: editedReply,
        rootThread,
      },
    });
  });

  it("builds message.deleted for a Tombstoned root and a Tombstoned Reply with updated Thread metadata", () => {
    const rootTombstone = tombstoneMessage();
    expect(buildMessageDeletedEvent(rootTombstone)).toEqual({
      type: "message.deleted",
      payload: {
        conversationId: "cnv_room",
        sequence: 4,
        rootMessageId: null,
        message: rootTombstone,
        rootThread: null,
      },
    });

    const replyTombstone = tombstoneReply();
    const rootThread: ThreadSummary = {
      replyCount: 0,
      lastReplyAt: null,
      lastReplyAuthor: null,
      version: 2,
    };
    expect(buildMessageDeletedEvent(replyTombstone, rootThread)).toEqual({
      type: "message.deleted",
      payload: {
        conversationId: "cnv_room",
        sequence: 5,
        rootMessageId: "msg_root",
        message: replyTombstone,
        rootThread,
      },
    });
  });

  it("builds conversation.updated for a per-User summary and for removal", () => {
    const dm = sampleDmSummary();
    expect(buildConversationUpdatedEvent(dm)).toEqual({
      type: "conversation.updated",
      payload: { conversationId: "cnv_dm", conversation: dm, removed: false },
    });
    expect(buildConversationRemovedEvent("cnv_chan")).toEqual({
      type: "conversation.updated",
      payload: { conversationId: "cnv_chan", conversation: null, removed: true },
    });
  });

  it("builds a pre-close session.revoked notice for each revocation reason", () => {
    expect(buildSessionRevokedEvent(REALTIME_CLOSE_REASONS.sessionRevoked)).toEqual({
      type: "session.revoked",
      payload: { reason: "session_revoked" },
    });
    expect(buildSessionRevokedEvent(REALTIME_CLOSE_REASONS.membershipDeactivated)).toEqual({
      type: "session.revoked",
      payload: { reason: "membership_deactivated" },
    });
  });

  it("builds reaction.updated with mirrored routing fields and the viewer-specific Message", () => {
    const message = reactedMessage();
    expect(buildMessageRefreshedEvent("reaction.updated", message)).toEqual({
      type: "reaction.updated",
      payload: {
        conversationId: "cnv_room",
        messageId: "msg_abc",
        sequence: 4,
        rootMessageId: null,
        message,
      },
    });

    const reply = reactedMessage({
      id: "msg_reply",
      rootMessageId: "msg_root",
      thread: null,
      sequence: 5,
      threadParticipant: false,
      unreadReplyCount: 0,
      reactions: [
        sampleReaction({
          emoji: "🔥",
          count: 2,
          reactors: [REACTOR_ADA, REACTOR_BOB],
          reactedByMe: false,
        }),
      ],
      reactionsVersion: 3,
    });
    expect(buildMessageRefreshedEvent("reaction.updated", reply)).toEqual({
      type: "reaction.updated",
      payload: {
        conversationId: "cnv_room",
        messageId: "msg_reply",
        sequence: 5,
        rootMessageId: "msg_root",
        message: reply,
      },
    });
  });

  it("builds user.updated with only email-free public directory fields", () => {
    const publicUserWithExtras = {
      id: "usr_ada",
      email: "ada@example.test",
      handle: "ada",
      displayName: "Ada Byron",
      avatar: { initials: "AB", color: "#0369a1", imageUrl: "/api/avatars/avt_123" },
      createdAt: "2026-12-16T12:00:00.000Z",
      role: "admin",
      status: "active",
    };
    const event = buildUserUpdatedEvent(publicUserWithExtras, null);
    expect(event).toEqual({
      type: "user.updated",
      payload: {
        user: {
          id: "usr_ada",
          handle: "ada",
          displayName: "Ada Byron",
          avatar: { initials: "AB", color: "#0369a1", imageUrl: "/api/avatars/avt_123" },
        },
      },
    });
    expect(Object.keys(event.payload).sort()).toEqual(["user"]);
    expect(Object.keys(event.payload.user).sort()).toEqual([
      "avatar",
      "displayName",
      "handle",
      "id",
    ]);
  });

  it("builds presence.snapshot with deduplicated sorted User IDs and presence.updated for online/offline", () => {
    const snapshot = buildPresenceSnapshotEvent(["usr_bob", "usr_ada", "usr_bob"]);
    expect(snapshot).toEqual({
      type: "presence.snapshot",
      payload: {
        onlineUserIds: ["usr_ada", "usr_bob"],
      },
    });
    expect(Object.keys(snapshot.payload).sort()).toEqual(["onlineUserIds"]);

    expect(buildPresenceSnapshotEvent([])).toEqual({
      type: "presence.snapshot",
      payload: { onlineUserIds: [] },
    });

    expect(buildPresenceUpdatedEvent("usr_ada", "online")).toEqual({
      type: "presence.updated",
      payload: { userId: "usr_ada", status: "online" },
    });
    expect(buildPresenceUpdatedEvent("usr_ada", "offline")).toEqual({
      type: "presence.updated",
      payload: { userId: "usr_ada", status: "offline" },
    });
  });
});

describe("parseRealtimeEvent", () => {
  it("round-trips every known event through JSON", () => {
    const messageEvent = buildMessageCreatedEvent(sampleMessage());
    const replyEvent = buildMessageCreatedEvent(sampleReply(), sampleRootThread());
    const updatedEvent = buildMessageUpdatedEvent(
      sampleMessage({ body: "Edited", editedAt: "2026-12-16T12:03:00.000Z" }),
    );
    const deletedEvent = buildMessageDeletedEvent(tombstoneMessage());
    const deletedReplyEvent = buildMessageDeletedEvent(tombstoneReply(), sampleRootThread());
    const summaryEvent = buildConversationUpdatedEvent(sampleChannelSummary());
    const removedEvent = buildConversationRemovedEvent("cnv_chan");
    const revokedEvent = buildSessionRevokedEvent("session_revoked");
    const userUpdatedEvent = buildUserUpdatedEvent(REACTOR_ADA, null);
    const presenceSnapshotEvent = buildPresenceSnapshotEvent(["usr_ada", "usr_bob"]);
    const presenceOnlineEvent = buildPresenceUpdatedEvent("usr_ada", "online");
    const presenceOfflineEvent = buildPresenceUpdatedEvent("usr_bob", "offline");
    const reactionEvent = buildMessageRefreshedEvent("reaction.updated", reactedMessage());
    const reactionReplyEvent = buildMessageRefreshedEvent("reaction.updated",
      reactedMessage({
        id: "msg_reply",
        rootMessageId: "msg_root",
        thread: null,
        sequence: 5,
        threadParticipant: false,
        unreadReplyCount: 0,
        reactionsVersion: 2,
      }),
    );

    for (const event of [
      messageEvent,
      replyEvent,
      updatedEvent,
      deletedEvent,
      deletedReplyEvent,
      reactionEvent,
      reactionReplyEvent,
      summaryEvent,
      removedEvent,
      revokedEvent,
      userUpdatedEvent,
      presenceSnapshotEvent,
      presenceOnlineEvent,
      presenceOfflineEvent,
    ]) {
      expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
      expect(parseRealtimeEventJson(JSON.stringify(event))).toEqual(event);
    }
    expect(parseRealtimeEventJson(JSON.stringify(messageEvent))).toEqual(messageEvent);
  });

  it("accepts a Reply message.created payload carrying its root id and updated Thread metadata", () => {
    const reply = sampleReply();
    const event = buildMessageCreatedEvent(reply, sampleRootThread());
    expect(parseRealtimeEvent(event)).toEqual(event);
  });

  it("accepts edited and Tombstoned Message events for roots and Replies", () => {
    const editedRoot = sampleMessage({
      body: "Edited root",
      editedAt: "2026-12-16T12:03:00.000Z",
    });
    const updatedRootEvent = buildMessageUpdatedEvent(editedRoot);
    expect(parseRealtimeEvent(updatedRootEvent)).toEqual(updatedRootEvent);

    const editedReply = sampleReply({
      body: "Edited reply",
      editedAt: "2026-12-16T12:03:05.000Z",
    });
    const updatedReplyEvent = buildMessageUpdatedEvent(editedReply, sampleRootThread());
    expect(parseRealtimeEvent(updatedReplyEvent)).toEqual(updatedReplyEvent);

    const rootTombstone = tombstoneMessage();
    const deletedRootEvent = buildMessageDeletedEvent(rootTombstone);
    expect(parseRealtimeEvent(deletedRootEvent)).toEqual(deletedRootEvent);

    const replyTombstone = tombstoneReply();
    const deletedReplyEvent = buildMessageDeletedEvent(replyTombstone, sampleRootThread());
    expect(parseRealtimeEvent(deletedReplyEvent)).toEqual(deletedReplyEvent);
  });

  it("carries Attachment metadata on Message events and rejects malformed or Tombstone attachment lists", () => {
    const attachment = {
      id: "att_photo",
      filename: "photo.png",
      contentType: "image/png",
      byteSize: 68,
    };
    const attachmentOnlyRoot = sampleMessage({ body: "", attachments: [attachment] });
    const created = buildMessageCreatedEvent(attachmentOnlyRoot);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(created)))).toEqual(created);

    const edited = sampleMessage({
      body: "Caption",
      attachments: [attachment],
      editedAt: "2026-12-16T12:03:00.000Z",
    });
    const updated = buildMessageUpdatedEvent(edited);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(updated)))).toEqual(updated);

    const attachmentReply = sampleReply({ body: "", attachments: [attachment] });
    const replyEvent = buildMessageCreatedEvent(attachmentReply, sampleRootThread());
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(replyEvent)))).toEqual(replyEvent);

    // Malformed or missing Attachment lists fail the Message guard.
    for (const badAttachments of [
      undefined,
      null,
      "list",
      [{}],
      [{ ...attachment, id: "" }],
      [{ ...attachment, filename: 42 }],
      [{ ...attachment, contentType: "" }],
      [{ ...attachment, byteSize: 0 }],
      [{ ...attachment, byteSize: "68" }],
    ] as unknown[]) {
      expect(
        parseRealtimeEvent({
          ...created,
          payload: {
            ...created.payload,
            message: { ...attachmentOnlyRoot, attachments: badAttachments },
          },
        }),
        JSON.stringify(badAttachments),
      ).toBeNull();
    }

    // A Tombstone must never expose Attachments.
    const tombstoneWithAttachments = tombstoneMessage({ attachments: [attachment] });
    expect(parseRealtimeEvent(buildMessageDeletedEvent(tombstoneWithAttachments))).toBeNull();
  });

  it("carries structured Mentions on Message events and rejects malformed, email-bearing, reserved, or Tombstone mention lists", () => {
    const mentionedRoot = sampleMessage({ body: "Hi @ada", mentions: [REACTOR_ADA] });
    const created = buildMessageCreatedEvent(mentionedRoot);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(created)))).toEqual(created);

    const edited = sampleMessage({
      body: "Hi @bob and @ada",
      mentions: [REACTOR_ADA, REACTOR_BOB],
      editedAt: "2026-12-16T12:03:00.000Z",
    });
    const updated = buildMessageUpdatedEvent(edited);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(updated)))).toEqual(updated);

    const reply = sampleReply({ body: "Ping @ada", mentions: [REACTOR_ADA] });
    const replyEvent = buildMessageCreatedEvent(reply, sampleRootThread());
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(replyEvent)))).toEqual(replyEvent);

    const reacted = reactedMessage({ mentions: [REACTOR_ADA] });
    const reactionEvent = buildMessageRefreshedEvent("reaction.updated", reacted);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(reactionEvent)))).toEqual(reactionEvent);

    // An edit that clears every Mention is valid.
    const cleared = sampleMessage({
      body: "No mentions",
      mentions: [],
      channelMention: null,
      editedAt: "2026-12-16T12:04:00.000Z",
    });
    expect(parseRealtimeEvent(buildMessageUpdatedEvent(cleared))).toEqual(
      buildMessageUpdatedEvent(cleared),
    );

    // Malformed mention lists and unsafe references fail the Message guard.
    const invalidMentions: unknown[] = [
      undefined,
      null,
      "ada",
      [{}],
      [{ ...REACTOR_ADA, id: "" }],
      [{ ...REACTOR_ADA, handle: "" }],
      [{ ...REACTOR_ADA, handle: "Ada" }],
      [{ ...REACTOR_ADA, handle: "a" }],
      [{ ...REACTOR_ADA, handle: "channel" }],
      [{ ...REACTOR_ADA, handle: "here" }],
      [{ ...REACTOR_ADA, handle: "everyone" }],
      [{ ...REACTOR_ADA, displayName: "" }],
      [{ ...REACTOR_ADA, avatar: { initials: "AL" } }],
      [{ ...REACTOR_ADA, email: "ada@example.test" }],
      [{ ...REACTOR_ADA, extra: true }],
      [REACTOR_ADA, REACTOR_ADA],
      [REACTOR_ADA, { ...REACTOR_ADA, id: "usr_other" }],
    ];
    for (const mentions of invalidMentions) {
      expect(
        parseRealtimeEvent({
          ...created,
          payload: {
            ...created.payload,
            message: { ...mentionedRoot, mentions },
          },
        }),
        JSON.stringify(mentions),
      ).toBeNull();
    }

    // Tombstones never expose Mentions on any Message event.
    const tombstoneWithMentions = tombstoneMessage({ mentions: [REACTOR_ADA] });
    expect(parseRealtimeEvent(buildMessageDeletedEvent(tombstoneWithMentions))).toBeNull();
    expect(
      parseRealtimeEvent({
        ...buildMessageRefreshedEvent("reaction.updated", reacted),
        payload: {
          ...buildMessageRefreshedEvent("reaction.updated", reacted).payload,
          message: {
            ...reacted,
            deletedAt: "2026-12-16T12:05:00.000Z",
            mentions: [REACTOR_ADA],
          },
        },
      }),
    ).toBeNull();
  });

  it("carries a Channel-wide Mention only on a live root Message", () => {
    const root = sampleMessage({ body: "@here lunch", channelMention: "here" });
    const created = buildMessageCreatedEvent(root);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(created)))).toEqual(created);
    for (const channelMention of [undefined, "everyone", true, ["here"]]) {
      expect(
        parseRealtimeEvent({ ...created, payload: { ...created.payload, message: { ...root, channelMention } } }),
      ).toBeNull();
    }
    expect(
      parseRealtimeEvent(
        buildMessageCreatedEvent(sampleReply({ channelMention: "channel" }), sampleRootThread()),
      ),
    ).toBeNull();
    expect(
      parseRealtimeEvent(buildMessageDeletedEvent(tombstoneMessage({ channelMention: "channel" }))),
    ).toBeNull();
  });

  it("ignores malformed frames, unknown event types, and future event types", () => {
    expect(parseRealtimeEvent(null)).toBeNull();
    expect(parseRealtimeEvent("text")).toBeNull();
    expect(parseRealtimeEvent({})).toBeNull();
    expect(parseRealtimeEvent({ type: "message.created" })).toBeNull();
    expect(parseRealtimeEvent({ type: "message.updated", payload: { messageId: "msg_1" } })).toBeNull();
    expect(parseRealtimeEvent({ type: "reaction.updated", payload: { messageId: "msg_1" } })).toBeNull();
    expect(parseRealtimeEventJson("not-json")).toBeNull();
    expect(parseRealtimeEventJson("[]")).toBeNull();
  });

  it("rejects message.created payloads whose routing fields contradict the Message", () => {
    const message = sampleMessage();
    const base = buildMessageCreatedEvent(message);
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, conversationId: "cnv_other" } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, sequence: 99 } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, clientMessageId: "other-key" } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, rootMessageId: "msg_root" } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, message: { ...message, body: 42 } } })).toBeNull();
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, message: { ...message, author: { ...message.author, avatar: null } } },
      }),
    ).toBeNull();

    // Root Messages require Thread metadata and a null rootThread.
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, message: { ...message, thread: null } },
      }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, rootThread: sampleRootThread() },
      }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...base,
        payload: {
          ...base.payload,
          message: {
            ...message,
            thread: { replyCount: 1, lastReplyAt: null, lastReplyAuthor: null },
          },
        },
      }),
    ).toBeNull();

    // Replies require thread: null and a well-formed rootThread summary.
    const reply = sampleReply();
    const replyBase = buildMessageCreatedEvent(reply, sampleRootThread());
    expect(
      parseRealtimeEvent({
        ...replyBase,
        payload: { ...replyBase.payload, rootThread: null },
      }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...replyBase,
        payload: { ...replyBase.payload, message: { ...reply, thread: EMPTY_THREAD } },
      }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...replyBase,
        payload: {
          ...replyBase.payload,
          rootThread: { replyCount: 1, lastReplyAt: null, lastReplyAuthor: null },
        },
      }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...replyBase,
        payload: {
          ...replyBase.payload,
          message: { ...reply, sequence: 99 },
        },
      }),
    ).toBeNull();
  });

  it("rejects message.updated payloads that are malformed or carry a Tombstone or inconsistent routing", () => {
    const edited = sampleMessage({
      body: "Edited",
      editedAt: "2026-12-16T12:03:00.000Z",
    });
    const base = buildMessageUpdatedEvent(edited);
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, conversationId: "cnv_other" } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, sequence: 99 } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, rootMessageId: "msg_root" } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, rootThread: sampleRootThread() } })).toBeNull();
    // A message.updated event must carry an edited, non-Tombstone Message.
    expect(
      parseRealtimeEvent({ ...base, payload: { ...base.payload, message: sampleMessage() } }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, message: { ...edited, deletedAt: "2026-12-16T12:05:00.000Z" } },
      }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, message: { ...edited, editedAt: null } },
      }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, message: { ...edited, body: 42 } },
      }),
    ).toBeNull();
    // A Reply edit requires a root id and a Thread summary, matching message.created.
    const editedReply = sampleReply({
      body: "Edited reply",
      editedAt: "2026-12-16T12:03:05.000Z",
    });
    const replyBase = buildMessageUpdatedEvent(editedReply, sampleRootThread());
    expect(parseRealtimeEvent({ ...replyBase, payload: { ...replyBase.payload, rootThread: null } })).toBeNull();
    expect(parseRealtimeEvent({ ...replyBase, payload: { ...replyBase.payload, rootMessageId: null } })).toBeNull();
    expect(
      parseRealtimeEvent({
        ...replyBase,
        payload: { ...replyBase.payload, message: { ...editedReply, thread: EMPTY_THREAD } },
      }),
    ).toBeNull();
    expect(parseRealtimeEvent({ type: "message.updated", payload: { messageId: "msg_1" } })).toBeNull();
  });

  it("rejects message.deleted payloads that are malformed, leak a body, or contradict routing", () => {
    const tombstone = tombstoneMessage();
    const base = buildMessageDeletedEvent(tombstone);
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, conversationId: "cnv_other" } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, sequence: 99 } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, rootMessageId: "msg_root" } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, rootThread: sampleRootThread() } })).toBeNull();
    // A message.deleted event must carry a content-free Tombstone.
    expect(
      parseRealtimeEvent({ ...base, payload: { ...base.payload, message: sampleMessage() } }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, message: { ...tombstone, body: "SECRET_OLD_BODY" } },
      }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, message: { ...tombstone, deletedAt: null } },
      }),
    ).toBeNull();
    // A Reply deletion requires the root id and the root's updated Thread summary.
    const replyTombstone = tombstoneReply();
    const replyBase = buildMessageDeletedEvent(replyTombstone, sampleRootThread());
    expect(parseRealtimeEvent({ ...replyBase, payload: { ...replyBase.payload, rootThread: null } })).toBeNull();
    expect(parseRealtimeEvent({ ...replyBase, payload: { ...replyBase.payload, rootMessageId: null } })).toBeNull();
    expect(
      parseRealtimeEvent({
        ...replyBase,
        payload: {
          ...replyBase.payload,
          rootThread: { replyCount: 1, lastReplyAt: null, lastReplyAuthor: null, version: 0 },
        },
      }),
    ).toBeNull();
    expect(parseRealtimeEvent({ type: "message.deleted", payload: { messageId: "msg_1" } })).toBeNull();
  });

  it("rejects conversation.updated payloads that are inconsistent or malformed", () => {
    const summary = sampleDmSummary();
    const updated = buildConversationUpdatedEvent(summary);
    const removed = buildConversationRemovedEvent("cnv_dm");
    expect(parseRealtimeEvent({ ...updated, payload: { ...updated.payload, removed: true } })).toBeNull();
    expect(parseRealtimeEvent({ ...removed, payload: { ...removed.payload, removed: false } })).toBeNull();
    expect(parseRealtimeEvent({ ...updated, payload: { ...updated.payload, conversationId: "cnv_other" } })).toBeNull();
    expect(
      parseRealtimeEvent({ ...updated, payload: { ...updated.payload, conversation: { ...summary, dm: null } } }),
    ).toBeNull();
    expect(
      parseRealtimeEvent({
        ...updated,
        payload: { ...updated.payload, conversation: { ...summary, unreadCount: "0" } },
      }),
    ).toBeNull();
    expect(parseRealtimeEvent({ ...updated, payload: { conversationId: "cnv_dm" } })).toBeNull();
  });

  it("rejects session.revoked with an unknown reason", () => {
    expect(parseRealtimeEvent({ type: "session.revoked", payload: { reason: "expired" } })).toBeNull();
    expect(parseRealtimeEvent({ type: "session.revoked", payload: {} })).toBeNull();
  });

  it("accepts reaction.updated for roots and Replies with viewer-specific Reaction summaries", () => {
    const root = reactedMessage({
      reactions: [
        sampleReaction({ emoji: "❤️", count: 2, reactors: [REACTOR_ADA, REACTOR_BOB], reactedByMe: true }),
        sampleReaction({ emoji: "🔥", count: 1, reactors: [REACTOR_BOB], reactedByMe: false }),
      ],
      reactionsVersion: 4,
    });
    const rootEvent = buildMessageRefreshedEvent("reaction.updated", root);
    expect(parseRealtimeEvent(rootEvent)).toEqual(rootEvent);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(rootEvent)))).toEqual(rootEvent);

    const reply = reactedMessage({
      id: "msg_reply",
      rootMessageId: "msg_root",
      thread: null,
      sequence: 5,
      threadParticipant: false,
      unreadReplyCount: 0,
      reactionsVersion: 2,
    });
    const replyEvent = buildMessageRefreshedEvent("reaction.updated", reply);
    expect(parseRealtimeEvent(replyEvent)).toEqual(replyEvent);
  });

  it("rejects reaction.updated payloads that are malformed or contradict their Message", () => {
    const message = reactedMessage();
    const base = buildMessageRefreshedEvent("reaction.updated", message);
    expect(parseRealtimeEvent({ type: "reaction.updated", payload: {} })).toBeNull();
    expect(
      parseRealtimeEvent({ ...base, payload: { ...base.payload, conversationId: "cnv_other" } }),
    ).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, messageId: "msg_other" } })).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, sequence: 99 } })).toBeNull();
    expect(
      parseRealtimeEvent({ ...base, payload: { ...base.payload, rootMessageId: "msg_root" } }),
    ).toBeNull();
    expect(parseRealtimeEvent({ ...base, payload: { ...base.payload, message: null } })).toBeNull();
    // A reaction.updated event never carries a Tombstone or stale Reactions on one.
    expect(
      parseRealtimeEvent({
        ...base,
        payload: { ...base.payload, message: { ...message, deletedAt: "2026-12-16T12:05:00.000Z" } },
      }),
    ).toBeNull();
    // A live Message whose last Reaction was removed still parses with an empty summary.
    const emptied = { ...message, reactions: [], reactionsVersion: 2 };
    const emptiedEvent = { ...base, payload: { ...base.payload, message: emptied } };
    expect(parseRealtimeEvent(emptiedEvent)).toEqual(emptiedEvent);
  });

  it("rejects Messages whose Reaction summaries are malformed, viewer-unsafe, or attached to a Tombstone", () => {
    const message = reactedMessage();
    const base = buildMessageRefreshedEvent("reaction.updated", message);
    const invalidReactions: unknown[] = [
      null,
      "😀",
      [{ ...sampleReaction(), emoji: "not-an-emoji" }],
      [{ ...sampleReaction(), count: 2 }],
      [{ ...sampleReaction(), count: 0, reactors: [] }],
      [{ ...sampleReaction(), reactors: [{ ...REACTOR_ADA, email: "ada@example.test" }] }],
      [{ ...sampleReaction(), reactors: [REACTOR_ADA, REACTOR_ADA], count: 2 }],
      [{ ...sampleReaction(), reactedByMe: "yes" }],
      [{ emoji: "😀", count: 1, reactors: [REACTOR_ADA] }],
      [
        sampleReaction(),
        sampleReaction({ emoji: "😀", reactedByMe: false }),
      ],
    ];
    for (const reactions of invalidReactions) {
      expect(
        parseRealtimeEvent({
          ...base,
          payload: { ...base.payload, message: { ...message, reactions } },
        }),
        JSON.stringify(reactions),
      ).toBeNull();
    }
    for (const reactionsVersion of [-1, 1.5, "1", undefined]) {
      expect(
        parseRealtimeEvent({
          ...base,
          payload: { ...base.payload, message: { ...message, reactionsVersion } },
        }),
      ).toBeNull();
    }

    // message.updated carries viewer-specific Reactions and round-trips.
    const edited = reactedMessage({
      body: "Edited with reactions",
      editedAt: "2026-12-16T12:03:00.000Z",
    });
    const updated = buildMessageUpdatedEvent(edited);
    expect(parseRealtimeEvent(updated)).toEqual(updated);

    // The same Message is rejected as a Tombstone when it still carries Reactions.
    const deleted = buildMessageDeletedEvent(tombstoneMessage({ reactions: [sampleReaction()] }));
    expect(parseRealtimeEvent(deleted)).toBeNull();
    const cleanDeleted = buildMessageDeletedEvent(tombstoneMessage());
    expect(parseRealtimeEvent(cleanDeleted)).toEqual(cleanDeleted);
  });
});

describe("read-state.updated events", () => {
  const conversationReadState: ConversationReadState = {
    conversationId: "cnv_room",
    readSequence: 3,
    readRevision: 0,
    markedUnread: false,
    latestSequence: 5,
    unreadCount: 2,
    unreadMentionCount: 0,
  };

  const threadReadState: ThreadReadState = {
    conversationId: "cnv_room",
    rootMessageId: "msg_root",
    participant: true,
    readSequence: 4,
    readRevision: 0,
    markedUnread: false,
    latestSequence: 6,
    unreadReplyCount: 2,
    unreadMentionCount: 0,
  };

  it("round-trips Conversation and Thread read states through the strict parser", () => {
    const conversationEvent = buildConversationReadStateUpdatedEvent(conversationReadState);
    expect(conversationEvent).toEqual({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_room",
        conversationReadState,
        threadReadState: null,
      },
    });
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(conversationEvent)))).toEqual(
      conversationEvent,
    );

    const threadEvent = buildThreadReadStateUpdatedEvent(threadReadState);
    expect(threadEvent).toEqual({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_room",
        conversationReadState: null,
        threadReadState,
      },
    });
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(threadEvent)))).toEqual(threadEvent);
  });

  it("accepts a non-participant Thread state with no read position or unread Replies", () => {
    const nonParticipant: ThreadReadState = {
      conversationId: "cnv_room",
      rootMessageId: "msg_root",
      participant: false,
      readSequence: null,
      readRevision: 0,
      markedUnread: false,
      latestSequence: 6,
      unreadReplyCount: 0,
      unreadMentionCount: 0,
    };
    const event = buildThreadReadStateUpdatedEvent(nonParticipant);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  it("accepts an event carrying both Conversation and Thread read state", () => {
    const event = {
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_room",
        conversationReadState,
        threadReadState,
      },
    };
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  it("builds combined Conversation and Thread read-state events and refuses mismatched Conversations", () => {
    expect(buildReadStateUpdatedEvent(null, null)).toBeNull();
    expect(buildReadStateUpdatedEvent(conversationReadState, null)).toEqual(
      buildConversationReadStateUpdatedEvent(conversationReadState),
    );
    expect(buildReadStateUpdatedEvent(null, threadReadState)).toEqual(
      buildThreadReadStateUpdatedEvent(threadReadState),
    );
    const combined = buildReadStateUpdatedEvent(conversationReadState, threadReadState);
    expect(combined).toEqual({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_room",
        conversationReadState,
        threadReadState,
      },
    });
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(combined)))).toEqual(combined);
    expect(() =>
      buildReadStateUpdatedEvent(conversationReadState, {
        ...threadReadState,
        conversationId: "cnv_other",
      }),
    ).toThrow(RangeError);
  });

  it("rejects malformed read-state.updated payloads", () => {
    const base = buildConversationReadStateUpdatedEvent(conversationReadState);
    const badPayloads: Array<Record<string, unknown>> = [
      { ...base.payload, conversationReadState: null, threadReadState: null },
      { ...base.payload, conversationId: "" },
      { ...base.payload, conversationId: 42 },
      {
        ...base.payload,
        conversationReadState: { ...conversationReadState, conversationId: "cnv_other" },
      },
      {
        ...base.payload,
        conversationReadState: { ...conversationReadState, readSequence: -1 },
      },
      {
        ...base.payload,
        conversationReadState: { ...conversationReadState, readSequence: 1.5 },
      },
      {
        ...base.payload,
        conversationReadState: { ...conversationReadState, readSequence: 6, latestSequence: 5 },
      },
      {
        ...base.payload,
        conversationReadState: { ...conversationReadState, unreadCount: -1 },
      },
      {
        ...base.payload,
        conversationReadState: { ...conversationReadState, unreadMentionCount: "0" },
      },
      {
        ...base.payload,
        conversationReadState: { ...conversationReadState, latestSequence: undefined },
      },
    ];
    for (const payload of badPayloads) {
      expect(parseRealtimeEvent({ type: "read-state.updated", payload }), JSON.stringify(payload)).toBeNull();
    }

    const threadBase = buildThreadReadStateUpdatedEvent(threadReadState);
    const badThreadPayloads: Array<Record<string, unknown>> = [
      { ...threadBase.payload, threadReadState: { ...threadReadState, participant: "yes" } },
      { ...threadBase.payload, threadReadState: { ...threadReadState, readSequence: null } },
      {
        ...threadBase.payload,
        threadReadState: { ...threadReadState, readSequence: 7, latestSequence: 6 },
      },
      {
        ...threadBase.payload,
        threadReadState: { ...threadReadState, unreadReplyCount: -1 },
      },
      {
        ...threadBase.payload,
        threadReadState: {
          ...threadReadState,
          participant: false,
          readSequence: 4,
          unreadReplyCount: 0,
        },
      },
      {
        ...threadBase.payload,
        threadReadState: {
          ...threadReadState,
          participant: false,
          readSequence: null,
          unreadReplyCount: 1,
        },
      },
      {
        ...threadBase.payload,
        threadReadState: { ...threadReadState, rootMessageId: "" },
      },
      {
        ...threadBase.payload,
        threadReadState: { ...threadReadState, conversationId: "cnv_other" },
      },
      {
        ...threadBase.payload,
        threadReadState: { ...threadReadState, unreadMentionCount: -2 },
      },
    ];
    for (const payload of badThreadPayloads) {
      expect(parseRealtimeEvent({ type: "read-state.updated", payload }), JSON.stringify(payload)).toBeNull();
    }
  });

  it("rejects Message payloads with malformed viewer-specific Thread fields", () => {
    const root = sampleMessage({ unreadReplyCount: 1 });
    const created = buildMessageCreatedEvent(root);
    const invalidRoots: unknown[] = [
      { ...created.payload.message, threadParticipant: "true" },
      { ...created.payload.message, unreadReplyCount: -1 },
      { ...created.payload.message, unreadReplyCount: "1" },
      { ...created.payload.message, unreadReplyCount: 1.5 },
      { ...created.payload.message, threadParticipant: false, unreadReplyCount: 1 },
      { ...created.payload.message, threadParticipant: undefined },
    ];
    for (const invalidRoot of invalidRoots) {
      expect(
        parseRealtimeEvent({
          ...created,
          payload: { ...created.payload, message: invalidRoot },
        }),
      ).toBeNull();
    }

    const reply = sampleReply();
    const replyCreated = buildMessageCreatedEvent(reply, sampleRootThread());
    for (const invalidReply of [
      { ...reply, threadParticipant: true },
      { ...reply, unreadReplyCount: 1 },
    ]) {
      expect(
        parseRealtimeEvent({
          ...replyCreated,
          payload: { ...replyCreated.payload, message: invalidReply },
        }),
      ).toBeNull();
    }
  });
});

describe("user.updated events", () => {
  it("accepts user.updated with initials or uploaded Avatar and rejects email, role, status, or malformed payloads", () => {
    const withImage = buildUserUpdatedEvent({
      ...REACTOR_ADA,
      displayName: "Ada Byron",
      avatar: { initials: "AB", color: "#0369a1", imageUrl: "/api/avatars/avt_123" },
    }, null);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(withImage)))).toEqual(withImage);

    const withInitials = buildUserUpdatedEvent(REACTOR_ADA, null);
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(withInitials)))).toEqual(withInitials);

    const invalidPayloads: unknown[] = [
      {},
      { user: null },
      { user: REACTOR_ADA, extra: true },
      { user: REACTOR_ADA, conversationId: "cnv_private" },
      { user: { ...REACTOR_ADA, email: "ada@example.test" } },
      { user: { ...REACTOR_ADA, role: "admin" } },
      { user: { ...REACTOR_ADA, status: "active" } },
      { user: { ...REACTOR_ADA, id: "" } },
      { user: { ...REACTOR_ADA, handle: "" } },
      { user: { ...REACTOR_ADA, handle: "Ada" } },
      { user: { ...REACTOR_ADA, handle: "a" } },
      { user: { ...REACTOR_ADA, displayName: "" } },
      { user: { ...REACTOR_ADA, displayName: "   " } },
      { user: { ...REACTOR_ADA, avatar: { initials: "AL", color: "#0369a1" } } },
      {
        user: {
          ...REACTOR_ADA,
          avatar: { initials: "AL", color: "#0369a1", imageUrl: "https://evil.example/a.png" },
        },
      },
      {
        user: {
          ...REACTOR_ADA,
          avatar: { initials: "AL", color: "#0369a1", imageUrl: "/api/avatars/" },
        },
      },
      {
        user: {
          ...REACTOR_ADA,
          avatar: { initials: "AL", color: "#0369a1", imageUrl: null, extra: 1 },
        },
      },
    ];
    for (const payload of invalidPayloads) {
      expect(
        parseRealtimeEvent({ type: "user.updated", payload }),
        JSON.stringify(payload),
      ).toBeNull();
    }
  });

  it("accepts valid presence.snapshot and presence.updated events and rejects malformed or extra-key payloads", () => {
    expect(
      parseRealtimeEvent({
        type: "presence.snapshot",
        payload: { onlineUserIds: [] },
      }),
    ).toEqual({
      type: "presence.snapshot",
      payload: { onlineUserIds: [] },
    });
    expect(
      parseRealtimeEvent({
        type: "presence.snapshot",
        payload: { onlineUserIds: ["usr_ada", "usr_bob"] },
      }),
    ).toEqual({
      type: "presence.snapshot",
      payload: { onlineUserIds: ["usr_ada", "usr_bob"] },
    });
    expect(
      parseRealtimeEvent({
        type: "presence.updated",
        payload: { userId: "usr_ada", status: "online" },
      }),
    ).toEqual({
      type: "presence.updated",
      payload: { userId: "usr_ada", status: "online" },
    });
    expect(
      parseRealtimeEvent({
        type: "presence.updated",
        payload: { userId: "usr_ada", status: "offline" },
      }),
    ).toEqual({
      type: "presence.updated",
      payload: { userId: "usr_ada", status: "offline" },
    });

    const invalidSnapshotPayloads: unknown[] = [
      {},
      { onlineUserIds: null },
      { onlineUserIds: "usr_ada" },
      { onlineUserIds: [""] },
      { onlineUserIds: [123] },
      { onlineUserIds: ["usr_ada", "usr_ada"] },
      { onlineUserIds: ["usr_ada"], extra: true },
    ];
    for (const payload of invalidSnapshotPayloads) {
      expect(
        parseRealtimeEvent({ type: "presence.snapshot", payload }),
        JSON.stringify(payload),
      ).toBeNull();
    }

    const invalidUpdatedPayloads: unknown[] = [
      {},
      { userId: "usr_ada" },
      { status: "online" },
      { userId: "", status: "online" },
      { userId: 42, status: "online" },
      { userId: "usr_ada", status: "away" },
      { userId: "usr_ada", status: "idle" },
      { userId: "usr_ada", status: true },
      { userId: "usr_ada", status: "online", extra: true },
    ];
    for (const payload of invalidUpdatedPayloads) {
      expect(
        parseRealtimeEvent({ type: "presence.updated", payload }),
        JSON.stringify(payload),
      ).toBeNull();
    }
  });

  it("builds and parses channel-members.updated events and rejects malformed payloads", () => {
    const event = buildChannelMembersUpdatedEvent("cnv_room");
    expect(event).toEqual({
      type: "channel-members.updated",
      payload: { conversationId: "cnv_room" },
    });
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
    for (const payload of [
      {},
      { conversationId: "" },
      { conversationId: 1 },
      { conversationId: "cnv_room", userId: "usr_ada" },
    ]) {
      expect(
        parseRealtimeEvent({ type: "channel-members.updated", payload }),
        JSON.stringify(payload),
      ).toBeNull();
    }
  });

  it("parses two-factor.updated events, which say nothing more", () => {
    const event = buildTwoFactorUpdatedEvent();
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual({
      type: "two-factor.updated",
      payload: {},
    });
    expect(parseRealtimeEvent({ type: "two-factor.updated", payload: { on: true } })).toBeNull();
  });

  it("builds and parses admin-reset.updated events and rejects malformed payloads", () => {
    const reset = {
      id: "pwr_1",
      createdBy: { id: "usr_1", handle: "ada", displayName: "Ada" },
      createdAt: "2026-12-22T10:00:00.000Z",
      expiresAt: "2026-12-29T10:00:00.000Z",
    };
    for (const value of [reset, null]) {
      const event = buildAdminResetUpdatedEvent(value);
      expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual({
        type: "admin-reset.updated",
        payload: { reset: value },
      });
    }
    for (const payload of [
      {},
      { reset: "pwr_1" },
      { reset: { ...reset, resetUrl: "https://chat.example/reset#rst_x" } },
      { reset: { ...reset, createdBy: { id: "usr_1" } } },
      { reset, userId: "usr_2" },
    ]) {
      expect(parseRealtimeEvent({ type: "admin-reset.updated", payload }), JSON.stringify(payload)).toBeNull();
    }
  });

  it("builds and parses later.updated events and rejects malformed payloads", () => {
    const reminder = { at: "2026-12-24T09:00:00.000Z", due: true };
    const alert = { title: "Reminder: Ada", body: "Hi", tag: "t", path: "/dm/cnv_1?message=1" };
    const quiet = { messageId: "msg_1", saved: true, reminder: null, alert: null };
    for (const payload of [quiet, { ...quiet, saved: false }, { ...quiet, reminder, alert }]) {
      const event = buildLaterUpdatedEvent(payload);
      expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }
    for (const payload of [
      {},
      { ...quiet, messageId: "" },
      { messageId: "msg_1", saved: true },
      { ...quiet, saved: "yes" },
      { ...quiet, userId: "usr_1" },
      { ...quiet, reminder: { at: "soon", due: true } },
      { ...quiet, reminder: { at: reminder.at } },
      { ...quiet, alert: { title: "Reminder" } },
      { ...quiet, alert: { ...alert, path: "https://example.test/" } },
      { ...quiet, alert: { ...alert, path: "//example.test/" } },
    ]) {
      expect(parseRealtimeEvent({ type: "later.updated", payload }), JSON.stringify(payload)).toBeNull();
    }
  });

  it("parses scheduled-messages.updated events and rejects malformed payloads", () => {
    const event = { type: "scheduled-messages.updated", payload: { waiting: 2, failed: 0 } };
    expect(parseRealtimeEvent(event)).toEqual(event);
    for (const payload of [
      {},
      { waiting: 1 },
      { waiting: -1, failed: 0 },
      { waiting: "1", failed: 0 },
      { waiting: 1, failed: 0, body: "Hi" },
    ]) {
      expect(parseRealtimeEvent({ type: event.type, payload }), JSON.stringify(payload)).toBeNull();
    }
  });

  it("builds and parses favorite.updated events and rejects malformed payloads", () => {
    for (const favoritedAt of ["2026-12-24T10:00:00.000Z", null]) {
      const event = buildFavoriteUpdatedEvent({ conversationId: "cnv_room", favoritedAt });
      expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }
    for (const payload of [
      {},
      { conversationId: "", favoritedAt: null },
      { conversationId: "cnv_room" },
      { conversationId: "cnv_room", favoritedAt: true },
      { conversationId: "cnv_room", favoritedAt: null, userId: "usr_1" },
    ]) {
      expect(parseRealtimeEvent({ type: "favorite.updated", payload }), JSON.stringify(payload)).toBeNull();
    }
  });

  it("builds and parses notification-preference.updated events and rejects malformed payloads", () => {
    for (const level of ["all", "mentions", "muted"] as const) {
      const event = buildNotificationPreferenceUpdatedEvent("cnv_room", level);
      expect(event).toEqual({
        type: "notification-preference.updated",
        payload: { conversationId: "cnv_room", level },
      });
      expect(parseRealtimeEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }

    const invalidPayloads: unknown[] = [
      {},
      { conversationId: "", level: "muted" },
      { conversationId: "cnv_room", level: "loud" },
      { conversationId: "cnv_room", level: null },
      { conversationId: "cnv_room", level: "muted", extra: true },
      { conversationId: 123, level: "all" },
    ];
    for (const payload of invalidPayloads) {
      expect(
        parseRealtimeEvent({ type: "notification-preference.updated", payload }),
        JSON.stringify(payload),
      ).toBeNull();
    }

    // conversation.updated must also reject missing or invalid notificationPreference
    expect(
      parseRealtimeEvent({
        type: "conversation.updated",
        payload: {
          conversationId: "cnv_chan",
          conversation: { ...sampleChannelSummary(), notificationPreference: "invalid" },
          removed: false,
        },
      }),
    ).toBeNull();
  });
});

describe("realtime close codes and protocol constants", () => {
  it("uses documented application close codes in the 4000-4999 range with fixed reasons", () => {
    expect(REALTIME_PATH).toBe("/ws");
    expect(REALTIME_CLOSE_CODES).toEqual({ sessionRevoked: 4001, membershipDeactivated: 4002 });
    expect(REALTIME_CLOSE_REASONS).toEqual({
      sessionRevoked: "session_revoked",
      membershipDeactivated: "membership_deactivated",
    });
    for (const code of Object.values(REALTIME_CLOSE_CODES)) {
      expect(code).toBeGreaterThanOrEqual(4000);
      expect(code).toBeLessThan(5000);
    }
  });
});

describe("computeReconnectDelay", () => {
  const middle = (): number => 0.5;

  it("doubles the delay per attempt up to the cap", () => {
    const delays = [0, 1, 2, 3, 4, 5, 6, 10].map((attempt) =>
      computeReconnectDelay(attempt, middle),
    );
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000, 10_000]);
    expect(RECONNECT_BASE_DELAY_MS).toBe(500);
    expect(RECONNECT_MAX_DELAY_MS).toBe(10_000);
  });

  it("applies bounded ±25% jitter and clamps the result to the maximum delay", () => {
    expect(computeReconnectDelay(0, () => 0)).toBe(375);
    expect(computeReconnectDelay(0, () => 1)).toBe(625);
    expect(computeReconnectDelay(1, () => 0)).toBe(750);
    expect(computeReconnectDelay(1, () => 1)).toBe(1250);
    // At the cap the upper jitter is clamped, lower jitter stays within bounds.
    expect(computeReconnectDelay(5, () => 0)).toBe(7500);
    expect(computeReconnectDelay(5, () => 1)).toBe(RECONNECT_MAX_DELAY_MS);
    expect(computeReconnectDelay(20, () => 0)).toBe(7500);
    expect(RECONNECT_JITTER_RATIO).toBe(0.25);
  });

  it("treats invalid attempts and samples as the neutral defaults and never exceeds bounds", () => {
    expect(computeReconnectDelay(-5, middle)).toBe(500);
    expect(computeReconnectDelay(Number.NaN, middle)).toBe(500);
    expect(computeReconnectDelay(0, () => -1)).toBe(375);
    expect(computeReconnectDelay(0, () => 2)).toBe(625);
    expect(computeReconnectDelay(0, () => Number.NaN)).toBe(500);
    for (let attempt = 0; attempt <= 25; attempt += 1) {
      for (const sample of [0, 0.25, 0.5, 0.75, 1]) {
        const delay = computeReconnectDelay(attempt, () => sample);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(RECONNECT_MAX_DELAY_MS);
      }
    }
  });
});

describe("buildRealtimeUrl and upgrade checks", () => {
  it("derives ws or wss from the current origin with the same host and port", () => {
    expect(buildRealtimeUrl({ protocol: "http:", host: "localhost:5173" })).toBe(
      "ws://localhost:5173/ws",
    );
    expect(buildRealtimeUrl({ protocol: "https:", host: "chat.example.com" })).toBe(
      "wss://chat.example.com/ws",
    );
    expect(buildRealtimeUrl({ protocol: "http:", host: "127.0.0.1:8787" }, "/other")).toBe(
      "ws://127.0.0.1:8787/other",
    );
  });

  it("recognizes WebSocket upgrade headers only", () => {
    expect(isWebSocketUpgradeRequest(new Headers({ upgrade: "websocket" }))).toBe(true);
    expect(isWebSocketUpgradeRequest(new Headers({ Upgrade: "WebSocket" }))).toBe(true);
    expect(isWebSocketUpgradeRequest(new Headers({ upgrade: " websocket " }))).toBe(true);
    expect(isWebSocketUpgradeRequest(new Headers())).toBe(false);
    expect(isWebSocketUpgradeRequest(new Headers({ upgrade: "h2c" }))).toBe(false);
    expect(isWebSocketUpgradeRequest(new Headers({ connection: "Upgrade" }))).toBe(false);
  });
});

describe("authenticateRealtimeUpgrade (single-pass WS auth & upgrade throttling)", () => {
  function createUpgradeDb() {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    for (const migration of MIGRATIONS) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }

    const writeQueries: string[] = [];
    const sql: DomainSqlStorage = {
      exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
        if (!/^\s*SELECT\b/i.test(query)) {
          writeQueries.push(query);
        }
        const statement = db.prepare(query);
        const params = bindings as SQLInputValue[];
        if (/^\s*SELECT\b/i.test(query)) {
          const rows = statement.all(...params) as T[];
          return {
            toArray: () => rows,
            one: () => {
              if (rows.length !== 1) {
                throw new Error(`Expected 1 row, got ${rows.length}`);
              }
              return rows[0]!;
            },
          };
        }
        statement.run(...params);
        return {
          toArray: () => [] as T[],
          one: () => {
            throw new Error("No rows returned");
          },
        };
      },
    };

    const nowMs = Date.UTC(2026, 11, 17, 12, 0, 0);
    const createdIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + 30 * 86_400_000).toISOString();
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_1', 'WS Workspace', '${createdIso}', '${createdIso}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
        ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'hash', '${createdIso}', '${createdIso}'),
        ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${createdIso}', '${createdIso}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
        ('usr_alice', 'wsp_1', 'admin', 'active', '${createdIso}', '${createdIso}'),
        ('usr_bob', 'wsp_1', 'member', 'active', '${createdIso}', '${createdIso}');
      INSERT INTO conversations (id, kind, last_sequence, created_at)
      VALUES ('cnv_general', 'channel', 0, '${createdIso}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
      VALUES ('cnv_general', 'general', 'public', 1, '${createdIso}');
      INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
        ('cnv_general', 'usr_alice', '${createdIso}'),
        ('cnv_general', 'usr_bob', '${createdIso}');
      INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at) VALUES
        ('ses_alice_1', 'usr_alice', 'hash_alice_1', '${createdIso}', '${createdIso}', '${expiresIso}', NULL),
        ('ses_alice_2', 'usr_alice', 'hash_alice_2', '${createdIso}', '${createdIso}', '${expiresIso}', NULL),
        ('ses_bob_1', 'usr_bob', 'hash_bob_1', '${createdIso}', '${createdIso}', '${expiresIso}', NULL);
    `);

    return { db, sql, writeQueries, nowMs };
  }

  it("enforces per-IP unauthenticated upgrade throttling without blocking authenticated Users or other IPs, and reports stateChanged accurately", () => {
    const { sql, writeQueries, nowMs } = createUpgradeDb();
    const limits = {
      userMaxAttempts: 5,
      userWindowSeconds: 60,
      ipMaxAttempts: 2,
      ipWindowSeconds: 60,
    };

    // First two invalid-token upgrades from IP A return unauthenticated and mutate rate-limit state.
    writeQueries.length = 0;
    const bad1 = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_unknown", clientIp: "203.0.113.10", ...limits },
      nowMs,
    );
    expect(bad1).toEqual({ status: "unauthenticated", stateChanged: true });
    expect(writeQueries).toHaveLength(1);

    writeQueries.length = 0;
    const bad2 = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_unknown", clientIp: "203.0.113.10", ...limits },
      nowMs + 5_000,
    );
    expect(bad2).toEqual({ status: "unauthenticated", stateChanged: true });
    expect(writeQueries).toHaveLength(1);

    // 3rd invalid-token upgrade from IP A is throttled with Retry-After and zero SQLite writes.
    writeQueries.length = 0;
    const bad3 = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_unknown", clientIp: "203.0.113.10", ...limits },
      nowMs + 10_000,
    );
    expect(bad3).toEqual({
      status: "rate_limited",
      retryAfterSeconds: 50,
      stateChanged: false,
    });
    expect(writeQueries).toEqual([]);

    // Another IP retains its own unauthenticated budget.
    const otherIp = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_unknown", clientIp: "203.0.113.20", ...limits },
      nowMs + 10_000,
    );
    expect(otherIp).toEqual({ status: "unauthenticated", stateChanged: true });

    // An authenticated User from IP A is unaffected by IP A's unauthenticated failures.
    const authedOnSameIp = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_alice_1", clientIp: "203.0.113.10", ...limits },
      nowMs + 10_000,
    );
    expect(authedOnSameIp.status).toBe("authenticated");
    if (authedOnSameIp.status === "authenticated") {
      expect(authedOnSameIp.session.sessionId).toBe("ses_alice_1");
      expect(authedOnSameIp.session.rolled).toBe(false);
      expect(authedOnSameIp.stateChanged).toBe(true);
    }
  });

  it("enforces per-User upgrade throttling across sessions while respecting 1-hour session rolling and stateChanged", () => {
    const { db, sql, writeQueries, nowMs } = createUpgradeDb();
    const limits = {
      userMaxAttempts: 2,
      userWindowSeconds: 60,
      ipMaxAttempts: 10,
      ipWindowSeconds: 60,
    };

    // Two upgrades within 1 hour: zero session writes, only rate-limit bucket writes.
    writeQueries.length = 0;
    const ok1 = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_alice_1", clientIp: "direct", ...limits },
      nowMs + 1_000,
    );
    expect(ok1.status).toBe("authenticated");
    expect(ok1.stateChanged).toBe(true);
    expect(writeQueries.filter((q) => q.includes("UPDATE sessions"))).toEqual([]);

    const ok2 = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_alice_1", clientIp: "direct", ...limits },
      nowMs + 2_000,
    );
    expect(ok2.status).toBe("authenticated");
    expect(ok2.stateChanged).toBe(true);

    // 3rd upgrade for Alice (unrolled) is rate-limited with Retry-After and zero SQLite writes.
    writeQueries.length = 0;
    const limitedUnrolled = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_alice_1", clientIp: "direct", ...limits },
      nowMs + 11_000,
    );
    expect(limitedUnrolled).toEqual({
      status: "rate_limited",
      retryAfterSeconds: 50,
      stateChanged: false,
    });
    expect(writeQueries).toEqual([]);

    // If Alice presents a second stale (>1h) session while already rate-limited,
    // the rejected upgrade must NOT roll sessions.last_used_at / expires_at and
    // must execute zero SQLite writes.
    const staleLastUsedAt = new Date(nowMs - SESSION_ROLL_INTERVAL_MS).toISOString();
    const initialAlice2 = db
      .prepare("SELECT expires_at FROM sessions WHERE id = 'ses_alice_2'")
      .get() as { expires_at: string };
    db.prepare("UPDATE sessions SET last_used_at = ? WHERE id = 'ses_alice_2'").run(
      staleLastUsedAt,
    );
    writeQueries.length = 0;
    const limitedStale = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_alice_2", clientIp: "direct", ...limits },
      nowMs + 12_000,
    );
    expect(limitedStale).toEqual({
      status: "rate_limited",
      retryAfterSeconds: 49,
      stateChanged: false,
    });
    expect(writeQueries).toEqual([]);
    expect(
      db.prepare("SELECT last_used_at, expires_at FROM sessions WHERE id = 'ses_alice_2'").get(),
    ).toEqual({
      last_used_at: staleLastUsedAt,
      expires_at: initialAlice2.expires_at,
    });

    // When a stale (>1h) session passes rate limiting but is rejected by the
    // per-User concurrent socket cap (`canAcceptSocket` returns false), the
    // session must also NOT roll its timestamps.
    writeQueries.length = 0;
    const afterWindowMs = nowMs + 65_000;
    const cappedStale = authenticateRealtimeUpgrade(
      sql,
      {
        tokenHash: "hash_alice_2",
        clientIp: "direct",
        ...limits,
        canAcceptSocket: () => false,
      },
      afterWindowMs,
    );
    expect(cappedStale).toEqual({
      status: "too_many_sockets",
      stateChanged: true,
    });
    expect(writeQueries.filter((q) => q.includes("UPDATE sessions"))).toEqual([]);
    expect(
      db.prepare("SELECT last_used_at, expires_at FROM sessions WHERE id = 'ses_alice_2'").get(),
    ).toEqual({
      last_used_at: staleLastUsedAt,
      expires_at: initialAlice2.expires_at,
    });

    // Once allowed (within rate limits and under socket cap), the stale session
    // rolls forward and reports rolled=true.
    const allowedRolledMs = afterWindowMs + 1_000;
    const allowedRolled = authenticateRealtimeUpgrade(
      sql,
      {
        tokenHash: "hash_alice_2",
        clientIp: "direct",
        ...limits,
        canAcceptSocket: () => true,
      },
      allowedRolledMs,
    );
    expect(allowedRolled.status).toBe("authenticated");
    if (allowedRolled.status === "authenticated") {
      expect(allowedRolled.session.sessionId).toBe("ses_alice_2");
      expect(allowedRolled.session.rolled).toBe(true);
      expect(allowedRolled.stateChanged).toBe(true);
    }
    expect(
      db.prepare("SELECT last_used_at, expires_at FROM sessions WHERE id = 'ses_alice_2'").get(),
    ).toEqual({
      last_used_at: new Date(allowedRolledMs).toISOString(),
      expires_at: new Date(allowedRolledMs + 30 * 86_400_000).toISOString(),
    });

    // Bob's per-User upgrade bucket is completely independent.
    const bobOk = authenticateRealtimeUpgrade(
      sql,
      { tokenHash: "hash_bob_1", clientIp: "direct", ...limits },
      nowMs + 12_000,
    );
    expect(bobOk.status).toBe("authenticated");
    expect(bobOk.stateChanged).toBe(true);
  });
});
