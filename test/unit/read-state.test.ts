import { describe, expect, it } from "vitest";

import {
  countUnreadConversationMessages,
  countUnreadThreadReplies,
  formatUnreadBadgeCount,
  formatUnreadMessageCount,
  formatUnreadReplyCount,
  initialReplyParticipantReadSequence,
  initialRootParticipantReadSequence,
  isNewerReadState,
  mentionParticipantReadSequence,
  resolveReadAdvance,
  type ReadableMessage,
} from "../../src/shared/read-state";

function message(overrides: Partial<ReadableMessage> & { sequence: number }): ReadableMessage {
  return {
    authorId: "usr_other",
    rootMessageId: null,
    deletedAt: null,
    ...overrides,
  };
}

const VIEWER = "usr_viewer";
const OTHER = "usr_other";

describe("countUnreadConversationMessages", () => {
  it("counts root Messages after the read position authored by someone else", () => {
    const messages = [
      message({ sequence: 1, authorId: OTHER }),
      message({ sequence: 2, authorId: OTHER }),
      message({ sequence: 3, authorId: VIEWER }),
      message({ sequence: 4, authorId: OTHER }),
    ];
    expect(
      countUnreadConversationMessages(messages, { viewerUserId: VIEWER, readSequence: 0 }),
    ).toBe(3);
    expect(
      countUnreadConversationMessages(messages, { viewerUserId: VIEWER, readSequence: 1 }),
    ).toBe(2);
    expect(
      countUnreadConversationMessages(messages, { viewerUserId: VIEWER, readSequence: 4 }),
    ).toBe(0);
  });

  it("excludes the viewer's own Messages and Tombstones", () => {
    const messages = [
      message({ sequence: 1, authorId: OTHER }),
      message({ sequence: 2, authorId: VIEWER }),
      message({ sequence: 3, authorId: OTHER, deletedAt: "2026-12-16T12:00:00.000Z" }),
      message({ sequence: 4, authorId: OTHER }),
    ];
    expect(
      countUnreadConversationMessages(messages, { viewerUserId: VIEWER, readSequence: 0 }),
    ).toBe(2);
  });

  it("never counts Replies toward Conversation unread", () => {
    const messages = [
      message({ sequence: 1, authorId: OTHER }),
      message({ sequence: 2, authorId: OTHER, rootMessageId: "msg_root" }),
      message({ sequence: 3, authorId: OTHER, rootMessageId: "msg_root" }),
    ];
    expect(
      countUnreadConversationMessages(messages, { viewerUserId: VIEWER, readSequence: 0 }),
    ).toBe(1);
  });

  it("treats messages at or before the read position as read", () => {
    const messages = [
      message({ sequence: 5, authorId: OTHER }),
      message({ sequence: 6, authorId: OTHER }),
    ];
    expect(
      countUnreadConversationMessages(messages, { viewerUserId: VIEWER, readSequence: 5 }),
    ).toBe(1);
    expect(
      countUnreadConversationMessages(messages, { viewerUserId: VIEWER, readSequence: 6 }),
    ).toBe(0);
  });
});

describe("countUnreadThreadReplies", () => {
  it("counts only Replies of that root after the position that someone else authored", () => {
    const messages = [
      message({ sequence: 1, authorId: OTHER, rootMessageId: null }),
      message({ sequence: 2, authorId: OTHER, rootMessageId: "msg_root" }),
      message({ sequence: 3, authorId: VIEWER, rootMessageId: "msg_root" }),
      message({ sequence: 4, authorId: OTHER, rootMessageId: "msg_root" }),
      message({ sequence: 5, authorId: OTHER, rootMessageId: "msg_other_root" }),
    ];
    expect(
      countUnreadThreadReplies(messages, {
        viewerUserId: VIEWER,
        rootMessageId: "msg_root",
        readSequence: 1,
      }),
    ).toBe(2);
    expect(
      countUnreadThreadReplies(messages, {
        viewerUserId: VIEWER,
        rootMessageId: "msg_root",
        readSequence: 2,
      }),
    ).toBe(1);
    expect(
      countUnreadThreadReplies(messages, {
        viewerUserId: VIEWER,
        rootMessageId: "msg_root",
        readSequence: 4,
      }),
    ).toBe(0);
  });

  it("excludes Tombstoned Replies and the viewer's own Replies", () => {
    const messages = [
      message({ sequence: 2, authorId: OTHER, rootMessageId: "msg_root" }),
      message({
        sequence: 3,
        authorId: OTHER,
        rootMessageId: "msg_root",
        deletedAt: "2026-12-16T12:00:00.000Z",
      }),
      message({ sequence: 4, authorId: VIEWER, rootMessageId: "msg_root" }),
      message({ sequence: 5, authorId: OTHER, rootMessageId: "msg_root" }),
    ];
    expect(
      countUnreadThreadReplies(messages, {
        viewerUserId: VIEWER,
        rootMessageId: "msg_root",
        readSequence: 0,
      }),
    ).toBe(2);
  });

  it("returns zero for a root with no unread Replies", () => {
    expect(
      countUnreadThreadReplies([], {
        viewerUserId: VIEWER,
        rootMessageId: "msg_root",
        readSequence: 0,
      }),
    ).toBe(0);
  });
});

