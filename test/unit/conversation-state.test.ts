import { describe, expect, it } from "vitest";

import type { ConversationReadState, ConversationSummary } from "../../src/shared/api";
import { UNREAD_THREADS_CAP } from "../../src/shared/read-state";
import type {
  ConversationUpdatedPayload,
  MessageCreatedPayload,
  ReadStateUpdatedEvent,
} from "../../src/shared/realtime";
import {
  applyConversationReadStateToSummaries,
  applyConversationUpdated,
  applyMessageActivity,
  applyNotificationPreferenceToSummaries,
  applySidebarEvent,
  computeAlertUnreadCount,
  countUnreadThreads,
  replaySidebarEvents,
  replaySidebarEventsWithMatch,
  sortConversationSummaries,
  type SidebarRealtimeEvent,
} from "../../src/web/conversation-state";

function channelSummary(
  id: string,
  slug: string,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    kind: "channel",
    channel: {
      id,
      slug,
      visibility: "public",
      isGeneral: slug === "general",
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
    ...overrides,
  };
}

function dmSummary(
  id: string,
  handle: string,
  lastActivityAt: string | null,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    kind: "dm",
    channel: null,
    dm: {
      counterpart: {
        id: `usr_${handle}`,
        handle,
        displayName: handle,
        avatar: { initials: "XX", color: "#0369a1", imageUrl: null },
      },
    },
    lastActivityAt,
    unreadCount: 0,
    unreadMentionCount: 0,
    unreadThreadReplyCount: 0,
    unreadThreads: [],
    notificationPreference: "all",
    favoritedAt: null,
    ...overrides,
  };
}

function ids(conversations: readonly ConversationSummary[]): string[] {
  return conversations.map((conversation) => conversation.id);
}

describe("sortConversationSummaries", () => {
  it("orders Channels #general first then by slug, followed by DMs newest-activity-first", () => {
    const sorted = sortConversationSummaries([
      dmSummary("cnv_dm_old", "zed", "2026-12-16T10:00:00.000Z"),
      channelSummary("cnv_b", "beta"),
      dmSummary("cnv_dm_new", "amy", "2026-12-16T12:00:00.000Z"),
      channelSummary("cnv_g", "general"),
      channelSummary("cnv_a", "alpha"),
      dmSummary("cnv_dm_none", "bob", null),
    ]);

    expect(ids(sorted)).toEqual([
      "cnv_g",
      "cnv_a",
      "cnv_b",
      "cnv_dm_new",
      "cnv_dm_old",
      "cnv_dm_none",
    ]);
  });

  it("breaks DM activity ties by counterpart Handle and then Conversation ID", () => {
    const sameTime = "2026-12-16T12:00:00.000Z";
    const sorted = sortConversationSummaries([
      dmSummary("cnv_dm_2", "bob", sameTime),
      dmSummary("cnv_dm_1", "bob", sameTime),
      dmSummary("cnv_dm_3", "alice", sameTime),
    ]);
    expect(ids(sorted)).toEqual(["cnv_dm_3", "cnv_dm_1", "cnv_dm_2"]);
  });

  it("returns a new array and does not mutate its input", () => {
    const input = [channelSummary("cnv_b", "beta"), channelSummary("cnv_a", "alpha")];
    const snapshot = [...input];
    const sorted = sortConversationSummaries(input);
    expect(sorted).not.toBe(input);
    expect(input).toEqual(snapshot);
    expect(ids(sorted)).toEqual(["cnv_a", "cnv_b"]);
  });
});

