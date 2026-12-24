import { describe, expect, it } from "vitest";

import type { Message } from "../../src/shared/api";
import {
  applyMarkdownFormat,
  continueList,
  insertMentionTrigger,
} from "../../src/web/composer-formatting";
import {
  formatDateDividerLabel,
  groupTimelineEntries,
} from "../../src/web/message-grouping";
import { sentEntry } from "../../src/web/timeline-state";

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: overrides.id ?? "msg-1",
    conversationId: "conv-1",
    rootMessageId: null,
    clientMessageId: overrides.clientMessageId ?? "client-1",
    sequence: overrides.sequence ?? 1,
    reactionsVersion: overrides.reactionsVersion ?? 0,
    linkPreview: overrides.linkPreview ?? null,
    linkPreviewVersion: overrides.linkPreviewVersion ?? 0,
    author: overrides.author ?? {
      id: "user-1",
      handle: "ada",
      displayName: "Ada Lovelace",
      avatar: { initials: "AL", color: "#1264a3", imageUrl: null },
    },
    body: overrides.body ?? "Hello",
    createdAt: overrides.createdAt ?? "2026-05-12T15:00:00.000Z",
    editedAt: overrides.editedAt ?? null,
    deletedAt: overrides.deletedAt ?? null,
    attachments: overrides.attachments ?? [],
    mentions: overrides.mentions ?? [],
    channelMention: null,
    reactions: overrides.reactions ?? [],
    thread: overrides.thread ?? null,
    threadParticipant: overrides.threadParticipant ?? false,
    unreadReplyCount: overrides.unreadReplyCount ?? 0,
  };
}

describe("groupTimelineEntries", () => {
  it("groups consecutive same-author messages within 5 minutes and splits after 5 minutes", () => {
    const now = new Date("2026-05-12T18:00:00.000Z");
    const entries = [
      sentEntry(makeMessage({ id: "m1", sequence: 1, createdAt: "2026-05-12T15:00:00.000Z" })),
      sentEntry(makeMessage({ id: "m2", sequence: 2, createdAt: "2026-05-12T15:04:00.000Z" })),
      sentEntry(makeMessage({ id: "m3", sequence: 3, createdAt: "2026-05-12T15:10:00.000Z" })),
    ];

    const grouped = groupTimelineEntries(entries, now);
    expect(grouped.map((g) => ({ div: g.showDateDivider, compact: g.compact }))).toEqual([
      { div: true, compact: false },
      { div: false, compact: true },
      { div: false, compact: false },
    ]);
  });

  it("never groups across different authors, tombstones, or day boundaries", () => {
    const now = new Date("2026-05-13T18:00:00.000Z");
    const bob = {
      id: "user-2",
      handle: "bob",
      displayName: "Bob",
      avatar: { initials: "BO", color: "#007a5a", imageUrl: null },
    };
    const entries = [
      sentEntry(makeMessage({ id: "m1", sequence: 1, createdAt: "2026-05-12T15:00:00.000Z" })),
      sentEntry(
        makeMessage({
          id: "m2",
          sequence: 2,
          createdAt: "2026-05-12T15:01:00.000Z",
          deletedAt: "2026-05-12T15:01:30.000Z",
        }),
      ),
      sentEntry(makeMessage({ id: "m3", sequence: 3, createdAt: "2026-05-12T15:02:00.000Z" })),
      sentEntry(
        makeMessage({ id: "m4", sequence: 4, author: bob, createdAt: "2026-05-12T15:02:30.000Z" }),
      ),
      sentEntry(
        makeMessage({ id: "m5", sequence: 5, author: bob, createdAt: "2026-05-13T15:00:00.000Z" }),
      ),
    ];

    const grouped = groupTimelineEntries(entries, now);
    expect(grouped.map((g) => g.compact)).toEqual([false, false, false, false, false]);
    expect(grouped[0]?.dateLabel).toBe("Yesterday");
    expect(grouped[4]?.showDateDivider).toBe(true);
    expect(grouped[4]?.dateLabel).toBe("Today");
  });

  it("formats Today and Yesterday date divider labels relative to now", () => {
    const now = new Date(2026, 4, 15, 14, 0, 0);
    expect(formatDateDividerLabel(new Date(2026, 4, 15, 9, 0, 0), now)).toBe("Today");
    expect(formatDateDividerLabel(new Date(2026, 4, 14, 23, 0, 0), now)).toBe("Yesterday");
  });
});