describe("resolveReadAdvance", () => {
  it("advances to the requested sequence and reports the change", () => {
    expect(resolveReadAdvance({ current: 0, requested: 4, latest: 10 })).toEqual({
      sequence: 4,
      changed: true,
    });
  });

  it("advances to the newest sequence when no sequence is requested", () => {
    expect(resolveReadAdvance({ current: 2, requested: null, latest: 10 })).toEqual({
      sequence: 10,
      changed: true,
    });
    expect(resolveReadAdvance({ current: 2, requested: undefined, latest: 10 })).toEqual({
      sequence: 10,
      changed: true,
    });
  });

  it("is monotonic: an older or equal submission is a safe no-op", () => {
    expect(resolveReadAdvance({ current: 8, requested: 3, latest: 10 })).toEqual({
      sequence: 8,
      changed: false,
    });
    expect(resolveReadAdvance({ current: 8, requested: 8, latest: 10 })).toEqual({
      sequence: 8,
      changed: false,
    });
  });

  it("caps the result at the newest Message, including the omitted-sequence form", () => {
    expect(resolveReadAdvance({ current: 2, requested: 99, latest: 10 })).toEqual({
      sequence: 10,
      changed: true,
    });
    expect(resolveReadAdvance({ current: 10, requested: 99, latest: 10 })).toEqual({
      sequence: 10,
      changed: false,
    });
    expect(resolveReadAdvance({ current: 0, requested: null, latest: 0 })).toEqual({
      sequence: 0,
      changed: false,
    });
  });

  it("treats a missing position as zero and normalizes malformed inputs defensively", () => {
    expect(resolveReadAdvance({ current: null, requested: 1, latest: 5 })).toEqual({
      sequence: 1,
      changed: true,
    });
    expect(resolveReadAdvance({ current: undefined, requested: 0, latest: 5 })).toEqual({
      sequence: 0,
      changed: false,
    });
    expect(resolveReadAdvance({ current: -3, requested: -1, latest: 5 })).toEqual({
      sequence: 0,
      changed: false,
    });
    expect(resolveReadAdvance({ current: 3, requested: 2.9, latest: 5 })).toEqual({
      sequence: 3,
      changed: false,
    });
    expect(resolveReadAdvance({ current: 3, requested: 2, latest: -4 })).toEqual({
      sequence: 0,
      changed: false,
    });
  });
});

describe("thread participant read initialization", () => {
  it("starts a root author at the root sequence", () => {
    expect(initialRootParticipantReadSequence(1)).toBe(1);
    expect(initialRootParticipantReadSequence(7)).toBe(7);
  });

  it("starts a Reply author at their own Reply sequence", () => {
    expect(initialReplyParticipantReadSequence(3)).toBe(3);
    expect(initialReplyParticipantReadSequence(9)).toBe(9);
  });

  it("starts a mention-created participant immediately before the mentioning Message", () => {
    expect(mentionParticipantReadSequence(1)).toBe(0);
    expect(mentionParticipantReadSequence(6)).toBe(5);
    // Never below zero for defensive callers.
    expect(mentionParticipantReadSequence(0)).toBe(0);
  });
});

describe("isNewerReadState", () => {
  it("accepts the first state and orders by latest sequence then read sequence", () => {
    expect(isNewerReadState(null, { readSequence: 0, latestSequence: 1 })).toBe(true);
    expect(
      isNewerReadState(
        { readSequence: 2, latestSequence: 5 },
        { readSequence: 2, latestSequence: 5 },
      ),
    ).toBe(true);
    expect(
      isNewerReadState(
        { readSequence: 2, latestSequence: 5 },
        { readSequence: 1, latestSequence: 5 },
      ),
    ).toBe(false);
    expect(
      isNewerReadState(
        { readSequence: 2, latestSequence: 5 },
        { readSequence: 3, latestSequence: 5 },
      ),
    ).toBe(true);
    expect(
      isNewerReadState(
        { readSequence: 5, latestSequence: 6 },
        { readSequence: 0, latestSequence: 5 },
      ),
    ).toBe(false);
    expect(
      isNewerReadState(
        { readSequence: 5, latestSequence: 6 },
        { readSequence: 0, latestSequence: 7 },
      ),
    ).toBe(true);
  });

  it("treats a non-participant null read sequence as less read than any read sequence", () => {
    expect(
      isNewerReadState(
        { readSequence: 0, latestSequence: 4 },
        { readSequence: null, latestSequence: 4 },
      ),
    ).toBe(false);
    expect(
      isNewerReadState(
        { readSequence: null, latestSequence: 4 },
        { readSequence: 0, latestSequence: 4 },
      ),
    ).toBe(true);
  });
});

describe("unread label formatting", () => {
  it("formats Thread unread Reply indicators with singular and plural labels", () => {
    expect(formatUnreadReplyCount(0)).toBe("0 unread replies");
    expect(formatUnreadReplyCount(1)).toBe("1 unread reply");
    expect(formatUnreadReplyCount(7)).toBe("7 unread replies");
    expect(formatUnreadReplyCount(-2)).toBe("0 unread replies");
    expect(formatUnreadReplyCount(Number.NaN)).toBe("0 unread replies");
  });

  it("formats sidebar unread message counts and accessible labels", () => {
    expect(formatUnreadMessageCount(1)).toBe("1 unread message");
    expect(formatUnreadMessageCount(4)).toBe("4 unread messages");
    expect(formatUnreadMessageCount(0)).toBe("0 unread messages");
    expect(formatUnreadBadgeCount(1)).toBe("1");
    expect(formatUnreadBadgeCount(42)).toBe("42");
    expect(formatUnreadBadgeCount(99)).toBe("99");
    expect(formatUnreadBadgeCount(100)).toBe("99+");
    expect(formatUnreadBadgeCount(1500)).toBe("99+");
    expect(formatUnreadBadgeCount(-1)).toBe("0");
  });
});
