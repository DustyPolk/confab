import { describe, expect, it } from "vitest";

import type { MemberDirectoryEntry } from "../../src/shared/api";
import {
  RESERVED_MENTION_HANDLES,
  applyMentionSelection,
  extractMentionHandles,
  extractMentions,
  filterChannelMentionWords,
  isPartOfChannelMention,
  requestedChannelMention,
  filterMentionCandidates,
  findEmojiQuery,
  findMentionQuery,
  replaceQuery,
  isReservedMentionHandle,
} from "../../src/shared/mentions";

function member(
  handle: string,
  displayName: string,
  id = `usr_${handle}`,
): MemberDirectoryEntry {
  return {
    id,
    handle,
    displayName,
    avatar: { initials: displayName.slice(0, 2).toUpperCase(), color: "#0369a1", imageUrl: null },
  };
}

const CANDIDATES: MemberDirectoryEntry[] = [
  member("ada", "Ada Lovelace"),
  member("bob", "Bob Builder"),
  member("ada-lovelace", "Ada L."),
  member("channel", "Channel Person"),
  member("here", "Here Person"),
  member("everyone", "Everyone Person"),
];

describe("mention handle extraction", () => {
  it("extracts direct @handle occurrences in first-occurrence order, deduplicated", () => {
    expect(extractMentionHandles("Hello @bob and @ada")).toEqual(["bob", "ada"]);
    expect(extractMentionHandles("@ada @bob @ada")).toEqual(["ada", "bob"]);
    expect(extractMentionHandles("@Ada hello")).toEqual(["ada"]);
    expect(extractMentionHandles("no mentions here")).toEqual([]);
    expect(extractMentionHandles("")).toEqual([]);
  });

  it("extracts Mentions inside list items, nested ones too", () => {
    expect(extractMentionHandles("1. @bob\n  - do it @ada\n2. done")).toEqual(["bob", "ada"]);
  });

  it("requires token boundaries and never resolves email-like text", () => {
    for (const source of [
      "a@b",
      "foo@bar",
      "user@ada.example",
      "foo.bar@ada",
      "foo+tag@ada",
      "foo-@ada",
      "foo_@ada",
      "foo.@ada",
      "@@ada",
      "@ada@example.test",
      "ada@example.test",
    ]) {
      expect(extractMentionHandles(source), source).toEqual([]);
    }
    // A real mention next to an email still resolves.
    expect(extractMentionHandles("mail ada@example.test then @ada")).toEqual(["ada"]);
    for (const source of [
      "@ada",
      "Hi @ada",
      "(@ada)",
      "[@ada]",
      "**@ada**",
      "_@ada_",
      "`x` @ada,",
      "@ada.",
      "@ada!",
      "@ada:",
      "line one\n@ada",
      "> @ada",
      "`code`@ada",
      "@ada/other",
    ]) {
      expect(extractMentionHandles(source), source).toEqual(["ada"]);
    }
  });

  it("enforces Handle length and character rules", () => {
    expect(extractMentionHandles("@a")).toEqual([]);
    expect(extractMentionHandles("@ab")).toEqual(["ab"]);
    expect(extractMentionHandles(`@${"a".repeat(32)}`)).toEqual(["a".repeat(32)]);
    expect(extractMentionHandles(`@${"a".repeat(33)}`)).toEqual([]);
    expect(extractMentionHandles("@ada_lovelace-2")).toEqual(["ada_lovelace-2"]);
    expect(extractMentionHandles("@adaé")).toEqual([]);
    expect(extractMentionHandles("é@ada")).toEqual([]);
    expect(extractMentionHandles("@ada\u00a0x")).toEqual(["ada"]);
  });

  it("never resolves reserved channel-wide tokens", () => {
    expect(RESERVED_MENTION_HANDLES).toEqual(["channel", "here", "everyone"]);
    for (const handle of RESERVED_MENTION_HANDLES) {
      expect(isReservedMentionHandle(handle)).toBe(true);
      expect(isReservedMentionHandle(handle.toUpperCase())).toBe(true);
      expect(extractMentionHandles(`hi @${handle} and @${handle}`)).toEqual([]);
    }
    expect(isReservedMentionHandle("ada")).toBe(false);
    expect(extractMentionHandles("@channel @here @everyone @ada")).toEqual(["ada"]);
  });

  it("finds Channel-wide Mentions, the wider one first", () => {
    const requested = (body: string) => requestedChannelMention(extractMentions(body));
    expect(requested("@channel hi")).toBe("channel");
    expect(requested("- @Everyone")).toBe("channel");
    expect(requested("> **@here**")).toBe("here");
    expect(requested("@here @channel")).toBe("channel");
    expect(requested("`@channel` \\@here me@channel @channels @ada")).toBeNull();
  });

  it("shows only the words that the Message was sent with as Channel-wide Mentions", () => {
    expect(isPartOfChannelMention("channel", "everyone")).toBe(true);
    expect(isPartOfChannelMention("channel", "here")).toBe(true);
    expect(isPartOfChannelMention("here", "here")).toBe(true);
    expect(isPartOfChannelMention("here", "channel")).toBe(false);
    expect(isPartOfChannelMention(null, "channel")).toBe(false);
    expect(isPartOfChannelMention("channel", "ada")).toBe(false);
  });

  it("suggests the words for Channel-wide Mentions by what was typed", () => {
    expect(filterChannelMentionWords("")).toEqual(["channel", "here"]);
    expect(filterChannelMentionWords("H")).toEqual(["here"]);
    expect(filterChannelMentionWords("ev")).toEqual(["everyone"]);
    expect(filterChannelMentionWords("nel")).toEqual([]);
  });

  it("ignores mention-like text in code spans, fenced code, links, escapes, and HTML tags", () => {
    expect(extractMentionHandles("`@ada`")).toEqual([]);
    expect(extractMentionHandles("```\n@ada\n```")).toEqual([]);
    expect(extractMentionHandles("[label](https://example.com/@ada)")).toEqual([]);
    expect(extractMentionHandles("[@ada](https://example.com)")).toEqual([]);
    expect(extractMentionHandles("\\@ada")).toEqual([]);
    expect(extractMentionHandles("\\\\@ada")).toEqual([]);
    expect(extractMentionHandles('<a href="@ada">x</a>')).toEqual([]);
    // Visible text around inert HTML tags still resolves.
    expect(extractMentionHandles("<span>@ada</span>")).toEqual(["ada"]);
    expect(extractMentionHandles("**@ada** and > @bob")).toEqual(["ada", "bob"]);
  });

  it("extracts mentions in linear time on 10,000-code-point adversarial unclosed-delimiter bodies", () => {
    const payloads = [
      `${"<!--".repeat(2_490)} @ada`,
      `${"[".repeat(9_980)} @ada`,
      `${"*a ".repeat(3_320)} @ada`,
      `${"_a ".repeat(3_320)} @ada`,
      `${"~~a ".repeat(2_490)} @ada`,
      `${"[a](".repeat(2_490)} @ada`,
    ];

    for (const payload of payloads) {
      const start = performance.now();
      const handles = extractMentionHandles(payload);
      const elapsedMs = performance.now() - start;

      expect(handles).toEqual(["ada"]);
      expect(elapsedMs, `elapsed ${elapsedMs.toFixed(1)}ms`).toBeLessThan(100);
    }
  });
});

