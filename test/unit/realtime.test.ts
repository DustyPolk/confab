import { describe, expect, it } from "vitest";

import type { ConversationSummary, Message, ThreadSummary } from "../../src/shared/api";
import {
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_JITTER_RATIO,
  RECONNECT_MAX_DELAY_MS,
  REALTIME_CLOSE_CODES,
  REALTIME_CLOSE_REASONS,
  REALTIME_PATH,
  buildConversationRemovedEvent,
  buildConversationUpdatedEvent,
  buildMessageCreatedEvent,
  buildRealtimeUrl,
  buildSessionRevokedEvent,
  computeReconnectDelay,
  isWebSocketUpgradeRequest,
  parseRealtimeEvent,
  parseRealtimeEventJson,
} from "../../src/shared/realtime";
import {
  buildSocketTags,
  parseSocketTags,
  sessionSocketTag,
  userSocketTag,
} from "../../src/worker/realtime/socket-tags";

const EMPTY_THREAD: ThreadSummary = { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null };

function sampleMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_abc",
    conversationId: "cnv_room",
    sequence: 4,
    author: {
      id: "usr_ada",
      handle: "ada",
      displayName: "Ada Lovelace",
      avatar: { initials: "AL", color: "#0369a1" },
    },
    body: "Hello world",
    clientMessageId: "client-key-1",
    rootMessageId: null,
    thread: EMPTY_THREAD,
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
  avatar: { initials: "BR", color: "#0f766e" },
};

function sampleReply(overrides: Partial<Message> = {}): Message {
  return sampleMessage({
    id: "msg_reply",
    rootMessageId: "msg_root",
    thread: null,
    sequence: 5,
    ...overrides,
  });
}

function sampleRootThread(): ThreadSummary {
  return {
    replyCount: 1,
    lastReplyAt: "2026-12-16T12:00:05.000Z",
    lastReplyAuthor: REPLY_AUTHOR,
  };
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
        avatar: { initials: "BO", color: "#0369a1" },
      },
    },
    lastActivityAt: "2026-12-16T12:00:00.000Z",
    unreadCount: 0,
    unreadMentionCount: 0,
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
    },
    dm: null,
    lastActivityAt: null,
    unreadCount: 0,
    unreadMentionCount: 0,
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
});

describe("parseRealtimeEvent", () => {
  it("round-trips every known event through JSON", () => {
    const messageEvent = buildMessageCreatedEvent(sampleMessage());
    const replyEvent = buildMessageCreatedEvent(sampleReply(), sampleRootThread());
    const summaryEvent = buildConversationUpdatedEvent(sampleChannelSummary());
    const removedEvent = buildConversationRemovedEvent("cnv_chan");
    const revokedEvent = buildSessionRevokedEvent("session_revoked");

    for (const event of [messageEvent, replyEvent, summaryEvent, removedEvent, revokedEvent]) {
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

describe("socket tags", () => {
  it("round-trips User and session identity through hibernatable socket tags", () => {
    const identity = { userId: "usr_abc-123", sessionId: "ses_xyz_789" };
    const tags = buildSocketTags(identity);
    expect(tags).toEqual([userSocketTag(identity.userId), sessionSocketTag(identity.sessionId)]);
    expect(parseSocketTags(tags)).toEqual(identity);
    expect(parseSocketTags(["unrelated", ...tags])).toEqual(identity);
    expect(parseSocketTags([...tags].reverse())).toEqual(identity);
  });

  it("rejects missing, empty, duplicate, or malformed identity tags", () => {
    expect(parseSocketTags([])).toBeNull();
    expect(parseSocketTags(["user:usr_abc"])).toBeNull();
    expect(parseSocketTags(["session:ses_abc"])).toBeNull();
    expect(parseSocketTags(["user:", "session:ses_abc"])).toBeNull();
    expect(parseSocketTags(["user:usr_abc", "session:"])).toBeNull();
    expect(parseSocketTags(["user:usr_a", "user:usr_b", "session:ses_abc"])).toBeNull();
    expect(parseSocketTags(["user:usr_abc", "session:ses_a", "session:ses_b"])).toBeNull();
    expect(parseSocketTags(["user", "session:ses_abc"])).toBeNull();
  });
});
