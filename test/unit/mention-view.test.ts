import { describe, expect, it } from "vitest";

import {
  MENTION_PAGE_DEFAULT_LIMIT,
  MENTION_PAGE_MAX_LIMIT,
  MENTION_ROOT_EXCERPT_LENGTH,
  formatMentionCursor,
  mentionRootExcerpt,
  parseMentionCursor,
  parseMentionPageQuery,
} from "../../src/shared/mentions";
import {
  countUnreadConversationMentionsForViewer,
  countUnreadThreadMentionsForViewer,
  formatUnreadMentionCount,
  isMentionUnread,
  type MentionReadableMessage,
} from "../../src/shared/read-state";

const MENTIONED_AT = "2026-12-16T12:34:56.789Z";

function mentionMessage(
  overrides: Partial<MentionReadableMessage> & { messageId: string; sequence: number },
): MentionReadableMessage {
  return {
    rootMessageId: null,
    deletedAt: null,
    ...overrides,
  };
}

describe("mention cursor helpers", () => {
  it("round-trips a mention ordering key through an opaque cursor", () => {
    const cursor = formatMentionCursor({ mentionedAt: MENTIONED_AT, messageId: "msg_abc123" });
    expect(cursor).not.toContain(" ");
    expect(parseMentionCursor(cursor)).toEqual({
      mentionedAt: MENTIONED_AT,
      messageId: "msg_abc123",
    });
  });

  it("rejects malformed, empty, and ambiguous cursors", () => {
    for (const raw of [
      "",
      "no-separator",
      `${MENTIONED_AT}|`,
      `|msg_abc`,
      `${MENTIONED_AT}|msg_abc|extra`,
      "not-a-date|msg_abc",
      `${MENTIONED_AT}|msg with spaces`,
    ]) {
      expect(parseMentionCursor(raw), raw).toBeNull();
    }
  });

  it("refuses to format an invalid ordering key", () => {
    expect(() => formatMentionCursor({ mentionedAt: "", messageId: "msg_abc" })).toThrow(RangeError);
    expect(() => formatMentionCursor({ mentionedAt: MENTIONED_AT, messageId: "" })).toThrow(
      RangeError,
    );
    expect(() => formatMentionCursor({ mentionedAt: "nope", messageId: "msg_abc" })).toThrow(
      RangeError,
    );
    expect(() =>
      formatMentionCursor({ mentionedAt: MENTIONED_AT, messageId: "msg_|bad" }),
    ).toThrow(RangeError);
  });
});

describe("parseMentionPageQuery", () => {
  it("defaults to 50 items and a null cursor", () => {
    expect(parseMentionPageQuery({})).toEqual({
      ok: true,
      values: { before: null, limit: MENTION_PAGE_DEFAULT_LIMIT },
    });
    expect(MENTION_PAGE_DEFAULT_LIMIT).toBe(50);
  });

  it("parses a cursor and caps the limit at 100", () => {
    const cursor = formatMentionCursor({ mentionedAt: MENTIONED_AT, messageId: "msg_abc" });
    expect(parseMentionPageQuery({ before: cursor, limit: "10" })).toEqual({
      ok: true,
      values: { before: { mentionedAt: MENTIONED_AT, messageId: "msg_abc" }, limit: 10 },
    });
    expect(parseMentionPageQuery({ limit: "100" })).toEqual({
      ok: true,
      values: { before: null, limit: 100 },
    });
    expect(parseMentionPageQuery({ limit: "1000" })).toEqual({
      ok: true,
      values: { before: null, limit: MENTION_PAGE_MAX_LIMIT },
    });
    expect(MENTION_PAGE_MAX_LIMIT).toBe(100);
  });

  it("reports field errors for malformed cursors and limits", () => {
    for (const limit of ["0", "-1", "1.5", "abc", ""]) {
      const result = parseMentionPageQuery({ limit });
      expect(result.ok, limit).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["limit"]);
      }
    }
    for (const before of ["bad", "", `${MENTIONED_AT}|`]) {
      const result = parseMentionPageQuery({ before });
      expect(result.ok, before).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["before"]);
      }
    }
  });
});

describe("mentionRootExcerpt", () => {
  it("normalizes whitespace and returns an empty excerpt for an empty body", () => {
    expect(mentionRootExcerpt("")).toBe("");
    expect(mentionRootExcerpt("  \n\t ")).toBe("");
    expect(mentionRootExcerpt("  First\n\nsecond\tline  ")).toBe("First second line");
  });

  it("truncates long bodies by Unicode code point and appends an ellipsis", () => {
    expect(MENTION_ROOT_EXCERPT_LENGTH).toBeGreaterThan(0);
    const short = "x".repeat(MENTION_ROOT_EXCERPT_LENGTH);
    expect(mentionRootExcerpt(short)).toBe(short);
    const long = "y".repeat(MENTION_ROOT_EXCERPT_LENGTH + 5);
    expect(mentionRootExcerpt(long)).toBe(`${"y".repeat(MENTION_ROOT_EXCERPT_LENGTH)}…`);
    // Emoji are two UTF-16 code units but one code point each.
    const emoji = "😀".repeat(MENTION_ROOT_EXCERPT_LENGTH + 2);
    const excerpt = mentionRootExcerpt(emoji);
    expect(Array.from(excerpt)).toHaveLength(MENTION_ROOT_EXCERPT_LENGTH + 1);
    expect(excerpt.endsWith("…")).toBe(true);
  });
});