describe("applyConversationUpdated", () => {
  it("adds a new DM summary and re-sorts the sidebar", () => {
    const current = [channelSummary("cnv_g", "general"), dmSummary("cnv_old", "old", "2026-12-16T09:00:00.000Z")];
    const payload: ConversationUpdatedPayload = {
      conversationId: "cnv_new",
      conversation: dmSummary("cnv_new", "new", "2026-12-16T12:00:00.000Z"),
      removed: false,
    };
    const next = applyConversationUpdated(current, payload);
    expect(ids(next)).toEqual(["cnv_g", "cnv_new", "cnv_old"]);
  });

  it("replaces an existing summary in place and re-sorts when activity changes", () => {
    const current = [
      channelSummary("cnv_g", "general"),
      dmSummary("cnv_a", "alice", "2026-12-16T12:00:00.000Z"),
      dmSummary("cnv_b", "bob", "2026-12-16T10:00:00.000Z"),
    ];
    const payload: ConversationUpdatedPayload = {
      conversationId: "cnv_b",
      conversation: dmSummary("cnv_b", "bob", "2026-12-16T13:00:00.000Z"),
      removed: false,
    };
    const next = applyConversationUpdated(current, payload);
    expect(ids(next)).toEqual(["cnv_g", "cnv_b", "cnv_a"]);
    expect(next.filter((entry) => entry.id === "cnv_b")).toHaveLength(1);
  });

  it("adds a joined Channel summary and removes a Channel or DM on removal", () => {
    const current = [channelSummary("cnv_g", "general")];
    const joined = applyConversationUpdated(current, {
      conversationId: "cnv_room",
      conversation: channelSummary("cnv_room", "room"),
      removed: false,
    });
    expect(ids(joined)).toEqual(["cnv_g", "cnv_room"]);

    const removed = applyConversationUpdated(joined, {
      conversationId: "cnv_room",
      conversation: null,
      removed: true,
    });
    expect(ids(removed)).toEqual(["cnv_g"]);
  });

  it("ignores removal for an unknown Conversation and does not mutate the input", () => {
    const current = [channelSummary("cnv_g", "general")];
    const snapshot = [...current];
    const next = applyConversationUpdated(current, {
      conversationId: "cnv_missing",
      conversation: null,
      removed: true,
    });
    expect(ids(next)).toEqual(["cnv_g"]);
    expect(current).toEqual(snapshot);
  });
});

describe("applyMessageActivity", () => {
  const author = {
    id: "usr_ada",
    handle: "ada",
    displayName: "Ada",
    avatar: { initials: "AD", color: "#0369a1", imageUrl: null },
  };

  function messagePayload(
    conversationId: string,
    createdAt: string,
    overrides: Partial<MessageCreatedPayload> = {},
  ): MessageCreatedPayload {
    const rootMessageId = overrides.rootMessageId ?? null;
    return {
      conversationId,
      sequence: 1,
      clientMessageId: "client-key",
      rootMessageId: null,
      message: {
        id: "msg_1",
        conversationId,
        sequence: 1,
        author,
        body: "Hello",
        attachments: [],
        mentions: [],
        channelMention: null,
        clientMessageId: "client-key",
        rootMessageId,
        thread:
          rootMessageId === null
            ? { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 }
            : null,
        reactions: [],
        reactionsVersion: 0,
        linkPreview: null,
        linkPreviewVersion: 0,
        threadParticipant: rootMessageId === null,
        unreadReplyCount: 0,
        createdAt,
        editedAt: null,
        deletedAt: null,
      },
      rootThread:
        rootMessageId === null
          ? null
          : { replyCount: 1, lastReplyAt: createdAt, lastReplyAuthor: author, version: 1 },
      ...overrides,
    };
  }

  it("updates a known Conversation's lastActivityAt and re-sorts DMs", () => {
    const current = [
      channelSummary("cnv_g", "general"),
      dmSummary("cnv_a", "alice", "2026-12-16T12:00:00.000Z"),
      dmSummary("cnv_b", "bob", "2026-12-16T10:00:00.000Z"),
    ];
    const update = applyMessageActivity(
      current,
      messagePayload("cnv_b", "2026-12-16T14:00:00.000Z"),
    );
    expect(update.matched).toBe(true);
    expect(ids(update.conversations)).toEqual(["cnv_g", "cnv_b", "cnv_a"]);
    const bob = update.conversations.find((entry) => entry.id === "cnv_b");
    expect(bob?.lastActivityAt).toBe("2026-12-16T14:00:00.000Z");
  });

  it("updates Channel lastActivityAt without reordering Channels", () => {
    const current = [channelSummary("cnv_g", "general"), channelSummary("cnv_a", "alpha")];
    const update = applyMessageActivity(
      current,
      messagePayload("cnv_a", "2026-12-16T14:00:00.000Z"),
    );
    expect(update.matched).toBe(true);
    expect(ids(update.conversations)).toEqual(["cnv_g", "cnv_a"]);
    expect(update.conversations[1]?.lastActivityAt).toBe("2026-12-16T14:00:00.000Z");
  });

  it("keeps the newer lastActivityAt when an older Message arrives", () => {
    const current = [dmSummary("cnv_b", "bob", "2026-12-16T14:00:00.000Z")];
    const update = applyMessageActivity(
      current,
      messagePayload("cnv_b", "2026-12-16T09:00:00.000Z"),
    );
    expect(update.matched).toBe(true);
    expect(update.conversations[0]?.lastActivityAt).toBe("2026-12-16T14:00:00.000Z");
  });

  it("reports unmatched Conversations so the caller can re-fetch sidebars", () => {
    const current = [channelSummary("cnv_g", "general")];
    const update = applyMessageActivity(
      current,
      messagePayload("cnv_unknown", "2026-12-16T14:00:00.000Z"),
    );
    expect(update.matched).toBe(false);
    expect(ids(update.conversations)).toEqual(["cnv_g"]);
  });

  it("does not change lastActivityAt for a Reply payload", () => {
    const current = [channelSummary("cnv_g", "general", { lastActivityAt: "2026-12-16T10:00:00.000Z" })];
    const update = applyMessageActivity(
      current,
      messagePayload("cnv_g", "2026-12-16T14:00:00.000Z", { rootMessageId: "msg_root" }),
    );
    expect(update.matched).toBe(true);
    expect(update.conversations[0]?.lastActivityAt).toBe("2026-12-16T10:00:00.000Z");
  });
});

