import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConversationReadState, ConversationSummary, Message } from "../../src/shared/api";
import type {
  ConversationUpdatedEvent,
  MessageCreatedEvent,
  ReadStateUpdatedEvent,
} from "../../src/shared/realtime";
import {
  MAX_SIDEBAR_REPLAY_BUFFER,
  createSidebarSyncStore,
} from "../../src/web/sidebar-sync";
import { ApiRequestError } from "../../src/web/transport";
import {
  createDeferred,
  createInMemoryWebTransport,
  flushMicrotasks,
} from "./in-memory-transport";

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
        avatar: { initials: handle.slice(0, 2).toUpperCase(), color: "#0369a1", imageUrl: null },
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

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_1",
    conversationId: "cnv_general",
    sequence: 1,
    author: {
      id: "usr_ada",
      handle: "ada",
      displayName: "Ada",
      avatar: { initials: "AD", color: "#0369a1", imageUrl: null },
    },
    body: "hello",
    attachments: [],
    mentions: [],
    channelMention: null,
    clientMessageId: "cid_1",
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

function conversationUpdatedEvent(
  conversation: ConversationSummary | null,
  conversationId: string,
  removed = false,
): ConversationUpdatedEvent {
  return {
    type: "conversation.updated",
    payload: { conversationId, conversation, removed },
  };
}

function messageCreatedEvent(message: Message): MessageCreatedEvent {
  return {
    type: "message.created",
    payload: {
      conversationId: message.conversationId,
      sequence: message.sequence,
      clientMessageId: message.clientMessageId,
      rootMessageId: message.rootMessageId,
      message,
      rootThread: null,
    },
  };
}