describe("mention unread derivation", () => {
  it("derives root Mentions from the Conversation read position and never from Thread reads", () => {
    const root = mentionMessage({ messageId: "msg_root", sequence: 4 });
    expect(
      isMentionUnread({
        ...root,
        conversationReadSequence: 3,
        threadReadSequence: 99,
      }),
    ).toBe(true);
    expect(
      isMentionUnread({
        ...root,
        conversationReadSequence: 4,
        threadReadSequence: 0,
      }),
    ).toBe(false);
  });

  it("derives Reply Mentions from the Thread participant read position and never from Conversation reads", () => {
    const reply = mentionMessage({
      messageId: "msg_reply",
      sequence: 7,
      rootMessageId: "msg_root",
    });
    expect(
      isMentionUnread({
        ...reply,
        conversationReadSequence: 100,
        threadReadSequence: 6,
      }),
    ).toBe(true);
    expect(
      isMentionUnread({
        ...reply,
        conversationReadSequence: 0,
        threadReadSequence: 7,
      }),
    ).toBe(false);
    // A missing Thread read position (non-participant invariant breach) keeps
    // the Reply Mention unread instead of silently hiding it.
    expect(
      isMentionUnread({
        ...reply,
        conversationReadSequence: 100,
        threadReadSequence: null,
      }),
    ).toBe(true);
  });

  it("treats Tombstoned Messages as read and ignores authorship", () => {
    expect(
      isMentionUnread({
        sequence: 9,
        rootMessageId: null,
        deletedAt: "2026-12-16T12:00:00.000Z",
        conversationReadSequence: 0,
        threadReadSequence: null,
      }),
    ).toBe(false);
    // Self-mentions follow the same position rules as any other Mention.
    expect(
      isMentionUnread({
        sequence: 2,
        rootMessageId: null,
        deletedAt: null,
        conversationReadSequence: 1,
        threadReadSequence: null,
      }),
    ).toBe(true);
  });

  it("counts unread Conversation Mentions across root and Reply Messages, excluding Tombstones", () => {
    const messages = [
      mentionMessage({ messageId: "msg_root_unread", sequence: 2 }),
      mentionMessage({ messageId: "msg_root_read", sequence: 1 }),
      mentionMessage({ messageId: "msg_root_latest", sequence: 5 }),
      mentionMessage({ messageId: "msg_reply_unread", sequence: 6, rootMessageId: "msg_root_one" }),
      mentionMessage({ messageId: "msg_reply_read", sequence: 3, rootMessageId: "msg_root_two" }),
      mentionMessage({ messageId: "msg_reply_no_thread", sequence: 8, rootMessageId: "msg_root_three" }),
      mentionMessage({
        messageId: "msg_tomb",
        sequence: 7,
        deletedAt: "2026-12-16T12:00:00.000Z",
      }),
    ];
    const count = countUnreadConversationMentionsForViewer(messages, {
      conversationReadSequence: 1,
      threadReadSequences: {
        msg_root_one: 5,
        msg_root_two: 3,
        // msg_root_three has no participation -> unread fallback.
      },
    });
    // Root seq 2 and 5, Reply seq 6 > thread position 5, and Reply seq 8 with
    // no Thread participation (counted as position 0); Tombstone excluded.
    expect(count).toBe(4);
  });

  it("counts unread Reply Mentions within one Thread", () => {
    const messages = [
      mentionMessage({ messageId: "msg_root", sequence: 1 }),
      mentionMessage({ messageId: "msg_r2", sequence: 2, rootMessageId: "msg_root" }),
      mentionMessage({ messageId: "msg_r3", sequence: 3, rootMessageId: "msg_root" }),
      mentionMessage({ messageId: "msg_other", sequence: 4, rootMessageId: "msg_other_root" }),
      mentionMessage({
        messageId: "msg_r5",
        sequence: 5,
        rootMessageId: "msg_root",
        deletedAt: "2026-12-16T12:00:00.000Z",
      }),
    ];
    expect(
      countUnreadThreadMentionsForViewer(messages, {
        rootMessageId: "msg_root",
        threadReadSequence: 2,
      }),
    ).toBe(1);
    expect(
      countUnreadThreadMentionsForViewer(messages, {
        rootMessageId: "msg_root",
        threadReadSequence: 5,
      }),
    ).toBe(0);
  });
});

describe("unread mention label formatting", () => {
  it("formats singular and plural labels", () => {
    expect(formatUnreadMentionCount(0)).toBe("0 unread mentions");
    expect(formatUnreadMentionCount(1)).toBe("1 unread mention");
    expect(formatUnreadMentionCount(3)).toBe("3 unread mentions");
    expect(formatUnreadMentionCount(Number.NaN)).toBe("0 unread mentions");
  });
});