describe("applySidebarEvent and replaySidebarEvents", () => {
  const author = {
    id: "usr_ada",
    handle: "ada",
    displayName: "Ada",
    avatar: { initials: "AD", color: "#0369a1", imageUrl: null },
  };

  function messageEvent(
    conversationId: string,
    createdAt: string,
    rootMessageId: string | null = null,
  ): SidebarRealtimeEvent {
    return {
      type: "message.created",
      payload: {
        conversationId,
        sequence: 3,
        clientMessageId: "client-key",
        rootMessageId,
        message: {
          id: "msg_3",
          conversationId,
          sequence: 3,
          author,
          body: "Hello",
          attachments: [],
          mentions: [],
          channelMention: null,
          clientMessageId: "client-key",
          rootMessageId,
          thread:
            rootMessageId === null
              ? { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 }
              : null,
          reactions: [],
          reactionsVersion: 0,
          linkPreview: null,
          linkPreviewVersion: 0,
          threadParticipant: rootMessageId === null,
          unreadReplyCount: 0,
          createdAt,
          editedAt: null,
          deletedAt: null,
        },
        rootThread:
          rootMessageId === null
            ? null
            : { replyCount: 1, lastReplyAt: createdAt, lastReplyAuthor: author, version: 1 },
      },
    };
  }

  it("ignores Reply activity for the sidebar", () => {
    const current = [
      channelSummary("cnv_g", "general", { lastActivityAt: "2026-12-16T10:00:00.000Z" }),
    ];
    const next = applySidebarEvent(current, messageEvent("cnv_g", "2026-12-16T14:00:00.000Z", "msg_root"));
    expect(next[0]?.lastActivityAt).toBe("2026-12-16T10:00:00.000Z");
  });

  it("replays events that arrived during a Conversation fetch on top of the fetched list", () => {
    const fetched = [
      channelSummary("cnv_g", "general"),
      dmSummary("cnv_old", "old", "2026-12-16T09:00:00.000Z"),
    ];
    const queued: SidebarRealtimeEvent[] = [
      {
        type: "conversation.updated",
        payload: {
          conversationId: "cnv_new",
          conversation: dmSummary("cnv_new", "new", "2026-12-16T10:00:00.000Z"),
          removed: false,
        },
      },
      messageEvent("cnv_new", "2026-12-16T14:00:00.000Z"),
      messageEvent("cnv_old", "2026-12-16T15:00:00.000Z"),
      {
        type: "conversation.updated",
        payload: { conversationId: "cnv_g", conversation: null, removed: true },
      },
    ];
    const replayed = replaySidebarEvents(fetched, queued);
    // The fetched #general entry is removed by the queued removal; both DMs are present,
    // ordered newest-activity-first from the queued Message events.
    expect(ids(replayed)).toEqual(["cnv_old", "cnv_new"]);
    expect(replayed[0]?.lastActivityAt).toBe("2026-12-16T15:00:00.000Z");
    expect(replayed[1]?.lastActivityAt).toBe("2026-12-16T14:00:00.000Z");
    // Replaying an already-reflected event is idempotent.
    expect(replaySidebarEvents(replayed, queued)).toEqual(replayed);
  });
});