describe("composer mention query detection", () => {
  it("finds the @ token being typed at the caret", () => {
    expect(findMentionQuery("hello @", 7)).toEqual({ start: 6, end: 7, query: "" });
    expect(findMentionQuery("hello @ad", 9)).toEqual({ start: 6, end: 9, query: "ad" });
    expect(findMentionQuery("@ada", 4)).toEqual({ start: 0, end: 4, query: "ada" });
    expect(findMentionQuery("line one\n@ada", 13)).toEqual({ start: 9, end: 13, query: "ada" });
    expect(findMentionQuery("(@ad", 4)).toEqual({ start: 1, end: 4, query: "ad" });
    expect(findMentionQuery("**@ad", 5)).toEqual({ start: 2, end: 5, query: "ad" });
    expect(findMentionQuery("@ada, rest", 4)).toEqual({ start: 0, end: 4, query: "ada" });
    expect(findMentionQuery("@ada.b", 4)).toEqual({ start: 0, end: 4, query: "ada" });
  });

  it("does not open inside emails, codes, escaped tokens, or mid-token carets", () => {
    expect(findMentionQuery("foo@bar", 7)).toBeNull();
    expect(findMentionQuery("foo.bar@ad", 10)).toBeNull();
    expect(findMentionQuery("hello @ad", 8)).toBeNull();
    expect(findMentionQuery("@ada ", 5)).toBeNull();
    expect(findMentionQuery("hi", 2)).toBeNull();
    expect(findMentionQuery("\\@ad", 4)).toBeNull();
    expect(findMentionQuery(`@${"a".repeat(33)}`, 34)).toBeNull();
    expect(findMentionQuery("@ad", -1)).toBeNull();
    expect(findMentionQuery("@ad", 99)).toBeNull();
  });
});

