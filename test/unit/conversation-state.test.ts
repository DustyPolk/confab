import { describe, expect, it } from "vitest";

import type { ConversationSummary } from "../../src/shared/api";
import type {
  ConversationUpdatedPayload,
  MessageCreatedPayload,
} from "../../src/shared/realtime";
import {
  applyConversationUpdated,
  applyMessageActivity,
  applySidebarEvent,
  replaySidebarEvents,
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
    },
    dm: null,
    lastActivityAt: null,
    unreadCount: 0,
    unreadMentionCount: 0,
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
        avatar: { initials: "XX", color: "#0369a1" },
      },
    },
    lastActivityAt,
    unreadCount: 0,
    unreadMentionCount: 0,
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
    avatar: { initials: "AD", color: "#0369a1" },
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
        clientMessageId: "client-key",
        rootMessageId,
        thread:
          rootMessageId === null
            ? { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 }
            : null,
        reactions: [],
        reactionsVersion: 0,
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
    avatar: { initials: "AD", color: "#0369a1" },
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
          clientMessageId: "client-key",
          rootMessageId,
          thread:
            rootMessageId === null
              ? { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 }
              : null,
          reactions: [],
          reactionsVersion: 0,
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