describe("applyConversationReadStateToSummaries", () => {
  function readState(overrides: Partial<ConversationReadState> = {}): ConversationReadState {
    return {
      conversationId: "cnv_room",
      readSequence: 3,
      readRevision: 0,
      markedUnread: false,
      latestSequence: 5,
      unreadCount: 2,
      unreadMentionCount: 0,
      ...overrides,
    };
  }

  it("updates only unread and mention counts for the matching Conversation", () => {
    const current = [
      channelSummary("cnv_room", "room", { unreadCount: 0, unreadMentionCount: 0 }),
      channelSummary("cnv_other", "other", { unreadCount: 1, unreadMentionCount: 1 }),
    ];
    const update = applyConversationReadStateToSummaries(current, readState());
    expect(update.matched).toBe(true);
    expect(update.conversations[0]).toEqual({
      ...channelSummary("cnv_room", "room"),
      unreadCount: 2,
      unreadMentionCount: 0,
    });
    expect(update.conversations[1]).toEqual(current[1]);
    expect(update.conversations).not.toBe(current);
    expect(current[0]?.unreadCount).toBe(0);
  });

  it("clears unread counts when a read state reports zero unread", () => {
    const current = [
      dmSummary("cnv_dm", "bob", "2026-12-16T12:00:00.000Z", {
        unreadCount: 4,
        unreadMentionCount: 0,
      }),
    ];
    const update = applyConversationReadStateToSummaries(
      current,
      readState({ conversationId: "cnv_dm", readSequence: 5, unreadCount: 0 }),
    );
    expect(update.matched).toBe(true);
    expect(update.conversations[0]?.unreadCount).toBe(0);
  });

  it("reports unmatched Conversations without changing the sidebar", () => {
    const current = [channelSummary("cnv_room", "room", { unreadCount: 1 })];
    const update = applyConversationReadStateToSummaries(
      current,
      readState({ conversationId: "cnv_unknown" }),
    );
    expect(update.matched).toBe(false);
    expect(update.conversations).toEqual(current);
  });
});

describe("read-state.updated sidebar events", () => {
  function readStateEvent(
    conversationId: string,
    state: Partial<ConversationReadState> = {},
  ): ReadStateUpdatedEvent {
    return {
      type: "read-state.updated",
      payload: {
        conversationId,
        conversationReadState: {
          conversationId,
          readSequence: 4,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 4,
          unreadCount: 0,
          unreadMentionCount: 0,
          ...state,
        },
        threadReadState: null,
      },
    };
  }

  it("applies Conversation read-state events through applySidebarEvent and replaySidebarEvents", () => {
    const current = [channelSummary("cnv_room", "room", { unreadCount: 3 })];
    const event = readStateEvent("cnv_room");
    expect(applySidebarEvent(current, event)[0]?.unreadCount).toBe(0);

    // Replaying a stale event before a newer one leaves the newest state on top.
    const events: SidebarRealtimeEvent[] = [
      readStateEvent("cnv_room", { readSequence: 4, unreadCount: 0 }),
      readStateEvent("cnv_room", { readSequence: 0, latestSequence: 5, unreadCount: 2 }),
    ];
    const replayed = replaySidebarEvents(current, events);
    expect(replayed[0]?.unreadCount).toBe(2);
  });

  it("ignores thread-only read-state events and unmatched Conversations in the sidebar reducer", () => {
    const current = [channelSummary("cnv_room", "room", { unreadCount: 1 })];
    const threadOnly: ReadStateUpdatedEvent = {
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_room",
        conversationReadState: null,
        threadReadState: {
          conversationId: "cnv_room",
          rootMessageId: "msg_root",
          participant: true,
          readSequence: 3,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 4,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        },
      },
    };
    expect(applySidebarEvent(current, threadOnly)).toEqual(current);
    expect(applySidebarEvent(current, readStateEvent("cnv_missing"))).toEqual(current);
  });
});

