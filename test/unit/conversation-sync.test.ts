import { describe, expect, it } from "vitest";

import type {
  ConversationReadState,
  ConversationSummary,
  Message,
  MessageAuthor,
  MessageListResponse,
  ThreadReadState,
  ThreadResponse,
  ThreadSummary,
} from "../../src/shared/api";
import type {
  MessageCreatedEvent,
  MessageDeletedEvent,
  MessageUpdatedEvent,
  MessageRefreshedEvent,
  ReadStateUpdatedEvent,
} from "../../src/shared/realtime";
import { createConversationSyncEngine, type MarkedUnread } from "../../src/web/conversation-sync";
import type { LocalEntry } from "../../src/web/timeline-state";
import { ApiRequestError } from "../../src/web/transport";
import {
  createDeferred,
  createInMemoryWebTransport,
  flushMicrotasks,
} from "./in-memory-transport";

const ADA: MessageAuthor = {
  id: "usr_ada",
  handle: "ada",
  displayName: "Ada Lovelace",
  avatar: { initials: "AL", color: "#0369a1", imageUrl: null },
};

const BOB: MessageAuthor = {
  id: "usr_bob",
  handle: "bob",
  displayName: "Bob Builder",
  avatar: { initials: "BB", color: "#0f766e", imageUrl: null },
};

