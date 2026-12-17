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
  formatUnreadMentionCount,
  isMentionUnread,
} from "../../src/shared/read-state";

const MENTIONED_AT = "2026-12-16T12:34:56.789Z";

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
    expect(
      isMentionUnread({
        sequence: 4,
        rootMessageId: null,
        deletedAt: null,
        conversationReadSequence: 3,
        threadReadSequence: 99,
      }),
    ).toBe(true);
    expect(
      isMentionUnread({
        sequence: 4,
        rootMessageId: null,
        deletedAt: null,
        conversationReadSequence: 4,
        threadReadSequence: 0,
      }),
    ).toBe(false);
  });

  it("derives Reply Mentions from the Thread participant read position and never from Conversation reads", () => {
    expect(
      isMentionUnread({
        sequence: 7,
        rootMessageId: "msg_root",
        deletedAt: null,
        conversationReadSequence: 100,
        threadReadSequence: 6,
      }),
    ).toBe(true);
    expect(
      isMentionUnread({
        sequence: 7,
        rootMessageId: "msg_root",
        deletedAt: null,
        conversationReadSequence: 0,
        threadReadSequence: 7,
      }),
    ).toBe(false);
    // A missing Thread read position (non-participant invariant breach) keeps
    // the Reply Mention unread instead of silently hiding it.
    expect(
      isMentionUnread({
        sequence: 7,
        rootMessageId: "msg_root",
        deletedAt: null,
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
});

describe("unread mention label formatting", () => {
  it("formats singular and plural labels", () => {
    expect(formatUnreadMentionCount(0)).toBe("0 unread mentions");
    expect(formatUnreadMentionCount(1)).toBe("1 unread mention");
    expect(formatUnreadMentionCount(3)).toBe("3 unread mentions");
    expect(formatUnreadMentionCount(Number.NaN)).toBe("0 unread mentions");
  });
});