describe("notification-preference.updated and computeAlertUnreadCount", () => {
  it("applies notification-preference.updated in place and reports unmatched Conversations", () => {
    const current = [
      channelSummary("cnv_room", "room", { notificationPreference: "mentions" }),
      dmSummary("cnv_dm", "bob", "2026-12-16T12:00:00.000Z", { notificationPreference: "all" }),
    ];
    const updated = applyNotificationPreferenceToSummaries(current, {
      conversationId: "cnv_room",
      level: "muted",
    });
    expect(updated.matched).toBe(true);
    expect(updated.conversations[0]?.notificationPreference).toBe("muted");
    expect(updated.conversations[1]?.notificationPreference).toBe("all");
    expect(current[0]?.notificationPreference).toBe("mentions");

    const unmatched = applyNotificationPreferenceToSummaries(current, {
      conversationId: "cnv_unknown",
      level: "all",
    });
    expect(unmatched.matched).toBe(false);
    expect(unmatched.conversations).toEqual(current);
  });

  it("leaves an archived Channel out of the alert count", () => {
    const channel = channelSummary("chn_a", "old", {
      unreadCount: 3,
      unreadMentionCount: 2,
      notificationPreference: "all",
      favoritedAt: null,
    });
    expect(computeAlertUnreadCount([channel])).toBeGreaterThan(0);
    expect(
      computeAlertUnreadCount([
        { ...channel, channel: { ...channel.channel!, archivedAt: "2026-01-01T00:00:00.000Z" } },
      ]),
    ).toBe(0);
  });

  it("computes alertUnreadCount respecting all, mentions (including participated Thread replies), and muted", () => {
    const allChannel = channelSummary("cnv_all", "all", {
      notificationPreference: "all",
      favoritedAt: null,
      unreadCount: 3,
      unreadMentionCount: 1,
    });
    const mentionsChannel = channelSummary("cnv_mentions", "mentions", {
      notificationPreference: "mentions",
      favoritedAt: null,
      unreadCount: 5,
      unreadMentionCount: 2,
    });
    const mutedChannel = channelSummary("cnv_muted", "muted", {
      notificationPreference: "muted",
      favoritedAt: null,
      unreadCount: 10,
      unreadMentionCount: 4,
    });
    const dmAll = dmSummary("cnv_dm", "bob", "2026-12-16T12:00:00.000Z", {
      notificationPreference: "all",
      favoritedAt: null,
      unreadCount: 1,
      unreadMentionCount: 1,
    });

    // Without tracked Thread Replies:
    // - allChannel: max(3, 1) = 3 (no double count for root mention)
    // - mentionsChannel: 2 (only direct mentions, regular unreadCount ignored)
    // - mutedChannel: 0 (muted suppresses all tab-title counts even with mentions)
    // - dmAll: max(1, 1) = 1
    expect(computeAlertUnreadCount([allChannel, mentionsChannel, mutedChannel, dmAll])).toBe(6);

    // With tracked participated Thread Replies:
    const threadUnread = new Map([
      [
        "cnv_mentions",
        new Map([
          ["root_1", { unreadReplyCount: 2, unreadMentionCount: 0 }], // +2 non-mention replies
          ["root_2", { unreadReplyCount: 1, unreadMentionCount: 1 }], // already counted in unreadMentionCount
        ]),
      ],
      [
        "cnv_all",
        new Map([["root_3", { unreadReplyCount: 1, unreadMentionCount: 0 }]]), // +1 reply
      ],
      [
        "cnv_muted",
        new Map([["root_4", { unreadReplyCount: 3, unreadMentionCount: 1 }]]), // muted -> 0
      ],
    ]);
    // allChannel: 3 + 1 = 4; mentionsChannel: 2 + 2 = 4; mutedChannel: 0; dmAll: 1 => 9
    expect(
      computeAlertUnreadCount([allChannel, mentionsChannel, mutedChannel, dmAll], threadUnread),
    ).toBe(9);

    // Reload-persisted unreadThreadReplyCount preserves participated non-mention Replies
    // without double-counting live tracked Threads, and live non-participated Replies count only for "all".
    const reloadedMentions = channelSummary("cnv_mentions_reload", "mentions-reload", {
      notificationPreference: "mentions",
      favoritedAt: null,
      unreadCount: 4,
      unreadMentionCount: 1,
      unreadThreadReplyCount: 2,
      unreadThreads: [],
    });
    const reloadedAll = channelSummary("cnv_all_reload", "all-reload", {
      notificationPreference: "all",
      favoritedAt: null,
      unreadCount: 1,
      unreadMentionCount: 0,
      unreadThreadReplyCount: 2,
      unreadThreads: [],
    });
    const liveAllReplies = new Map([
      ["cnv_all_reload", 2],
      ["cnv_mentions_reload", 5], // ignored because preference is "mentions"
    ]);
    // reloadedMentions: 1 mention + max(2 persisted, 0 tracked) = 3
    // reloadedAll: 1 root + max(2 persisted, 0 tracked) + 2 live non-participated = 5
    expect(computeAlertUnreadCount([reloadedMentions, reloadedAll], undefined, liveAllReplies)).toBe(
      8,
    );
    // Live tracked Thread with 3 non-mention replies overrides persisted 2 (max(2, 3) = 3, never 2+3=5).
    const liveTracked = new Map([
      [
        "cnv_mentions_reload",
        new Map([["root_a", { unreadReplyCount: 3, unreadMentionCount: 0 }]]),
      ],
    ]);
    expect(computeAlertUnreadCount([reloadedMentions], liveTracked)).toBe(4);
  });
});