describe("composer formatting helpers", () => {
  it("wraps selected text for bold, italic, strike, inline code, and code blocks", () => {
    expect(applyMarkdownFormat("hello world", 6, 11, "bold")).toEqual({
      value: "hello **world**",
      selectionStart: 8,
      selectionEnd: 13,
    });
    expect(applyMarkdownFormat("hello world", 6, 11, "italic").value).toBe("hello *world*");
    expect(applyMarkdownFormat("hello world", 6, 11, "strike").value).toBe("hello ~~world~~");
    expect(applyMarkdownFormat("hello world", 6, 11, "inline-code").value).toBe("hello `world`");
    expect(applyMarkdownFormat("hello", 0, 5, "code-block").value).toBe("```\nhello\n```");
  });

  it("prefixes selected lines for blockquotes and creates links selecting the url", () => {
    expect(applyMarkdownFormat("line 1\nline 2", 0, 13, "blockquote").value).toBe(
      "> line 1\n> line 2",
    );
    const link = applyMarkdownFormat("docs", 0, 4, "link");
    expect(link.value).toBe("[docs](https://)");
    expect(link.value.slice(link.selectionStart, link.selectionEnd)).toBe("https://");
  });

  it("turns lines into a list, from one kind to the other, and back", () => {
    const bullets = applyMarkdownFormat("a\n\nb", 0, 4, "bullet-list");
    expect(bullets).toEqual({ value: "- a\n\n- b", selectionStart: 0, selectionEnd: 8 });
    const numbers = applyMarkdownFormat(bullets.value, 0, 8, "number-list");
    expect(numbers.value).toBe("1. a\n\n2. b");
    expect(applyMarkdownFormat(numbers.value, 0, 10, "number-list").value).toBe("a\n\nb");
    expect(applyMarkdownFormat("", 0, 0, "bullet-list")).toEqual({
      value: "- ",
      selectionStart: 2,
      selectionEnd: 2,
    });
    expect(applyMarkdownFormat("x\nhello", 4, 4, "bullet-list")).toEqual({
      value: "x\n- hello",
      selectionStart: 6,
      selectionEnd: 6,
    });
  });

  // "|" is the caret, right after the new line that was typed.
  it.each([
    ["the next bullet", "- a\n|", "- a\n- |"],
    ["the same bullet and indentation", "* a\n  * b\n|", "* a\n  * b\n  * |"],
    ["the next number", "1. a\n|", "1. a\n2. |"],
    ["the numbers below", "1. a\n|\n2. b\n   - x\n3. c\ntext", "1. a\n2. |\n3. b\n   - x\n4. c\ntext"],
    ["the rest of a split item", "- a\n|b", "- a\n- |b"],
    ["the end of the list on an empty item", "- a\n- \n|", "- a\n|"],
    ["the end of a list of one empty item", "- \n|", "|"],
    ["nothing in text", "a\n|", null],
    ["nothing below a year", "2026. What a year\n|", null],
    ["nothing in code", "```\n- a\n|", null],
  ])("goes on with a list: %s", (_name, before, after) => {
    const caret = before.indexOf("|");
    const edit = continueList(before.replace("|", ""), caret);
    expect(
      edit && `${edit.value.slice(0, edit.selectionStart)}|${edit.value.slice(edit.selectionEnd)}`,
    ).toBe(after);
  });

  it("inserts an @ mention trigger with spacing only when preceded by non-whitespace", () => {
    expect(insertMentionTrigger("hi", 2, 2)).toEqual({
      value: "hi @",
      selectionStart: 4,
      selectionEnd: 4,
    });
    expect(insertMentionTrigger("", 0, 0)).toEqual({
      value: "@",
      selectionStart: 1,
      selectionEnd: 1,
    });
  });
});