function readStateEvent(state: ConversationReadState): ReadStateUpdatedEvent {
  return {
    type: "read-state.updated",
    payload: {
      conversationId: state.conversationId,
      conversationReadState: state,
      threadReadState: null,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createSidebarSyncStore", () => {
  it("loads initial conversations, handles 401 sign-out, surfaces errors, and cleans up on dispose", async () => {
    const initialDeferred = createDeferred<{ conversations: ConversationSummary[] }>();
    let signedOutCount = 0;
    const transport = createInMemoryWebTransport({
      fetchConversations: () => initialDeferred.promise,
    });

    const store = createSidebarSyncStore({
      transport,
      onSignedOut: () => {
        signedOutCount += 1;
      },
    });

    expect(store.getSnapshot()).toEqual({ conversations: null, alertUnreadCount: 0, error: null, refreshedAt: null });
    expect(transport.calls.fetchConversations).toHaveLength(1);
    expect(transport.realtime.eventListenerCount()).toBe(1);
    expect(transport.realtime.reconnectListenerCount()).toBe(1);

    const general = channelSummary("cnv_general", "general");
    initialDeferred.resolve({ conversations: [general] });
    await flushMicrotasks();

    expect(store.getSnapshot()).toEqual({
      conversations: [general],
      alertUnreadCount: 0,
      error: null,
      refreshedAt: expect.any(Number),
    });

    // Non-401 error surfaces message without wiping loaded conversations.
    transport.handlers.fetchConversations = async () => {
      throw new ApiRequestError(503, "unavailable", "Service temporarily unavailable.");
    };
    expect(await store.refresh()).toBeNull();
    expect(store.getSnapshot().error).toBe("Service temporarily unavailable.");
    expect(signedOutCount).toBe(0);

    // 401 triggers onSignedOut.
    transport.handlers.fetchConversations = async () => {
      throw new ApiRequestError(401, "unauthorized", "Session expired.");
    };
    expect(await store.refresh()).toBeNull();
    expect(signedOutCount).toBe(1);

    // Dispose detaches realtime listeners and aborts in-flight initial load cleanly.
    store.dispose();
    expect(transport.realtime.eventListenerCount()).toBe(0);
    expect(transport.realtime.reconnectListenerCount()).toBe(0);

    // Reconnecting after dispose (React StrictMode remount) re-subscribes cleanly.
    transport.handlers.fetchConversations = async () => ({ conversations: [general] });
    store.connect();
    expect(transport.realtime.eventListenerCount()).toBe(1);
    expect(transport.realtime.reconnectListenerCount()).toBe(1);
    store.dispose();
  });

  it("buffers startup events arriving during initial fetch and replays them in exact arrival order", async () => {
    const initialDeferred = createDeferred<{ conversations: ConversationSummary[] }>();
    const transport = createInMemoryWebTransport({
      fetchConversations: () => initialDeferred.promise,
    });

    const store = createSidebarSyncStore({ transport });
    const general = channelSummary("cnv_general", "general");
    const alpha = channelSummary("cnv_alpha", "alpha");
    const dmBob = dmSummary("cnv_dm_bob", "bob", "2026-12-16T12:00:00.000Z");

    // While initial GET /api/conversations is in flight, realtime events arrive:
    // 1) alpha is joined
    transport.realtime.emit(conversationUpdatedEvent(alpha, alpha.id));
    // 2) a root message arrives in dm_bob advancing its activity
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "msg_dm_1",
          conversationId: dmBob.id,
          sequence: 2,
          createdAt: "2026-12-16T12:05:00.000Z",
        }),
      ),
    );
    // 3) unread count updates on alpha
    transport.realtime.emit(
      readStateEvent({
        conversationId: alpha.id,
        readSequence: 1,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 4,
        unreadCount: 3,
        unreadMentionCount: 1,
      }),
    );
    // 4) a second read-state update clears alpha back to 1 unread (later event must win)
    transport.realtime.emit(
      readStateEvent({
        conversationId: alpha.id,
        readSequence: 3,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 4,
        unreadCount: 1,
        unreadMentionCount: 0,
      }),
    );

    // Still waiting on initial fetch; no premature partial state committed and no duplicate fetch triggered.
    expect(store.getSnapshot().conversations).toBeNull();
    expect(transport.calls.fetchConversations).toHaveLength(1);

    // Resolve initial snapshot taken BEFORE those events committed.
    initialDeferred.resolve({ conversations: [general, dmBob] });
    await flushMicrotasks();

    const list = store.getSnapshot().conversations;
    expect(list?.map((c) => c.id)).toEqual(["cnv_general", "cnv_alpha", "cnv_dm_bob"]);
    expect(list?.find((c) => c.id === "cnv_alpha")).toMatchObject({
      unreadCount: 1,
      unreadMentionCount: 0,
    });
    expect(list?.find((c) => c.id === "cnv_dm_bob")?.lastActivityAt).toBe(
      "2026-12-16T12:05:00.000Z",
    );

    store.dispose();
  });

  it("caps the in-flight replay buffer at 500 events, keeping the newest 500 in order", async () => {
    const initialDeferred = createDeferred<{ conversations: ConversationSummary[] }>();
    const transport = createInMemoryWebTransport({
      fetchConversations: () => initialDeferred.promise,
    });

    const store = createSidebarSyncStore({ transport });
    const general = channelSummary("cnv_general", "general");

    // Emit 505 distinct channel additions while the initial fetch is in flight.
    // The first 5 (ch-000 .. ch-004) should be evicted; ch-005 .. ch-504 must survive in order.
    const total = MAX_SIDEBAR_REPLAY_BUFFER + 5;
    for (let i = 0; i < total; i += 1) {
      const padded = String(i).padStart(3, "0");
      const ch = channelSummary(`cnv_${padded}`, `ch-${padded}`);
      transport.realtime.emit(conversationUpdatedEvent(ch, ch.id));
    }

    initialDeferred.resolve({ conversations: [general] });
    await flushMicrotasks();

    const ids = new Set((store.getSnapshot().conversations ?? []).map((c) => c.id));
    expect(ids.has("cnv_general")).toBe(true);
    expect(ids.has("cnv_000")).toBe(false);
    expect(ids.has("cnv_004")).toBe(false);
    expect(ids.has("cnv_005")).toBe(true);
    expect(ids.has("cnv_504")).toBe(true);
    expect(ids.size).toBe(1 + MAX_SIDEBAR_REPLAY_BUFFER);

    store.dispose();
  });

  it("folds live events, ignores replies, coalesces unknown-conversation refreshes, and reconciles on reconnect", async () => {
    vi.useFakeTimers();

    const general = channelSummary("cnv_general", "general");
    const dmAda = dmSummary("cnv_dm_ada", "ada", "2026-12-16T12:00:00.000Z");
    const dmBob = dmSummary("cnv_dm_bob", "bob", "2026-12-16T11:00:00.000Z");

    const fetch1 = createDeferred<{ conversations: ConversationSummary[] }>();
    let fetchIndex = 0;
    const responses: Array<() => Promise<{ conversations: ConversationSummary[] }>> = [
      () => fetch1.promise,
      async () => ({
        conversations: [
          general,
          dmSummary("cnv_dm_carol", "carol", "2026-12-16T12:15:00.000Z"),
          dmBob,
          dmAda,
        ],
      }),
      async () => ({
        conversations: [
          general,
          dmSummary("cnv_dm_carol", "carol", "2026-12-16T12:20:00.000Z", { unreadCount: 2 }),
        ],
      }),
    ];

    const transport = createInMemoryWebTransport({
      fetchConversations: () => {
        const handler = responses[Math.min(fetchIndex, responses.length - 1)]!;
        fetchIndex += 1;
        return handler();
      },
    });

    const store = createSidebarSyncStore({ transport, refreshDebounceMs: 20 });
    fetch1.resolve({ conversations: [general, dmAda, dmBob] });
    await flushMicrotasks();

    expect(store.getSnapshot().conversations?.map((c) => c.id)).toEqual([
      "cnv_general",
      "cnv_dm_ada",
      "cnv_dm_bob",
    ]);

    // Reply message.created does not change sidebar lastActivityAt or ordering.
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "msg_reply",
          conversationId: dmBob.id,
          rootMessageId: "msg_root",
          sequence: 5,
          createdAt: "2026-12-16T12:30:00.000Z",
        }),
      ),
    );
    expect(store.getSnapshot().conversations?.map((c) => c.id)).toEqual([
      "cnv_general",
      "cnv_dm_ada",
      "cnv_dm_bob",
    ]);

    // Root message.created in dm_bob advances lastActivityAt and reorders dm_bob above dm_ada.
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "msg_root_bob",
          conversationId: dmBob.id,
          sequence: 6,
          createdAt: "2026-12-16T12:10:00.000Z",
        }),
      ),
    );
    expect(store.getSnapshot().conversations?.map((c) => c.id)).toEqual([
      "cnv_general",
      "cnv_dm_bob",
      "cnv_dm_ada",
    ]);

    // Local read-state update updates badges immediately without HTTP fetch.
    store.applyConversationReadState({
      conversationId: dmBob.id,
      readSequence: 5,
      readRevision: 0,
      markedUnread: false,
      latestSequence: 6,
      unreadCount: 1,
      unreadMentionCount: 1,
    });
    expect(store.getSnapshot().conversations?.find((c) => c.id === dmBob.id)).toMatchObject({
      unreadCount: 1,
      unreadMentionCount: 1,
    });

    // Multiple events for an unknown conversation coalesce into ONE fallback refresh after 20ms.
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "msg_carol_1",
          conversationId: "cnv_dm_carol",
          sequence: 1,
          createdAt: "2026-12-16T12:14:00.000Z",
        }),
      ),
    );
    transport.realtime.emit(
      readStateEvent({
        conversationId: "cnv_dm_carol",
        readSequence: 0,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 1,
        unreadCount: 1,
        unreadMentionCount: 0,
      }),
    );
    expect(transport.calls.fetchConversations).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(transport.calls.fetchConversations).toHaveLength(2);
    expect(store.getSnapshot().conversations?.some((c) => c.id === "cnv_dm_carol")).toBe(true);

    // Offline reconnect triggers immediate authoritative reconciliation.
    transport.realtime.emitReconnect();
    await flushMicrotasks();
    expect(transport.calls.fetchConversations).toHaveLength(3);
    expect(store.getSnapshot().conversations?.map((c) => c.id)).toEqual([
      "cnv_general",
      "cnv_dm_carol",
    ]);
    expect(store.getSnapshot().conversations?.find((c) => c.id === "cnv_dm_carol")?.unreadCount).toBe(
      2,
    );

    store.dispose();
  });

  it("ignores stale out-of-order fetchConversations responses", async () => {
    const first = createDeferred<{ conversations: ConversationSummary[] }>();
    const second = createDeferred<{ conversations: ConversationSummary[] }>();
    let count = 0;
    const transport = createInMemoryWebTransport({
      fetchConversations: () => {
        count += 1;
        return count === 1 ? first.promise : second.promise;
      },
    });

    const store = createSidebarSyncStore({ transport });
    const secondRefresh = store.refresh();

    const fresh = [channelSummary("cnv_general", "general"), channelSummary("cnv_fresh", "fresh")];
    const stale = [channelSummary("cnv_general", "general"), channelSummary("cnv_stale", "stale")];

    second.resolve({ conversations: fresh });
    await secondRefresh;
    expect(store.getSnapshot().conversations?.map((c) => c.id)).toEqual([
      "cnv_general",
      "cnv_fresh",
    ]);

    // Stale first response settles late and must NOT clobber newer state.
    first.resolve({ conversations: stale });
    await flushMicrotasks();
    expect(store.getSnapshot().conversations?.map((c) => c.id)).toEqual([
      "cnv_general",
      "cnv_fresh",
    ]);

    store.dispose();
  });

  it("folds notification-preference.updated live and during in-flight replay, and recomputes alertUnreadCount across preference and thread read-state updates", async () => {
    const initialDeferred = createDeferred<{ conversations: ConversationSummary[] }>();
    const transport = createInMemoryWebTransport({
      fetchConversations: () => initialDeferred.promise,
    });

    const store = createSidebarSyncStore({ transport });

    // Preference change arrives while initial GET /api/conversations is in flight.
    transport.realtime.emit({
      type: "notification-preference.updated",
      payload: { conversationId: "cnv_general", level: "all" },
    });

    initialDeferred.resolve({
      conversations: [
        channelSummary("cnv_general", "general", {
          notificationPreference: "mentions",
          unreadCount: 2,
          unreadMentionCount: 0,
        }),
        channelSummary("cnv_noisy", "noisy", {
          notificationPreference: "mentions",
          unreadCount: 4,
          unreadMentionCount: 1,
        }),
        dmSummary("cnv_dm_bob", "bob", "2026-12-16T12:00:00.000Z", {
          notificationPreference: "all",
          unreadCount: 1,
          unreadMentionCount: 0,
        }),
      ],
    });
    await flushMicrotasks();

    // Replay applied #general -> "all":
    // #general (all, 2) + #noisy (mentions, 1 mention) + dm_bob (all, 1) = 4
    expect(
      store.getSnapshot().conversations?.find((c) => c.id === "cnv_general")?.notificationPreference,
    ).toBe("all");
    expect(store.getSnapshot().alertUnreadCount).toBe(4);

    // Participated Thread Reply arrives in #noisy (mentions): increments alertUnreadCount by 2.
    transport.realtime.emit({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_noisy",
        conversationReadState: null,
        threadReadState: {
          conversationId: "cnv_noisy",
          rootMessageId: "msg_root_1",
          participant: true,
          readSequence: 1,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 3,
          unreadReplyCount: 2,
          unreadMentionCount: 0,
        },
      },
    });
    expect(store.getSnapshot().alertUnreadCount).toBe(6);

    // Muting #noisy via realtime suppresses both its mention and participated Thread Replies from alertUnreadCount.
    transport.realtime.emit({
      type: "notification-preference.updated",
      payload: { conversationId: "cnv_noisy", level: "muted" },
    });
    expect(
      store.getSnapshot().conversations?.find((c) => c.id === "cnv_noisy")?.notificationPreference,
    ).toBe("muted");
    expect(store.getSnapshot().alertUnreadCount).toBe(3);

    // Local applyNotificationPreference switches #general back to "mentions" immediately.
    store.applyNotificationPreference("cnv_general", "mentions");
    expect(
      store.getSnapshot().conversations?.find((c) => c.id === "cnv_general")?.notificationPreference,
    ).toBe("mentions");
    expect(store.getSnapshot().alertUnreadCount).toBe(1);

    // Reading the DM clears the last alert-eligible unread item to 0.
    store.applyConversationReadState({
      conversationId: "cnv_dm_bob",
      readSequence: 1,
      readRevision: 0,
      markedUnread: false,
      latestSequence: 1,
      unreadCount: 0,
      unreadMentionCount: 0,
    });
    expect(store.getSnapshot().alertUnreadCount).toBe(0);

    store.dispose();
  });

  it("preserves participated Thread unread Replies across reloads and tracks live non-participated Thread Replies in 'all' Conversations", async () => {
    vi.useFakeTimers();

    let serverThreadReplies = 2;
    const transport = createInMemoryWebTransport({
      fetchConversations: async () => ({
        conversations: [
          channelSummary("cnv_mentions", "mentions", {
            notificationPreference: "mentions",
              unreadCount: 3,
            unreadMentionCount: 1,
            unreadThreadReplyCount: serverThreadReplies,
            unreadThreads: [],
          }),
          channelSummary("cnv_all", "all", {
            notificationPreference: "all",
              unreadCount: 0,
            unreadMentionCount: 0,
            unreadThreadReplyCount: 0,
            unreadThreads: [],
          }),
        ],
      }),
    });

    const store = createSidebarSyncStore({
      transport,
      currentUserId: "usr_bob",
      refreshDebounceMs: 20,
    });
    await flushMicrotasks();

    // Reload baseline: #mentions has 1 mention + 2 persisted non-mention participated Thread Replies = 3.
    expect(store.getSnapshot().alertUnreadCount).toBe(3);

    // A 3rd non-mention Reply arrives in that participated Thread -> max(2, 3) = 3 (no double-count!).
    serverThreadReplies = 3;
    transport.realtime.emit({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_mentions",
        conversationReadState: null,
        threadReadState: {
          conversationId: "cnv_mentions",
          rootMessageId: "root_1",
          participant: true,
          readSequence: 1,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 4,
          unreadReplyCount: 3,
          unreadMentionCount: 0,
        },
      },
    });
    expect(store.getSnapshot().alertUnreadCount).toBe(4);
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(store.getSnapshot().alertUnreadCount).toBe(4);

    // Reading the participated Thread clears serverThreadReplies to 0 via the coalesced refresh.
    serverThreadReplies = 0;
    transport.realtime.emit({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_mentions",
        conversationReadState: null,
        threadReadState: {
          conversationId: "cnv_mentions",
          rootMessageId: "root_1",
          participant: true,
          readSequence: 4,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 4,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        },
      },
    });
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    // Only the 1 unreadMentionCount remains.
    expect(store.getSnapshot().alertUnreadCount).toBe(1);

    // Non-participated Reply by another author in an "all" Channel increments alertUnreadCount!
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "reply_all_1",
          conversationId: "cnv_all",
          rootMessageId: "root_unparticipated",
          sequence: 10,
          author: {
            id: "usr_ada",
            handle: "ada",
            displayName: "Ada",
            avatar: { initials: "AD", color: "#0369a1", imageUrl: null },
          },
        }),
      ),
    );
    expect(store.getSnapshot().alertUnreadCount).toBe(2);

    // Own Reply in the "all" Channel NEVER increments alertUnreadCount.
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "reply_own_1",
          conversationId: "cnv_all",
          rootMessageId: "root_other",
          sequence: 11,
          author: {
            id: "usr_bob",
            handle: "bob",
            displayName: "Bob",
            avatar: { initials: "BO", color: "#0369a1", imageUrl: null },
          },
        }),
      ),
    );
    expect(store.getSnapshot().alertUnreadCount).toBe(2);

    // Non-participated Reply in a "mentions" Channel does NOT increment alertUnreadCount.
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "reply_mentions_ignored",
          conversationId: "cnv_mentions",
          rootMessageId: "root_mentions_unparticipated",
          sequence: 12,
        }),
      ),
    );
    expect(store.getSnapshot().alertUnreadCount).toBe(2);

    // A second non-participated Reply in a different Thread in #all increments to 3.
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "reply_all_2",
          conversationId: "cnv_all",
          rootMessageId: "root_unparticipated_2",
          sequence: 13,
        }),
      ),
    );
    expect(store.getSnapshot().alertUnreadCount).toBe(3);

    // If the Thread is actually participated (companion threadReadState arrives right after),
    // it promotes cleanly without double-counting.
    transport.realtime.emit({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_all",
        conversationReadState: null,
        threadReadState: {
          conversationId: "cnv_all",
          rootMessageId: "root_unparticipated_2",
          participant: true,
          readSequence: 5,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 13,
          unreadReplyCount: 1,
          unreadMentionCount: 0,
        },
      },
    });
    expect(store.getSnapshot().alertUnreadCount).toBe(3);

    // Reading the participated Thread clears it (drops from 3 -> 2).
    transport.realtime.emit({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_all",
        conversationReadState: null,
        threadReadState: {
          conversationId: "cnv_all",
          rootMessageId: "root_unparticipated_2",
          participant: true,
          readSequence: 13,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 13,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        },
      },
    });
    expect(store.getSnapshot().alertUnreadCount).toBe(2);

    // Reading the Conversation up to sequence 10 clears the non-participated Reply at seq 10!
    store.applyConversationReadState({
      conversationId: "cnv_all",
      readSequence: 10,
      readRevision: 0,
      markedUnread: false,
      latestSequence: 13,
      unreadCount: 0,
      unreadMentionCount: 0,
    });
    expect(store.getSnapshot().alertUnreadCount).toBe(1);

    // Another live non-participated Reply can also be cleared directly when opening that Thread.
    transport.realtime.emit(
      messageCreatedEvent(
        makeMessage({
          id: "reply_all_3",
          conversationId: "cnv_all",
          rootMessageId: "root_open_me",
          sequence: 14,
        }),
      ),
    );
    expect(store.getSnapshot().alertUnreadCount).toBe(2);
    store.clearLiveThreadReplies("cnv_all", "root_open_me");
    expect(store.getSnapshot().alertUnreadCount).toBe(1);

    store.dispose();
  });
});