describe("the unread Threads of a Conversation", () => {
  const threadRead = (rootMessageId: string, unreadReplyCount: number, participant = true): ReadStateUpdatedEvent => ({
    type: "read-state.updated",
    payload: {
      conversationId: "cnv_a",
      conversationReadState: null,
      threadReadState: {
        conversationId: "cnv_a",
        rootMessageId,
        participant,
        readSequence: 1,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 9,
        unreadReplyCount,
        unreadMentionCount: 0,
      },
    },
  });
  const unreadAfter = (unreadThreads: string[], event: ReadStateUpdatedEvent) =>
    applySidebarEvent([channelSummary("cnv_a", "a", { unreadThreads }), channelSummary("cnv_b", "b")], event).map(
      (conversation) => conversation.unreadThreads,
    );

  it("follow each Thread's read state, and count it once", () => {
    expect(unreadAfter(["r1"], threadRead("r2", 1))).toEqual([["r1", "r2"], []]);
    expect(unreadAfter(["r1"], threadRead("r1", 5))).toEqual([["r1"], []]);
    expect(unreadAfter(["r1", "r2"], threadRead("r1", 0))).toEqual([["r2"], []]);
    expect(unreadAfter(["r1"], threadRead("r1", 2, false))).toEqual([[], []]);
  });

  it("ask the server once a full set has room again", () => {
    const full = Array.from({ length: UNREAD_THREADS_CAP }, (_, index) => `r${index}`);
    const conversations = [channelSummary("cnv_a", "a", { unreadThreads: full })];
    const more = replaySidebarEventsWithMatch(conversations, [threadRead("new", 1)]);
    expect(more.hasUnmatched).toBe(false);
    expect(more.conversations[0]!.unreadThreads).toHaveLength(UNREAD_THREADS_CAP);
    expect(replaySidebarEventsWithMatch(conversations, [threadRead("r1", 0)]).hasUnmatched).toBe(true);
  });

  it("are counted for the badge, but not in muted Conversations or archived Channels", () => {
    const unreadThreads = ["r1", "r2"];
    const archived = channelSummary("cnv_c", "c", { unreadThreads });
    expect(
      countUnreadThreads([
        channelSummary("cnv_a", "a", { unreadThreads, notificationPreference: "mentions" }),
        channelSummary("cnv_b", "b", { unreadThreads, notificationPreference: "muted" }),
        { ...archived, channel: { ...archived.channel!, archivedAt: "2026-12-23T12:00:00.000Z" } },
      ]),
    ).toBe(2);
    expect(countUnreadThreads(null)).toBe(0);
  });
});