function makeMessagePage(
  messages: Message[],
  options: {
    nextCursor?: string | null;
    hasOlder?: boolean;
    hasNewer?: boolean;
    nextBeforeCursor?: string | null;
    nextAfterCursor?: string | null;
    latestSequence: number;
  },
): MessageListResponse {
  const nextBeforeCursor = options.nextBeforeCursor ?? options.nextCursor ?? null;
  const nextAfterCursor = options.nextAfterCursor ?? null;
  return {
    messages,
    nextCursor: nextBeforeCursor,
    hasOlder: options.hasOlder ?? nextBeforeCursor !== null,
    hasNewer: options.hasNewer ?? nextAfterCursor !== null,
    nextBeforeCursor,
    nextAfterCursor,
    latestSequence: options.latestSequence,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  const isReply = overrides.rootMessageId !== undefined && overrides.rootMessageId !== null;
  return {
    id: "msg_1",
    conversationId: "cnv_general",
    sequence: 1,
    author: ADA,
    body: "Hello world",
    attachments: [],
    mentions: [],
    channelMention: null,
    clientMessageId: "cid_1",
    rootMessageId: null,
    thread: isReply
      ? null
      : { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 },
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

function makeThreadSummary(
  replyCount: number,
  version: number = replyCount,
  lastReplyAuthor: MessageAuthor | null = replyCount > 0 ? BOB : null,
  lastReplyAt: string | null = replyCount > 0 ? "2026-12-16T12:05:00.000Z" : null,
): ThreadSummary {
  return { replyCount, lastReplyAt, lastReplyAuthor, version };
}

function makeThreadReadState(overrides: Partial<ThreadReadState> = {}): ThreadReadState {
  return {
    conversationId: "cnv_general",
    rootMessageId: "msg_root",
    participant: true,
    readSequence: 1,
    readRevision: 0,
    markedUnread: false,
    latestSequence: 1,
    unreadReplyCount: 0,
    unreadMentionCount: 0,
    ...overrides,
  };
}

function messageCreated(
  message: Message,
  rootThread: ThreadSummary | null = null,
): MessageCreatedEvent {
  return {
    type: "message.created",
    payload: {
      conversationId: message.conversationId,
      sequence: message.sequence,
      clientMessageId: message.clientMessageId,
      rootMessageId: message.rootMessageId,
      message,
      rootThread,
    },
  };
}

function messageUpdated(
  message: Message,
  rootThread: ThreadSummary | null = null,
): MessageUpdatedEvent {
  return {
    type: "message.updated",
    payload: {
      conversationId: message.conversationId,
      sequence: message.sequence,
      rootMessageId: message.rootMessageId,
      message,
      rootThread,
    },
  };
}

function messageDeleted(
  message: Message,
  rootThread: ThreadSummary | null = null,
): MessageDeletedEvent {
  return {
    type: "message.deleted",
    payload: {
      conversationId: message.conversationId,
      sequence: message.sequence,
      rootMessageId: message.rootMessageId,
      message,
      rootThread,
    },
  };
}

function reactionUpdated(message: Message): MessageRefreshedEvent {
  return {
    type: "reaction.updated",
    payload: {
      conversationId: message.conversationId,
      messageId: message.id,
      sequence: message.sequence,
      rootMessageId: message.rootMessageId,
      message,
    },
  };
}

function readStateUpdated(
  conversationId: string,
  threadReadState: ThreadReadState | null,
  conversationReadState: ReadStateUpdatedEvent["payload"]["conversationReadState"] = null,
): ReadStateUpdatedEvent {
  return {
    type: "read-state.updated",
    payload: {
      conversationId,
      conversationReadState,
      threadReadState,
    },
  };
}

describe("createConversationSyncEngine", () => {
  it("loads initial messages, paginates older history, and handles 401/403 errors", async () => {
    const msg3 = makeMessage({ id: "msg_3", sequence: 3, body: "third" });
    const msg2 = makeMessage({ id: "msg_2", sequence: 2, body: "second" });
    const msg1 = makeMessage({ id: "msg_1", sequence: 1, body: "first" });

    let signedOut = 0;
    let accessLost = 0;
    const transport = createInMemoryWebTransport({
      fetchMessages: async (_conversationId, options) => {
        if (options?.before === "cursor_2") {
          return makeMessagePage([msg1], { nextCursor: null, latestSequence: 3 });
        }
        return makeMessagePage([msg3, msg2], { nextCursor: "cursor_2", latestSequence: 3 });
      },
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      callbacks: {
        onSignedOut: () => {
          signedOut += 1;
        },
        onAccessLost: () => {
          accessLost += 1;
        },
      },
    });

    expect(engine.getSnapshot().timeline.loading).toBe(true);
    await flushMicrotasks();

    const loaded = engine.getSnapshot().timeline;
    expect(loaded.loading).toBe(false);
    expect(loaded.loaded).toBe(true);
    expect(loaded.older.hasMore).toBe(true);
    expect(loaded.entries.map((e) => (e.kind === "sent" ? e.message.id : e.clientMessageId))).toEqual([
      "msg_2",
      "msg_3",
    ]);
    expect(loaded.newestReadableSequence).toBe(3);

    await engine.loadOlder();
    const afterOlder = engine.getSnapshot().timeline;
    expect(afterOlder.older.hasMore).toBe(false);
    expect(
      afterOlder.entries.map((e) => (e.kind === "sent" ? e.message.id : e.clientMessageId)),
    ).toEqual(["msg_1", "msg_2", "msg_3"]);

    // Access-lost realtime event triggers onAccessLost.
    transport.realtime.emit({
      type: "conversation.updated",
      payload: { conversationId: "cnv_general", conversation: null, removed: true },
    });
    expect(accessLost).toBe(1);

    // 401 on retryLoad triggers onSignedOut.
    transport.handlers.fetchMessages = async () => {
      throw new ApiRequestError(401, "unauthorized", "Session expired.");
    };
    engine.retryLoad();
    await flushMicrotasks();
    expect(signedOut).toBe(1);

    engine.dispose();
    expect(transport.realtime.eventListenerCount()).toBe(0);
    expect(transport.realtime.reconnectListenerCount()).toBe(0);
  });

  it("handles optimistic send, failure recovery, idempotent retry with same clientMessageId, and WS-before-HTTP race", async () => {
    const msg1 = makeMessage({ id: "msg_1", sequence: 1, body: "initial" });
    let refreshCalls = 0;

    const firstAttempt = createDeferred<{ message: Message }>();
    const retryAttempt = createDeferred<{ message: Message }>();
    const raceAttempt = createDeferred<{ message: Message }>();
    let sendCount = 0;

    const transport = createInMemoryWebTransport({
      fetchMessages: async () => makeMessagePage([msg1], { nextCursor: null, latestSequence: 1 }),
      sendMessage: (_conversationId, _input) => {
        sendCount += 1;
        if (sendCount === 1) return firstAttempt.promise;
        if (sendCount === 2) return retryAttempt.promise;
        return raceAttempt.promise;
      },
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      callbacks: {
        onRefreshConversations: async () => {
          refreshCalls += 1;
          return [];
        },
      },
    });
    await flushMicrotasks();

    // 1) Optimistic send appears immediately as pending.
    const sendPromise = engine.send({ body: "Optimistic hello", attachments: [] });
    const pendingSnapshot = engine.getSnapshot().timeline;
    expect(pendingSnapshot.sending).toBe(true);
    const localEntry = pendingSnapshot.entries.find((e): e is LocalEntry => e.kind === "local");
    expect(localEntry).toBeDefined();
    expect(localEntry?.state).toBe("pending");
    expect(localEntry?.body).toBe("Optimistic hello");

    // 2) Network error marks the entry failed with error message.
    firstAttempt.reject(new ApiRequestError(0, "network_error", "Offline"));
    await sendPromise;
    const failedEntry = engine
      .getSnapshot()
      .timeline.entries.find((e): e is LocalEntry => e.kind === "local");
    expect(failedEntry?.state).toBe("failed");
    expect(failedEntry?.error).toBe("Offline");
    expect(engine.getSnapshot().timeline.sending).toBe(false);

    // 3) Retrying reuses the EXACT same clientMessageId and transitions back to pending -> sent.
    const retryPromise = engine.retry(failedEntry!);
    expect(transport.calls.sendMessage).toHaveLength(2);
    expect(transport.calls.sendMessage[1]!.input.clientMessageId).toBe(
      transport.calls.sendMessage[0]!.input.clientMessageId,
    );
    const canonicalMsg2 = makeMessage({
      id: "msg_2",
      sequence: 2,
      body: "Optimistic hello",
      clientMessageId: failedEntry!.clientMessageId,
    });
    retryAttempt.resolve({ message: canonicalMsg2 });
    await retryPromise;

    const afterRetry = engine.getSnapshot().timeline;
    expect(afterRetry.entries.some((e) => e.kind === "local")).toBe(false);
    expect(afterRetry.entries.map((e) => (e.kind === "sent" ? e.message.id : "local"))).toEqual([
      "msg_1",
      "msg_2",
    ]);
    expect(refreshCalls).toBe(1);

    // 4) WS message.created arrives BEFORE HTTP response returns -> zero duplicates.
    const raceSend = engine.send({ body: "Race hello", attachments: [] });
    const raceClientId = transport.calls.sendMessage[2]!.input.clientMessageId;
    const canonicalMsg3 = makeMessage({
      id: "msg_3",
      sequence: 3,
      body: "Race hello",
      clientMessageId: raceClientId,
    });
    transport.realtime.emit(messageCreated(canonicalMsg3));
    expect(
      engine
        .getSnapshot()
        .timeline.entries.map((e) => (e.kind === "sent" ? e.message.id : "local")),
    ).toEqual(["msg_1", "msg_2", "msg_3"]);

    raceAttempt.resolve({ message: canonicalMsg3 });
    await raceSend;
    expect(
      engine
        .getSnapshot()
        .timeline.entries.map((e) => (e.kind === "sent" ? e.message.id : "local")),
    ).toEqual(["msg_1", "msg_2", "msg_3"]);

    engine.dispose();
  });

  it("supports new_dm compose flow creating a DM on first send", async () => {
    const dmConversation: ConversationSummary = {
      id: "cnv_dm_bob",
      kind: "dm",
      channel: null,
      dm: { counterpart: BOB },
      lastActivityAt: "2026-12-16T12:00:00.000Z",
      unreadCount: 0,
      unreadMentionCount: 0,
      unreadThreadReplyCount: 0,
      unreadThreads: [],
      notificationPreference: "all",
      favoritedAt: null,
    };
    const sentMsg = makeMessage({ id: "msg_dm_1", conversationId: "cnv_dm_bob", body: "Hi Bob" });
    const sentCallbacks: Array<{ conversation: ConversationSummary; message: Message }> = [];

    const transport = createInMemoryWebTransport({
      sendDirectMessage: async (_recipientId, input) => ({
        conversation: dmConversation,
        message: { ...sentMsg, clientMessageId: input.clientMessageId },
      }),
    });

    const engine = createConversationSyncEngine({
      target: { kind: "new_dm", recipients: [BOB] },
      currentUser: ADA,
      transport,
      callbacks: {
        onRefreshConversations: async () => [dmConversation],
        onDirectMessageSent: (conversation, message) => {
          sentCallbacks.push({ conversation, message });
        },
      },
    });

    // new_dm starts immediately loaded without fetching messages.
    expect(engine.getSnapshot().timeline.loading).toBe(false);
    expect(engine.getSnapshot().timeline.loaded).toBe(true);
    expect(transport.calls.fetchMessages).toHaveLength(0);

    await engine.send({ body: "Hi Bob" });
    expect(transport.calls.sendDirectMessage).toHaveLength(1);
    expect(transport.calls.sendDirectMessage[0]!.recipientUserIds).toEqual(["usr_bob"]);
    expect(sentCallbacks).toHaveLength(1);
    expect(sentCallbacks[0]!.conversation.id).toBe("cnv_dm_bob");

    engine.dispose();
  });

  it("keeps a failed first Message when the people change, and retries it to the new ones", async () => {
    let refuse = true;
    const transport = createInMemoryWebTransport({
      sendDirectMessage: async (_recipientIds, input) => {
        if (refuse) {
          throw new Error("refused");
        }
        return {
          conversation: { id: "cnv_dm_bob" } as ConversationSummary,
          message: makeMessage({ body: input.body, clientMessageId: input.clientMessageId }),
        };
      },
    });
    const engine = createConversationSyncEngine({
      target: { kind: "new_dm", recipients: [BOB, ADA] },
      currentUser: ADA,
      transport,
      callbacks: {},
    });
    await engine.send({ body: "Hi" });
    const [failed] = engine.getSnapshot().timeline.entries;
    expect(failed).toMatchObject({ kind: "local", state: "failed", body: "Hi" });

    refuse = false;
    engine.setRecipients([BOB]);
    await engine.retry(failed as LocalEntry);
    expect(transport.calls.sendDirectMessage.at(-1)!.recipientUserIds).toEqual(["usr_bob"]);
    expect(engine.getSnapshot().timeline.entries).toMatchObject([{ kind: "sent" }]);
    engine.dispose();
  });

  it("triggers sequence-gap resync on skipped sequences and avoids false gaps across root/reply sequences", async () => {
    const msg1 = makeMessage({ id: "msg_1", sequence: 1, body: "one" });
    const msg2 = makeMessage({ id: "msg_2", sequence: 2, body: "two" });
    const msg4 = makeMessage({ id: "msg_4", sequence: 4, body: "four" });
    const msg5 = makeMessage({ id: "msg_5", sequence: 5, body: "five" });
    const msg6 = makeMessage({ id: "msg_6", sequence: 6, body: "six" });

    let fetchCount = 0;
    const transport = createInMemoryWebTransport({
      fetchMessages: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return makeMessagePage([msg2, msg1], { nextCursor: null, latestSequence: 2 });
        }
        if (fetchCount === 2) {
          // Partial resync snapshot older than already-received live msg_6 -> triggers one follow-up refetch.
          return makeMessagePage([msg5, msg4], { nextCursor: "cursor_3", latestSequence: 5 });
        }
        return makeMessagePage([msg6, msg5, msg4], { nextCursor: "cursor_3", latestSequence: 6 });
      },
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
    });
    await flushMicrotasks();
    expect(transport.calls.fetchMessages).toHaveLength(1);

    // A reply at sequence 3 advances the Conversation frontier contiguously (2 -> 3): NO gap resync!
    const reply3 = makeMessage({
      id: "msg_3",
      sequence: 3,
      rootMessageId: "msg_1",
      body: "reply at 3",
    });
    transport.realtime.emit(messageCreated(reply3, makeThreadSummary(1, 1)));
    await flushMicrotasks();
    expect(transport.calls.fetchMessages).toHaveLength(1);
    const rootAfterReply = engine
      .getSnapshot()
      .timeline.entries.find((e) => e.kind === "sent" && e.message.id === "msg_1");
    expect(rootAfterReply?.kind === "sent" ? rootAfterReply.message.thread?.replyCount : -1).toBe(1);

    // Live root at sequence 6 skips sequences 4 & 5 -> triggers resync + follow-up refetch.
    transport.realtime.emit(messageCreated(msg6));
    await flushMicrotasks();

    expect(transport.calls.fetchMessages).toHaveLength(3);
    const afterResync = engine.getSnapshot().timeline;
    expect(
      afterResync.entries.map((e) => (e.kind === "sent" ? e.message.id : "local")),
    ).toEqual(["msg_4", "msg_5", "msg_6"]);
    expect(afterResync.older.hasMore).toBe(true);

    engine.dispose();
  });

  it("recovers both timeline and open thread state on offline reconnect and refreshes viewer thread indicators", async () => {
    const rootInitial = makeMessage({
      id: "msg_root",
      sequence: 1,
      body: "Root message",
      thread: makeThreadSummary(1, 1),
      threadParticipant: true,
      unreadReplyCount: 1,
    });
    const replyInitial = makeMessage({
      id: "msg_reply_1",
      sequence: 2,
      rootMessageId: "msg_root",
      author: BOB,
      body: "First reply",
    });
    const rootAfterOffline = makeMessage({
      id: "msg_root",
      sequence: 1,
      body: "Root message",
      thread: makeThreadSummary(2, 2),
      threadParticipant: true,
      unreadReplyCount: 2,
    });
    const replyMissed = makeMessage({
      id: "msg_reply_2",
      sequence: 3,
      rootMessageId: "msg_root",
      author: BOB,
      body: "Missed while offline",
    });
    const rootMissed = makeMessage({
      id: "msg_new_root",
      sequence: 4,
      author: BOB,
      body: "New root while offline",
    });

    let timelineFetch = 0;
    let threadFetch = 0;
    const transport = createInMemoryWebTransport({
      fetchMessages: async () => {
        timelineFetch += 1;
        if (timelineFetch === 1) {
          return makeMessagePage([rootInitial], { nextCursor: null, latestSequence: 2 });
        }
        return makeMessagePage([rootMissed, rootAfterOffline], {
          nextCursor: null,
          latestSequence: 4,
        });
      },
      fetchThread: async () => {
        threadFetch += 1;
        if (threadFetch === 1) {
          return {
            root: rootInitial,
            replies: [replyInitial],
            replyCount: 1,
            nextCursor: null,
            latestSequence: 2,
            threadState: makeThreadReadState({
              rootMessageId: "msg_root",
              readSequence: 1,
              readRevision: 0,
              markedUnread: false,
              latestSequence: 2,
              unreadReplyCount: 1,
            }),
          };
        }
        return {
          root: rootAfterOffline,
          replies: [replyMissed, replyInitial],
          replyCount: 2,
          nextCursor: null,
          latestSequence: 4,
          threadState: makeThreadReadState({
            rootMessageId: "msg_root",
            readSequence: 1,
            readRevision: 0,
            markedUnread: false,
            latestSequence: 3,
            unreadReplyCount: 2,
          }),
        };
      },
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      initialThreadRootId: "msg_root",
    });
    await flushMicrotasks();

    // Before disconnect, a live read-state update cleared unread replies to 0.
    transport.realtime.emit(
      readStateUpdated(
        "cnv_general",
        makeThreadReadState({
          rootMessageId: "msg_root",
          readSequence: 2,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 2,
          unreadReplyCount: 0,
        }),
      ),
    );
    const beforeOfflineRoot = engine.getSnapshot().timeline.entries[0];
    expect(
      beforeOfflineRoot?.kind === "sent" ? beforeOfflineRoot.message.unreadReplyCount : -1,
    ).toBe(0);

    // Offline period happens; reconnect fires -> authoritative pages fetched for both timeline and open thread.
    transport.realtime.emitReconnect();
    await flushMicrotasks();

    expect(transport.calls.fetchMessages).toHaveLength(2);
    expect(transport.calls.fetchThread).toHaveLength(2);

    const afterReconnect = engine.getSnapshot();
    expect(
      afterReconnect.timeline.entries.map((e) => (e.kind === "sent" ? e.message.id : "local")),
    ).toEqual(["msg_root", "msg_new_root"]);
    const recoveredRoot = afterReconnect.timeline.entries[0];
    expect(recoveredRoot?.kind === "sent" ? recoveredRoot.message.unreadReplyCount : -1).toBe(2);
    expect(recoveredRoot?.kind === "sent" ? recoveredRoot.message.thread?.replyCount : -1).toBe(2);
    expect(
      afterReconnect.thread?.entries.map((e) => (e.kind === "sent" ? e.message.id : "local")),
    ).toEqual(["msg_reply_1", "msg_reply_2"]);

    engine.dispose();
  });

  it("synchronizes root Messages, Replies, edits, Tombstones, Reactions, and Thread read state directly between Timeline and Thread", async () => {
    const timelineDeferred = createDeferred<MessageListResponse>();

    const rootV0 = makeMessage({
      id: "msg_root",
      sequence: 1,
      body: "Original root",
      thread: makeThreadSummary(0, 0),
      threadParticipant: true,
      unreadReplyCount: 1,
    });
    const rootV1 = {
      ...rootV0,
      thread: makeThreadSummary(1, 1, BOB, "2026-12-16T12:01:00.000Z"),
    };
    const existingReply = makeMessage({
      id: "msg_reply_1",
      sequence: 2,
      rootMessageId: "msg_root",
      author: BOB,
      body: "Bob reply",
    });

    const replySendFail = createDeferred<never>();
    let replyAttempt = 0;

    const transport = createInMemoryWebTransport({
      fetchMessages: () => timelineDeferred.promise,
      fetchThread: async () => ({
        root: rootV1,
        replies: [existingReply],
        replyCount: 1,
        nextCursor: null,
        latestSequence: 2,
        threadState: makeThreadReadState({
          rootMessageId: "msg_root",
          readSequence: 1,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 2,
          unreadReplyCount: 1,
        }),
      }),
      sendReply: async (_convId, _rootId, input) => {
        replyAttempt += 1;
        if (replyAttempt === 1) {
          return replySendFail.promise;
        }
        const reply2 = makeMessage({
          id: "msg_reply_2",
          sequence: 3,
          rootMessageId: "msg_root",
          author: ADA,
          body: input.body,
          clientMessageId: input.clientMessageId,
        });
        return {
          message: reply2,
          thread: makeThreadSummary(2, 2, ADA, "2026-12-16T12:02:00.000Z"),
        };
      },
      editMessage: async (messageId, body) => {
        const edited = {
          ...rootV1,
          id: messageId,
          body,
          editedAt: "2026-12-16T12:03:00.000Z",
          thread: makeThreadSummary(2, 2, ADA, "2026-12-16T12:02:00.000Z"),
        };
        return { message: edited, rootThread: null };
      },
      deleteMessage: async (messageId) => {
        if (messageId === "msg_reply_2") {
          const tombstonedReply = makeMessage({
            id: "msg_reply_2",
            sequence: 3,
            rootMessageId: "msg_root",
            author: ADA,
            body: "",
            deletedAt: "2026-12-16T12:04:00.000Z",
          });
          return {
            message: tombstonedReply,
            rootThread: makeThreadSummary(1, 3, BOB, "2026-12-16T12:01:00.000Z"),
          };
        }
        const tombstonedRoot = {
          ...rootV1,
          body: "",
          deletedAt: "2026-12-16T12:05:00.000Z",
          thread: makeThreadSummary(1, 3, BOB, "2026-12-16T12:01:00.000Z"),
        };
        return { message: tombstonedRoot, rootThread: null };
      },
      addReaction: async (messageId, emoji) => {
        if (messageId === "msg_deleted_target") {
          throw new ApiRequestError(409, "message_deleted", "Message was deleted.");
        }
        return {
          message: {
            ...rootV1,
            id: messageId,
            body: "Edited root",
            editedAt: "2026-12-16T12:03:00.000Z",
            thread: makeThreadSummary(2, 2, ADA, "2026-12-16T12:02:00.000Z"),
            reactions: [{ emoji, count: 1, reactedByMe: true, reactors: [ADA] }],
            reactionsVersion: 1,
          },
        };
      },
      removeReaction: async (messageId) => ({
        message: {
          ...rootV1,
          id: messageId,
          body: "Edited root",
          editedAt: "2026-12-16T12:03:00.000Z",
          thread: makeThreadSummary(2, 2, ADA, "2026-12-16T12:02:00.000Z"),
          reactions: [],
          reactionsVersion: 2,
        },
      }),
      markThreadRead: async () => ({
        threadState: makeThreadReadState({
          rootMessageId: "msg_root",
          readSequence: 3,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 3,
          unreadReplyCount: 0,
        }),
      }),
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      initialThreadRootId: "msg_root",
    });

    // Thread finishes loading BEFORE Timeline finishes loading (out-of-order startup).
    await flushMicrotasks();
    expect(engine.getSnapshot().thread?.root?.thread?.replyCount).toBe(1);

    // Timeline finishes with stale rootV0 (replyCount: 0), yet pendingRootThreads preserves replyCount: 1!
    timelineDeferred.resolve(makeMessagePage([rootV0], { nextCursor: null, latestSequence: 2 }));
    await flushMicrotasks();
    const timelineRootAfterLoad = engine.getSnapshot().timeline.entries[0];
    expect(
      timelineRootAfterLoad?.kind === "sent" ? timelineRootAfterLoad.message.thread?.replyCount : -1,
    ).toBe(1);

    // Sending a Reply fails once, then retry reuses clientMessageId and updates BOTH Thread and Timeline root!
    const failedReplySend = engine.sendReply({ body: "Ada reply" });
    replySendFail.reject(new ApiRequestError(0, "network_error", "Disconnected"));
    await failedReplySend;
    const failedLocalReply = engine
      .getSnapshot()
      .thread?.entries.find((e): e is LocalEntry => e.kind === "local");
    expect(failedLocalReply?.state).toBe("failed");

    await engine.retryReply(failedLocalReply!);
    expect(transport.calls.sendReply[1]!.input.clientMessageId).toBe(
      transport.calls.sendReply[0]!.input.clientMessageId,
    );
    expect(engine.getSnapshot().thread?.root?.thread?.replyCount).toBe(2);
    const rootAfterReplySend = engine.getSnapshot().timeline.entries[0];
    expect(
      rootAfterReplySend?.kind === "sent" ? rootAfterReplySend.message.thread?.replyCount : -1,
    ).toBe(2);

    // Marking Thread read clears unreadReplyCount directly on the Timeline root entry.
    await engine.markThreadRead(3);
    const rootAfterRead = engine.getSnapshot().timeline.entries[0];
    expect(rootAfterRead?.kind === "sent" ? rootAfterRead.message.unreadReplyCount : -1).toBe(0);

    // Editing the root Message syncs BOTH Timeline and Thread root immediately.
    await engine.editMessage("msg_root", "Edited root");
    expect(engine.getSnapshot().thread?.root?.body).toBe("Edited root");
    const rootAfterEdit = engine.getSnapshot().timeline.entries[0];
    expect(rootAfterEdit?.kind === "sent" ? rootAfterEdit.message.body : "").toBe("Edited root");

    // Adding & removing Reactions on the root syncs BOTH Timeline and Thread root.
    await engine.addReaction("msg_root", "👍");
    expect(engine.getSnapshot().thread?.root?.reactions).toHaveLength(1);
    const rootAfterReact = engine.getSnapshot().timeline.entries[0];
    expect(rootAfterReact?.kind === "sent" ? rootAfterReact.message.reactions : []).toHaveLength(1);

    await engine.removeReaction("msg_root", "👍");
    expect(engine.getSnapshot().thread?.root?.reactions).toHaveLength(0);

    // Deleting a Reply Tombstones the Reply and decrements root replyCount in BOTH Thread and Timeline.
    await engine.deleteMessage("msg_reply_2");
    expect(engine.getSnapshot().thread?.root?.thread?.replyCount).toBe(1);
    const rootAfterReplyDelete = engine.getSnapshot().timeline.entries[0];
    expect(
      rootAfterReplyDelete?.kind === "sent" ? rootAfterReplyDelete.message.thread?.replyCount : -1,
    ).toBe(1);

    // Deleting the root Message Tombstones BOTH Timeline and Thread root (blocking new replies).
    await engine.deleteMessage("msg_root");
    expect(engine.getSnapshot().thread?.rootTombstoned).toBe(true);
    const rootAfterDelete = engine.getSnapshot().timeline.entries[0];
    expect(rootAfterDelete?.kind === "sent" ? rootAfterDelete.message.deletedAt : null).not.toBeNull();

    // 409 message_deleted on Reaction triggers resync fetches and rethrows.
    transport.handlers.fetchMessages = async () =>
      makeMessagePage([rootV1], {
        nextCursor: null,
        latestSequence: 3,
      });
    const prevFetchMessages = transport.calls.fetchMessages.length;
    const prevFetchThreads = transport.calls.fetchThread.length;
    await expect(engine.addReaction("msg_deleted_target", "🔥")).rejects.toMatchObject({
      code: "message_deleted",
    });
    await flushMicrotasks();
    expect(transport.calls.fetchMessages.length).toBe(prevFetchMessages + 1);
    expect(transport.calls.fetchThread.length).toBe(prevFetchThreads + 1);

    // Live root update/reaction events when Thread is open also synchronize both views.
    const liveEdited = {
      ...rootV1,
      body: "Live edited",
      editedAt: "2026-12-16T12:06:00.000Z",
    };
    transport.realtime.emit(messageUpdated(liveEdited));
    // Tombstone is terminal: live non-deleted edit must not resurrect the Tombstone!
    expect(engine.getSnapshot().thread?.rootTombstoned).toBe(true);

    // Closing the Thread detaches Thread state cleanly.
    engine.closeThread();
    expect(engine.getSnapshot().thread).toBeNull();

    // Live reaction.updated for an unseen newer root triggers reload.
    const beforeUnseenReact = transport.calls.fetchMessages.length;
    transport.realtime.emit(
      reactionUpdated(makeMessage({ id: "msg_unknown_new", sequence: 4, body: "unseen" })),
    );
    await flushMicrotasks();
    expect(transport.calls.fetchMessages.length).toBe(beforeUnseenReact + 1);

    // Live message.deleted for a root updates timeline even with Thread closed.
    transport.realtime.emit(
      messageDeleted(
        makeMessage({
          id: "msg_root",
          sequence: 1,
          body: "",
          deletedAt: "2026-12-16T12:05:00.000Z",
        }),
      ),
    );
    expect(engine.getSnapshot().timeline.entries[0]?.kind).toBe("sent");

    engine.dispose();
  });

  it("handles Thread older-reply pagination, switching Threads, retryThreadLoad, and StrictMode connect/dispose/connect", async () => {
    const root1 = makeMessage({ id: "msg_root_1", sequence: 1, body: "Root 1" });
    const root2 = makeMessage({ id: "msg_root_2", sequence: 2, body: "Root 2" });
    const r2Older = makeMessage({
      id: "msg_r2_1",
      sequence: 3,
      rootMessageId: "msg_root_2",
      body: "Older reply",
    });
    const r2Newer = makeMessage({
      id: "msg_r2_2",
      sequence: 4,
      rootMessageId: "msg_root_2",
      body: "Newer reply",
    });

    const firstRoot1Deferred = createDeferred<{
      root: Message;
      replies: Message[];
      replyCount: number;
      nextCursor: string | null;
      latestSequence: number;
      threadState: ThreadReadState;
    }>();
    let root2Attempts = 0;

    const transport = createInMemoryWebTransport({
      fetchMessages: async () =>
        makeMessagePage([root2, root1], {
          nextCursor: null,
          latestSequence: 4,
        }),
      fetchThread: async (_convId, rootId, options) => {
        if (rootId === "msg_root_1") {
          return firstRoot1Deferred.promise;
        }
        if (options?.before === "reply_cursor_1") {
          return {
            root: root2,
            replies: [r2Older],
            replyCount: 2,
            nextCursor: null,
            latestSequence: 4,
            threadState: makeThreadReadState({ rootMessageId: "msg_root_2", latestSequence: 4 }),
          };
        }
        root2Attempts += 1;
        if (root2Attempts === 1) {
          throw new ApiRequestError(500, "internal_error", "Temporary failure");
        }
        return {
          root: root2,
          replies: [r2Newer],
          replyCount: 2,
          nextCursor: "reply_cursor_1",
          latestSequence: 4,
          threadState: makeThreadReadState({ rootMessageId: "msg_root_2", latestSequence: 4 }),
        };
      },
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      deferConnect: true,
    });

    // StrictMode mount 1 -> dispose -> mount 2
    engine.connect();
    engine.dispose();
    expect(transport.realtime.eventListenerCount()).toBe(0);
    engine.connect();
    await flushMicrotasks();
    expect(engine.getSnapshot().timeline.loaded).toBe(true);

    // Open root 1 (stays in flight), then immediately switch to root 2 (fails on attempt 1).
    engine.openThread("msg_root_1");
    engine.openThread("msg_root_2");
    await flushMicrotasks();
    expect(engine.getSnapshot().thread?.rootMessageId).toBe("msg_root_2");
    expect(engine.getSnapshot().thread?.loadError).toBe("Temporary failure");

    // Stale root 1 response settling late must not overwrite root 2.
    firstRoot1Deferred.resolve({
      root: root1,
      replies: [],
      replyCount: 0,
      nextCursor: null,
      latestSequence: 4,
      threadState: makeThreadReadState({ rootMessageId: "msg_root_1" }),
    });
    await flushMicrotasks();
    expect(engine.getSnapshot().thread?.rootMessageId).toBe("msg_root_2");

    // Retry root 2 -> loads newer reply with cursor -> loadOlderReplies fetches older reply.
    engine.retryThreadLoad();
    await flushMicrotasks();
    expect(engine.getSnapshot().thread?.loaded).toBe(true);
    expect(engine.getSnapshot().thread?.older.hasMore).toBe(true);
    expect(
      engine
        .getSnapshot()
        .thread?.entries.map((e) => (e.kind === "sent" ? e.message.id : "local")),
    ).toEqual(["msg_r2_2"]);

    await engine.loadOlderReplies();
    expect(engine.getSnapshot().thread?.older.hasMore).toBe(false);
    expect(
      engine
        .getSnapshot()
        .thread?.entries.map((e) => (e.kind === "sent" ? e.message.id : "local")),
    ).toEqual(["msg_r2_1", "msg_r2_2"]);

    engine.dispose();
  });

  it("does not overwrite a newer realtime Conversation read state with a stale markConversationRead HTTP response", async () => {
    const readDeferred = createDeferred<{
      readState: {
        conversationId: string;
        readSequence: number;
        readRevision: number;
        markedUnread: boolean;
        latestSequence: number;
        unreadCount: number;
        unreadMentionCount: number;
      };
    }>();
    const appliedStates: Array<{ unreadCount: number; unreadMentionCount: number }> = [];

    const transport = createInMemoryWebTransport({
      async fetchMessages() {
        return makeMessagePage([makeMessage({ id: "msg_root", sequence: 1 })], {
          nextCursor: null,
          latestSequence: 2,
        });
      },
      markConversationRead() {
        return readDeferred.promise;
      },
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      callbacks: {
        onConversationReadState(state) {
          appliedStates.push({
            unreadCount: state.unreadCount,
            unreadMentionCount: state.unreadMentionCount,
          });
        },
      },
    });
    await flushMicrotasks();

    const markPromise = engine.markConversationRead(1);
    // While the Conversation read HTTP response is still settling, a concurrent
    // Thread read broadcasts the newer Conversation read state (unreadMentionCount: 0).
    transport.realtime.emit({
      type: "read-state.updated",
      payload: {
        conversationId: "cnv_general",
        conversationReadState: {
          conversationId: "cnv_general",
          readSequence: 1,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 2,
          unreadCount: 0,
          unreadMentionCount: 0,
        },
        threadReadState: makeThreadReadState({
          rootMessageId: "msg_root",
          readSequence: 2,
          readRevision: 0,
          markedUnread: false,
          latestSequence: 2,
          unreadReplyCount: 0,
          unreadMentionCount: 0,
        }),
      },
    });

    // Now the earlier HTTP response settles with stale unreadMentionCount: 1.
    readDeferred.resolve({
      readState: {
        conversationId: "cnv_general",
        readSequence: 1,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 2,
        unreadCount: 0,
        unreadMentionCount: 1,
      },
    });
    expect(await markPromise).toBe(1);
    expect(appliedStates).toEqual([]);

    engine.dispose();
  });

  it("loads an anchored window via initialAnchorSequence, suppresses live tail append while applying edits/Tombstones/Reactions/Thread updates, pages both directions, and returns to live tail via jumpToLatest", async () => {
    const msg1 = makeMessage({ id: "msg_1", sequence: 1, body: "one" });
    const msg2 = makeMessage({ id: "msg_2", sequence: 2, body: "two" });
    const msg3 = makeMessage({ id: "msg_3", sequence: 3, body: "three" });
    const msg4 = makeMessage({ id: "msg_4", sequence: 4, body: "four" });
    const msg5 = makeMessage({ id: "msg_5", sequence: 5, body: "five" });
    const msg9 = makeMessage({ id: "msg_9", sequence: 9, body: "nine" });
    const msg10 = makeMessage({ id: "msg_10", sequence: 10, body: "ten" });

    const transport = createInMemoryWebTransport({
      fetchMessages: async (_conversationId, options) => {
        if (options?.around === "3") {
          return makeMessagePage([msg4, msg3, msg2], {
            hasOlder: true,
            hasNewer: true,
            nextBeforeCursor: "2",
            nextAfterCursor: "4",
            latestSequence: 10,
          });
        }
        if (options?.before === "2") {
          return makeMessagePage([msg1], {
            hasOlder: false,
            hasNewer: true,
            nextBeforeCursor: null,
            nextAfterCursor: "1",
            latestSequence: 10,
          });
        }
        if (options?.after === "4") {
          return makeMessagePage([msg5], {
            hasOlder: true,
            hasNewer: true,
            nextBeforeCursor: "5",
            nextAfterCursor: "5",
            latestSequence: 10,
          });
        }
        if (options?.around === "1") {
          return makeMessagePage([msg2, msg1], {
            hasOlder: false,
            hasNewer: true,
            nextBeforeCursor: null,
            nextAfterCursor: "2",
            latestSequence: 11,
          });
        }
        return makeMessagePage([msg10, msg9], {
          hasOlder: true,
          hasNewer: false,
          nextBeforeCursor: "9",
          nextAfterCursor: null,
          latestSequence: 11,
        });
      },
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      initialAnchorSequence: 3,
    });
    await flushMicrotasks();

    expect(transport.calls.fetchMessages).toHaveLength(1);
    expect(transport.calls.fetchMessages[0]?.options?.around).toBe("3");

    const anchored = engine.getSnapshot().timeline;
    expect(anchored.loaded).toBe(true);
    expect(anchored.anchoredSequence).toBe(3);
    expect(anchored.hasNewer).toBe(true);
    expect(anchored.older.hasMore).toBe(true);
    expect(anchored.newer.hasMore).toBe(true);
    expect(anchored.latestSequence).toBe(10);
    expect(anchored.newMessageCount).toBe(0);
    expect(
      anchored.entries.map((e) => (e.kind === "sent" ? e.message.sequence : -1)),
    ).toEqual([2, 3, 4]);

    // Live tail root message.created does NOT append to anchored entries or trigger a gap resync,
    // but DOES advance latestSequence and newMessageCount.
    const liveTail11 = makeMessage({ id: "msg_11", sequence: 11, author: BOB, body: "live 11" });
    transport.realtime.emit(messageCreated(liveTail11));
    await flushMicrotasks();
    expect(transport.calls.fetchMessages).toHaveLength(1);
    const afterTail = engine.getSnapshot().timeline;
    expect(
      afterTail.entries.map((e) => (e.kind === "sent" ? e.message.sequence : -1)),
    ).toEqual([2, 3, 4]);
    expect(afterTail.latestSequence).toBe(11);
    expect(afterTail.newMessageCount).toBe(1);

    // Edits, Reactions, Tombstones, and Thread updates on visible anchored Messages still apply live.
    transport.realtime.emit(
      messageUpdated({ ...msg3, body: "three edited", editedAt: "2026-12-16T12:10:00.000Z" }),
    );
    transport.realtime.emit(
      reactionUpdated({
        ...msg3,
        body: "three edited",
        editedAt: "2026-12-16T12:10:00.000Z",
        reactions: [{ emoji: "🔥", count: 1, reactors: [BOB], reactedByMe: false }],
        reactionsVersion: 1,
      }),
    );
    transport.realtime.emit(
      messageCreated(
        makeMessage({ id: "msg_12_rep", sequence: 12, rootMessageId: "msg_3", author: BOB, body: "reply" }),
        makeThreadSummary(1, 1),
      ),
    );
    transport.realtime.emit(
      messageDeleted({ ...msg4, body: "", deletedAt: "2026-12-16T12:11:00.000Z" }),
    );
    // Off-window edit/reaction should NOT pollute the anchored window or trigger refetch.
    transport.realtime.emit(
      messageUpdated(makeMessage({ id: "msg_99", sequence: 99, body: "off window" })),
    );
    transport.realtime.emit(
      reactionUpdated(makeMessage({ id: "msg_100", sequence: 100, body: "off window react" })),
    );
    await flushMicrotasks();

    expect(transport.calls.fetchMessages).toHaveLength(1);
    const afterMutations = engine.getSnapshot().timeline;
    expect(afterMutations.entries).toHaveLength(3);
    const entry3 = afterMutations.entries[1];
    expect(entry3?.kind === "sent" ? entry3.message.body : "").toBe("three edited");
    expect(entry3?.kind === "sent" ? entry3.message.reactions : []).toHaveLength(1);
    expect(entry3?.kind === "sent" ? entry3.message.thread?.replyCount : -1).toBe(1);
    const entry4 = afterMutations.entries[2];
    expect(entry4?.kind === "sent" ? entry4.message.deletedAt : null).not.toBeNull();
    // Reply does not increment root newMessageCount.
    expect(afterMutations.newMessageCount).toBe(1);

    // Reconnect while anchored does NOT yank to latest.
    transport.realtime.emitReconnect();
    await flushMicrotasks();
    expect(transport.calls.fetchMessages).toHaveLength(1);

    // Bidirectional paging: loadOlder + loadNewer.
    await engine.loadOlder();
    await engine.loadNewer();
    const afterPaging = engine.getSnapshot().timeline;
    expect(
      afterPaging.entries.map((e) => (e.kind === "sent" ? e.message.sequence : -1)),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(afterPaging.older.hasMore).toBe(false);
    expect(afterPaging.newer.hasMore).toBe(true);
    expect(afterPaging.hasNewer).toBe(true);

    // jumpToLatest returns to live tail mode and resumes appending live message.created events.
    await engine.jumpToLatest();
    const atLatest = engine.getSnapshot().timeline;
    expect(atLatest.hasNewer).toBe(false);
    expect(atLatest.anchoredSequence).toBeNull();
    expect(atLatest.newMessageCount).toBe(0);
    expect(
      atLatest.entries.map((e) => (e.kind === "sent" ? e.message.sequence : -1)),
    ).toEqual([9, 10]);

    const live12 = makeMessage({ id: "msg_12", sequence: 12, author: BOB, body: "back in live" });
    transport.realtime.emit(messageCreated(live12));
    await flushMicrotasks();
    expect(
      engine.getSnapshot().timeline.entries.map((e) => (e.kind === "sent" ? e.message.sequence : -1)),
    ).toEqual([9, 10, 12]);

    // jumpToSequence jumps back into an older anchored window.
    await engine.jumpToSequence(1);
    const jumpedAgain = engine.getSnapshot().timeline;
    expect(jumpedAgain.anchoredSequence).toBe(1);
    expect(jumpedAgain.hasNewer).toBe(true);
    expect(
      jumpedAgain.entries.map((e) => (e.kind === "sent" ? e.message.sequence : -1)),
    ).toEqual([1, 2]);

    engine.dispose();
  });

  it("exits anchored mode automatically when loadNewer reaches the live tail", async () => {
    const msg1 = makeMessage({ id: "msg_1", sequence: 1, body: "one" });
    const msg2 = makeMessage({ id: "msg_2", sequence: 2, body: "two" });
    const msg3 = makeMessage({ id: "msg_3", sequence: 3, body: "three" });

    const transport = createInMemoryWebTransport({
      fetchMessages: async (_conversationId, options) => {
        if (options?.around === "1") {
          return makeMessagePage([msg2, msg1], {
            hasOlder: false,
            hasNewer: true,
            nextBeforeCursor: null,
            nextAfterCursor: "2",
            latestSequence: 3,
          });
        }
        if (options?.after === "2") {
          return makeMessagePage([msg3], {
            hasOlder: true,
            hasNewer: false,
            nextBeforeCursor: "3",
            nextAfterCursor: null,
            latestSequence: 3,
          });
        }
        return makeMessagePage([msg3, msg2, msg1], { nextCursor: null, latestSequence: 3 });
      },
    });

    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      initialAnchorSequence: 1,
    });
    await flushMicrotasks();

    expect(engine.getSnapshot().timeline.hasNewer).toBe(true);
    await engine.loadNewer();
    const atTail = engine.getSnapshot().timeline;
    expect(atTail.hasNewer).toBe(false);
    expect(atTail.newer.hasMore).toBe(false);
    expect(atTail.newMessageCount).toBe(0);
    expect(
      atTail.entries.map((e) => (e.kind === "sent" ? e.message.sequence : -1)),
    ).toEqual([1, 2, 3]);

    // Live events now append normally again.
    transport.realtime.emit(
      messageCreated(makeMessage({ id: "msg_4", sequence: 4, author: BOB, body: "four" })),
    );
    await flushMicrotasks();
    expect(
      engine.getSnapshot().timeline.entries.map((e) => (e.kind === "sent" ? e.message.sequence : -1)),
    ).toEqual([1, 2, 3, 4]);

    engine.dispose();
  });
});

