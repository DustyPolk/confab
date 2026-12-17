import { describe, expect, it } from "vitest";

import type { Message } from "../../src/shared/api";
import {
  applyMarkdownFormat,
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