describe("a saved list", () => {
  it("shows until the server's list arrives, and says that it is only saved", async () => {
    const list = createDeferred<{ conversations: ConversationSummary[] }>();
    const transport = createInMemoryWebTransport({ fetchConversations: () => list.promise });
    const store = createSidebarSyncStore({
      transport,
      deferConnect: true,
      saved: [channelSummary("cnv_plans", "plans", { unreadCount: 2, notificationPreference: "all" })],
    });
    expect(store.getSnapshot()).toMatchObject({ refreshedAt: null, alertUnreadCount: 2 });
    store.connect();
    expect(store.getSnapshot().conversations?.map(({ id }) => id)).toEqual(["cnv_plans"]);
    const before = Date.now();
    list.resolve({ conversations: [channelSummary("cnv_general", "general")] });
    await flushMicrotasks();
    const { conversations, refreshedAt } = store.getSnapshot();
    expect(conversations?.map(({ id }) => id)).toEqual(["cnv_general"]);
    expect(refreshedAt).toBeLessThanOrEqual(before);
    store.dispose();
  });

  it("keeps the unread Threads current from events, also ones that arrive during a load", async () => {
    const loaded = createDeferred<{ conversations: ConversationSummary[] }>();
    const transport = createInMemoryWebTransport({ fetchConversations: () => loaded.promise });
    const store = createSidebarSyncStore({ transport });
    const emit = (rootMessageId: string, unreadReplyCount: number): void =>
      transport.realtime.emit({
        type: "read-state.updated",
        payload: {
          conversationId: "cnv_general",
          conversationReadState: null,
          threadReadState: {
            conversationId: "cnv_general",
            rootMessageId,
            participant: true,
            readSequence: 1,
            readRevision: 0,
            markedUnread: false,
            latestSequence: 9,
            unreadReplyCount,
            unreadMentionCount: 0,
          },
        },
      });
    const unread = () => store.getSnapshot().conversations?.[0]?.unreadThreads;
    emit("r2", 1);
    loaded.resolve({
      conversations: [channelSummary("cnv_general", "general", { unreadThreads: ["r1"] })],
    });
    await vi.waitFor(() => expect(unread()).toEqual(["r1", "r2"]));
    emit("r1", 0);
    expect(unread()).toEqual(["r2"]);
    store.dispose();
  });
});