describe("composer mention candidates and insertion", () => {
  it("filters by Handle or display name, excludes reserved tokens, and orders deterministically", () => {
    expect(filterMentionCandidates(CANDIDATES, "").map((entry) => entry.handle)).toEqual([
      "ada",
      "ada-lovelace",
      "bob",
    ]);
    expect(filterMentionCandidates(CANDIDATES, "ad").map((entry) => entry.handle)).toEqual([
      "ada",
      "ada-lovelace",
    ]);
    expect(filterMentionCandidates(CANDIDATES, "@bo").map((entry) => entry.handle)).toEqual([
      "bob",
    ]);
    // Handle substring matches rank above display-name substring matches.
    expect(filterMentionCandidates(CANDIDATES, "lovelace").map((entry) => entry.handle)).toEqual([
      "ada-lovelace",
      "ada",
    ]);
    expect(filterMentionCandidates(CANDIDATES, "channel")).toEqual([]);
    expect(filterMentionCandidates(CANDIDATES, "here")).toEqual([]);
    expect(filterMentionCandidates(CANDIDATES, "everyone")).toEqual([]);
    expect(filterMentionCandidates(CANDIDATES, "zzz")).toEqual([]);
    // Reserved Handles are filtered even when the query is empty.
    expect(
      filterMentionCandidates(CANDIDATES, "").some((entry) =>
        isReservedMentionHandle(entry.handle),
      ),
    ).toBe(false);
  });

  it("replaces the typed @query token with @handle and a trailing space", () => {
    expect(applyMentionSelection("hello @ad", { start: 6, end: 9, query: "ad" }, { handle: "ada" })).toEqual({
      value: "hello @ada ",
      caret: 11,
    });
    expect(applyMentionSelection("@ad", { start: 0, end: 3, query: "ad" }, { handle: "ada" })).toEqual({
      value: "@ada ",
      caret: 5,
    });
    expect(
      applyMentionSelection("Hi @bob", { start: 3, end: 7, query: "bob" }, { handle: "ada" }),
    ).toEqual({
      value: "Hi @ada ",
      caret: 8,
    });
    // Existing trailing text is preserved; existing whitespace is reused.
    expect(
      applyMentionSelection("hello @ad there", { start: 6, end: 9, query: "ad" }, { handle: "ada" }),
    ).toEqual({
      value: "hello @ada there",
      caret: 11,
    });
    // Existing whitespace after the token is reused, and the caret moves past it.
    expect(
      applyMentionSelection("@ad next", { start: 0, end: 3, query: "ad" }, { handle: "ada" }),
    ).toEqual({
      value: "@ada next",
      caret: 5,
    });
    // A token before punctuation still gains a separating space.
    expect(
      applyMentionSelection("@ad!", { start: 0, end: 3, query: "ad" }, { handle: "ada" }),
    ).toEqual({
      value: "@ada !",
      caret: 5,
    });
  });
});

describe("a Custom emoji being typed", () => {
  const typed = (text: string) => findEmojiQuery(text, text.length);

  it("is what follows a colon, from two characters on", () => {
    expect(typed("so :pa")).toEqual({ start: 3, end: 6, query: "pa" });
    expect(typed(":party_parrot")?.query).toBe("party_parrot");
    expect(typed(":one::tw")).toEqual({ start: 5, end: 8, query: "tw" });
    expect(findEmojiQuery("(:pa) rest", 4)?.query).toBe("pa");
  });

  it("is nothing else that has a colon", () => {
    for (const text of ["", ":", ":p", "10:30", "note:this", "a::bc", "https://x.test/:ab", "https://x.test?:ab", ":Pa", "\\:pa", ":one:"]) {
      expect(typed(text), text).toBeNull();
    }
    expect(findEmojiQuery(":party", 3)).toBeNull();
    expect(findEmojiQuery(":pa:", 3)).toBeNull();
  });

  it("is replaced by the whole name and one space", () => {
    expect(replaceQuery("so :pa", { start: 3, end: 6, query: "pa" }, ":parrot:")).toEqual({
      value: "so :parrot: ",
      caret: 12,
    });
    expect(replaceQuery(":pa now", { start: 0, end: 3, query: "pa" }, ":parrot:").value).toBe(":parrot: now");
  });
});