describe("marking a Message unread", () => {
  const readState = (overrides: Partial<ConversationReadState>): ConversationReadState => ({
    conversationId: "cnv_general",
    readSequence: 3,
    readRevision: 1,
    markedUnread: false,
    latestSequence: 3,
    unreadCount: 0,
    unreadMentionCount: 0,
    ...overrides,
  });
  const MARKED = readState({ readSequence: 1, readRevision: 2, markedUnread: true, unreadCount: 2 });
  const messages = [
    makeMessage({ id: "m1", sequence: 1, author: BOB }),
    makeMessage({ id: "m2", sequence: 2, author: BOB, mentions: [ADA] }),
    makeMessage({ id: "m3", sequence: 3, author: BOB }),
  ];
  const reply = makeMessage({ id: "t2", sequence: 5, rootMessageId: "m1", author: BOB });

  /** Ada in #general, all read, with what the engine told the sidebar and asked the server. */
  async function open(unread: () => Promise<{ readState: ConversationReadState }>) {
    const shown: MarkedUnread[] = [];
    let takenBack = 0;
    const reads: Array<number | null | undefined> = [];
    const transport = createInMemoryWebTransport({
      fetchMessages: async () => makeMessagePage(messages, { latestSequence: 3 }),
      markConversationRead: async (_id, input) => {
        reads.push(input?.seenRevision);
        return { readState: readState({ readRevision: reads.length === 1 ? 1 : 3 }) };
      },
      markConversationUnread: unread,
      markThreadUnread: async () => ({
        threadState: makeThreadReadState({
          rootMessageId: "m1",
          readSequence: 4,
          readRevision: 1,
          markedUnread: true,
          latestSequence: 5,
          unreadReplyCount: 1,
        }),
      }),
      fetchThread: async (): Promise<ThreadResponse> => ({
        root: messages[0]!,
        replies: [reply],
        nextCursor: null,
        replyCount: 1,
        latestSequence: 5,
        threadState: makeThreadReadState({ rootMessageId: "m1", readSequence: 5, latestSequence: 5 }),
      }),
      sendMessage: async (_id, input) => ({
        message: makeMessage({ id: "m4", sequence: 4, clientMessageId: input.clientMessageId }),
      }),
    });
    const engine = createConversationSyncEngine({
      target: { kind: "conversation", conversationId: "cnv_general" },
      currentUser: ADA,
      transport,
      callbacks: {
        onMarkedUnread(marked) {
          shown.push(marked);
          return () => {
            takenBack += 1;
          };
        },
      },
    });
    await flushMicrotasks();
    await engine.markConversationRead(3);
    return {
      engine,
      transport,
      shown,
      reads,
      takenBack: () => takenBack,
      reading: () => engine.getSnapshot().timeline.reading,
    };
  }

  it("shows before the server answers, and holds the view until it is opened again", async () => {
    const answer = createDeferred<{ readState: ConversationReadState }>();
    const { engine, shown, reads, reading } = await open(() => answer.promise);
    const done = engine.markUnread("m2");
    expect(shown).toEqual([
      { conversationId: "cnv_general", rootMessageId: null, unreadCount: 2, unreadMentionCount: 1 },
    ]);
    expect(reading()).toMatchObject({ held: true, newAfter: 1 });
    answer.resolve({ readState: MARKED });
    await done;
    expect(reading()).toMatchObject({ held: true, marking: false, revision: 2, newAfter: 1 });

    engine.openAgain();
    expect(reading()).toMatchObject({ held: false, newAfter: 1 });
    await engine.markConversationRead(3);
    expect(reads).toEqual([null, 2]);
    expect(reading()).toMatchObject({ readSequence: 3, newAfter: 1 });
    engine.dispose();
  });

  it("puts everything back when the server refuses, and says why", async () => {
    const { engine, takenBack, reading } = await open(async () => {
      throw new ApiRequestError(409, "message_deleted", "Deleted Messages cannot be marked as unread.");
    });
    await expect(engine.markUnread("m2")).rejects.toThrow("Deleted Messages");
    expect(takenBack()).toBe(1);
    expect(reading()).toMatchObject({ held: false, newAfter: null, readSequence: 3 });
    engine.dispose();
  });

  it("is held when another tab does it, also when a new Message arrives", async () => {
    const { engine, transport, reading } = await open(async () => ({ readState: MARKED }));
    transport.realtime.emit({
      type: "read-state.updated",
      payload: { conversationId: "cnv_general", conversationReadState: MARKED, threadReadState: null },
    });
    transport.realtime.emit(messageCreated(makeMessage({ id: "m4", sequence: 4, author: BOB, clientMessageId: "c4" })));
    expect(reading()).toMatchObject({ held: true, newAfter: 1 });
    engine.dispose();
  });

  it("ends when the Member sends something", async () => {
    const { engine, reading } = await open(async () => ({ readState: MARKED }));
    await engine.markUnread("m2");
    await engine.send({ body: "Seen", attachmentIds: [], attachments: [] } as never);
    expect(reading()).toMatchObject({ held: false, newAfter: null });
    engine.dispose();
  });

  it("marks a Reply in the open Thread, and leaves the Conversation alone", async () => {
    const { engine, shown, reading } = await open(async () => ({ readState: MARKED }));
    engine.openThread("m1");
    await flushMicrotasks();
    await engine.markUnread("t2");
    expect(shown).toEqual([
      { conversationId: "cnv_general", rootMessageId: "m1", unreadCount: 1, unreadMentionCount: 0 },
    ]);
    expect(engine.getSnapshot().thread!.reading).toMatchObject({ held: true, newAfter: 4 });
    const root = engine.getSnapshot().timeline.entries[0]!;
    expect(root.kind === "sent" && root.message.unreadReplyCount).toBe(1);
    expect(reading().held).toBe(false);
    engine.closeThread();
    engine.openThread("m1");
    expect(engine.getSnapshot().thread!.reading.held).toBe(false);
    engine.dispose();
  });
});