describe("marking a Message unread", () => {
  const readState = (overrides: Partial<ConversationReadState>): ConversationReadState => ({
    conversationId: "cnv_general",
    readSequence: 9,
    readRevision: 1,
    markedUnread: false,
    latestSequence: 9,
    unreadCount: 0,
    unreadMentionCount: 0,
    ...overrides,
  });

  async function open() {
    let loads = 0;
    const transport = createInMemoryWebTransport({
      async fetchConversations() {
        loads += 1;
        return { conversations: [channelSummary("cnv_general", "general", { notificationPreference: "all" })] };
      },
    });
    const store = createSidebarSyncStore({ transport });
    await flushMicrotasks();
    return { transport, store, loads: () => loads, general: () => store.getSnapshot().conversations![0]! };
  }

  it("shows at once, in the title's count too, and can be taken back", async () => {
    const { store, general, loads } = await open();
    const marked = { conversationId: "cnv_general", rootMessageId: null, unreadCount: 3, unreadMentionCount: 1 };
    const takeBack = store.showMarkedUnread(marked);
    expect(general()).toMatchObject({ unreadCount: 3, unreadMentionCount: 1 });
    expect(store.getSnapshot().alertUnreadCount).toBe(3);
    takeBack();
    expect(general()).toMatchObject({ unreadCount: 0, unreadMentionCount: 0 });
    expect(store.getSnapshot().alertUnreadCount).toBe(0);

    const takeThreadBack = store.showMarkedUnread({ ...marked, rootMessageId: "r1" });
    expect(general()).toMatchObject({ unreadCount: 0, unreadThreads: ["r1"] });
    takeThreadBack();
    expect(general().unreadThreads).toEqual([]);
    expect(loads()).toBe(1);
    store.dispose();
  });

  it("asks the server when something else changed before it was taken back", async () => {
    const { store, transport, general, loads } = await open();
    const takeBack = store.showMarkedUnread({
      conversationId: "cnv_general",
      rootMessageId: null,
      unreadCount: 3,
      unreadMentionCount: 0,
    });
    transport.realtime.emit(messageCreatedEvent(makeMessage({ sequence: 10 })));
    takeBack();
    await flushMicrotasks();
    expect(loads()).toBe(2);
    expect(general().unreadCount).toBe(0);
    store.dispose();
  });

  it("isn't undone by the late answer to a read from before it", async () => {
    const { store, transport, general } = await open();
    const unread = readState({ readRevision: 2, readSequence: 4, markedUnread: true, unreadCount: 5 });
    transport.realtime.emit({
      type: "read-state.updated",
      payload: { conversationId: "cnv_general", conversationReadState: unread, threadReadState: null },
    });
    store.applyConversationReadState(readState({ readRevision: 1 }));
    expect(general().unreadCount).toBe(5);
    store.applyConversationReadState(readState({ readRevision: 3 }));
    expect(general().unreadCount).toBe(0);
    store.dispose();
  });

  it("doesn't let a late answer put back an older Favorite", async () => {
    const { store, transport } = await open();
    const shown = () =>
      store.getSnapshot().conversations?.find(({ id }) => id === "cnv_general")?.favoritedAt;
    const answer = (favoritedAt: string | null) => ({ conversationId: "cnv_general", favoritedAt });
    type Answer = ReturnType<typeof createDeferred<ReturnType<typeof answer>>>;
    const [added, removed, late, slow] = [1, 2, 3, 4].map(() => createDeferred<ReturnType<typeof answer>>()) as [Answer, Answer, Answer, Answer];

    // Two quick changes, answered in the wrong order.
    const both = [
      store.changeFavorite("cnv_general", () => added.promise),
      store.changeFavorite("cnv_general", () => removed.promise),
    ];
    removed.resolve(answer(null));
    await both[1];
    added.resolve(answer("2026-12-24T00:00:00.000Z"));
    await both[0];
    expect(shown()).toBeNull();

    // The first counts when the second fails.
    const first = store.changeFavorite("cnv_general", () => late.promise);
    await expect(store.changeFavorite("cnv_general", () => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    late.resolve(answer("2026-12-24T00:00:01.000Z"));
    await first;
    expect(shown()).toBe("2026-12-24T00:00:01.000Z");

    // Another device took it off before this answer came.
    const third = store.changeFavorite("cnv_general", () => slow.promise);
    transport.realtime.emit({ type: "favorite.updated", payload: answer(null) });
    slow.resolve(answer("2026-12-24T00:00:01.000Z"));
    await third;
    expect(shown()).toBeNull();
    store.dispose();
  });
});
