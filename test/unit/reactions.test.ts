import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { deriveAvatar } from "../../src/shared/avatar";
import type { MessageAuthor, ReactionSummary } from "../../src/shared/api";
import {
  countOnlyEmoji,
  MAX_DISTINCT_REACTIONS_PER_MESSAGE,
  REACTION_EMOJI_MAX_CODE_POINTS,
  REACTION_PICKER_EMOJIS,
  buildReactionSummaries,
  buildReactionsByMessage,
  formatReactionReactors,
  isReactionSummary,
  isReactionSummaryList,
  validateAddReactionInput,
  validateReactionEmoji,
  validateReactionEmojiEntry,
  type ReactionAggregateRow,
} from "../../src/shared/reactions";
import { addReaction, removeReaction } from "../../src/worker/domain/reactions";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

const ADA: MessageAuthor = {
  id: "usr_ada",
  handle: "ada",
  displayName: "Ada Lovelace",
  avatar: deriveAvatar("ada", "Ada Lovelace"),
};

const BOB: MessageAuthor = {
  id: "usr_bob",
  handle: "bob",
  displayName: "Bob Builder",
  avatar: deriveAvatar("bob", "Bob Builder"),
};

const CY: MessageAuthor = {
  id: "usr_cy",
  handle: "cy",
  displayName: "Cy Cypher",
  avatar: deriveAvatar("cy", "Cy Cypher"),
};

function row(overrides: Partial<ReactionAggregateRow> = {}): ReactionAggregateRow {
  return {
    messageId: "msg_root",
    userId: ADA.id,
    emoji: "😀",
    createdAt: "2026-12-16T12:00:00.000Z",
    handle: ADA.handle,
    displayName: ADA.displayName,
    ...overrides,
  };
}

function summary(overrides: Partial<ReactionSummary> = {}): ReactionSummary {
  return {
    emoji: "😀",
    count: 1,
    reactors: [ADA],
    reactedByMe: true,
    ...overrides,
  };
}

describe("validateReactionEmoji", () => {
  it("accepts single-codepoint and presentation-selected Unicode emoji", () => {
    for (const emoji of ["😀", "❤️", "❤", "☺️", "🔥", "✅", "©️", "☀️"]) {
      expect(validateReactionEmoji(emoji), emoji).toEqual({ ok: true, value: emoji });
    }
  });

  it("accepts skin-tone modifiers and multi-codepoint ZWJ sequences", () => {
    for (const emoji of [
      "👍🏽",
      "👩‍💻",
      "👨‍👩‍👧‍👦",
      "🏳️‍🌈",
      "🤷🏽‍♀️",
      "❤️‍🔥",
      "🐻‍❄️",
      "👁️‍🗨️",
      "🧑🏻‍❤️‍💋‍🧑🏽",
      "👩🏽‍🤝‍👨🏻",
    ]) {
      expect(validateReactionEmoji(emoji), emoji).toEqual({ ok: true, value: emoji });
    }
  });

  it("accepts regional-indicator flags, keycap sequences, and tag-sequence flags", () => {
    for (const emoji of ["🇺🇸", "1️⃣", "#️⃣", "*️⃣", "🏴󠁧󠁢󠁥󠁮󠁧󠁿"]) {
      expect(validateReactionEmoji(emoji), emoji).toEqual({ ok: true, value: emoji });
    }
  });

  it("accepts a long but bounded single ZWJ grapheme cluster", () => {
    const fifteenCodePoints = ["😀", "😀", "😀", "😀", "😀", "😀", "😀", "😀"].join("\u200D");
    expect(Array.from(fifteenCodePoints)).toHaveLength(15);
    expect(validateReactionEmoji(fifteenCodePoints).ok).toBe(true);
  });

  it("rejects a missing or non-string emoji", () => {
    expect(validateReactionEmoji(undefined)).toEqual({
      ok: false,
      message: "Reaction emoji is required.",
    });
    expect(validateReactionEmoji(null)).toEqual({
      ok: false,
      message: "Reaction emoji is required.",
    });
    for (const value of [42, true, {}, ["😀"]]) {
      expect(validateReactionEmoji(value)).toEqual({
        ok: false,
        message: "Reaction emoji must be text.",
      });
    }
  });

  it("rejects empty values, whitespace, and surrounding whitespace", () => {
    for (const value of ["", " ", "\t", "\n", " 😀", "😀 ", "😀\n", "\u00A0"]) {
      expect(validateReactionEmoji(value).ok, JSON.stringify(value)).toBe(false);
    }
  });

  it("rejects arbitrary text, ASCII, and multiple emoji", () => {
    for (const value of [
      "hello",
      "like",
      "a",
      "1",
      "#",
      "*",
      "😀abc",
      "a😀",
      "<b>😀</b>",
      "😀😀",
      "👍👍",
      "😀 😀",
      "❤️❤️",
      "👍🏽👍",
    ]) {
      expect(validateReactionEmoji(value).ok, JSON.stringify(value)).toBe(false);
    }
  });

  it("rejects control, invisible, and malformed emoji sequences", () => {
    for (const value of [
      "😀\u0000",
      "😀\u200B",
      "\u200B",
      "\u200D",
      "\uFE0F",
      "\uFEFF",
      "❤\uFE0E",
      "🧑\u200D",
      "\u200D😀",
      "👍\u0301",
      "👍🏽\uFE0F",
      "😀\uFE0F\uFE0F",
      "😀\u200D\u200D😀",
    ]) {
      expect(validateReactionEmoji(value).ok, JSON.stringify(value)).toBe(false);
    }
  });

  it("rejects standalone modifiers and malformed flags or keycaps", () => {
    for (const value of ["🏻", "🏽", "🇺", "🇺🇸🇨", "1\u20E3\u20E3", "\u20E3", "1️⃣2️⃣"]) {
      expect(validateReactionEmoji(value).ok, JSON.stringify(value)).toBe(false);
    }
  });

  it("caps emoji length in code points so overlong ZWJ chains are rejected", () => {
    const seventeenCodePoints = Array.from({ length: 9 }, () => "😀").join("\u200D");
    expect(Array.from(seventeenCodePoints)).toHaveLength(17);
    expect(validateReactionEmoji(seventeenCodePoints)).toEqual({
      ok: false,
      message: "Reaction emoji is too long.",
    });
    expect(REACTION_EMOJI_MAX_CODE_POINTS).toBe(16);
    expect(MAX_DISTINCT_REACTIONS_PER_MESSAGE).toBe(50);
  });

  it("never echoes a rejected value in the error message", () => {
    for (const value of ["SECRET-TEXT", "😀SECRET", "😀".repeat(40), "SECRET-EMOJI"]) {
      const result = validateReactionEmoji(value);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).not.toContain("SECRET");
        expect(result.message).not.toContain("😀");
      }
    }
  });

  it("keeps every built-in picker emoji unique, emoji-only, and within the length cap", () => {
    expect(REACTION_PICKER_EMOJIS.length).toBeGreaterThanOrEqual(40);
    expect(new Set(REACTION_PICKER_EMOJIS).size).toBe(REACTION_PICKER_EMOJIS.length);
    for (const emoji of REACTION_PICKER_EMOJIS) {
      expect(validateReactionEmoji(emoji), JSON.stringify(emoji)).toEqual({
        ok: true,
        value: emoji,
      });
    }
    // The picker includes at least one multi-codepoint sequence so the
    // documented Unicode scope is represented, not just single code points.
    expect(REACTION_PICKER_EMOJIS.some((emoji) => Array.from(emoji).length > 1)).toBe(true);
    expect(REACTION_PICKER_EMOJIS).toContain("❤️");
  });
});

describe("validateReactionEmojiEntry", () => {
  it("trims surrounding whitespace, then applies the shared Unicode emoji rule", () => {
    expect(validateReactionEmojiEntry("🦄")).toEqual({ ok: true, value: "🦄" });
    expect(validateReactionEmojiEntry("  🦄  ")).toEqual({ ok: true, value: "🦄" });
    expect(validateReactionEmojiEntry("\t👩🏽‍💻\n")).toEqual({
      ok: true,
      value: "👩🏽‍💻",
    });
    // Whitespace is only trimmed around the value, never normalized inside the
    // emoji sequence itself: ❤️ and ❤ remain distinct Reactions.
    expect(validateReactionEmojiEntry(" ❤️ ")).toEqual({ ok: true, value: "❤️" });
    expect(validateReactionEmojiEntry(" ❤ ")).toEqual({ ok: true, value: "❤" });
  });

  it("rejects blank, arbitrary text, and multiple emoji with the shared messages", () => {
    expect(validateReactionEmojiEntry("")).toEqual({
      ok: false,
      message: "Reaction emoji is required.",
    });
    expect(validateReactionEmojiEntry("   \t\n")).toEqual({
      ok: false,
      message: "Reaction emoji is required.",
    });
    for (const value of ["hello", "like", "😀 😀", "😀😀", "<b>😀</b>", "SECRET-TEXT"]) {
      expect(validateReactionEmojiEntry(value)).toEqual({
        ok: false,
        message: "Reaction must be a single Unicode emoji.",
      });
    }
  });
});

describe("validateAddReactionInput", () => {
  it("accepts exactly one valid Unicode emoji", () => {
    expect(validateAddReactionInput({ emoji: "😀" })).toEqual({
      ok: true,
      values: { emoji: "😀" },
    });
    expect(validateAddReactionInput({ emoji: "👨‍👩‍👧‍👦" })).toEqual({
      ok: true,
      values: { emoji: "👨‍👩‍👧‍👦" },
    });
  });

  it("reports a missing or invalid emoji under the emoji field", () => {
    const missing = validateAddReactionInput({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.fields).toEqual({ emoji: "Reaction emoji is required." });
    }

    const invalid = validateAddReactionInput({ emoji: "SECRET-TEXT" });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(Object.keys(invalid.fields)).toEqual(["emoji"]);
      expect(invalid.fields.emoji).not.toContain("SECRET");
    }

    const nonString = validateAddReactionInput({ emoji: 7 });
    expect(nonString.ok).toBe(false);
    if (!nonString.ok) {
      expect(nonString.fields.emoji).toBe("Reaction emoji must be text.");
    }
  });

  it("rejects every field other than emoji explicitly without echoing values", () => {
    const result = validateAddReactionInput({
      emoji: "😀",
      text: "SECRET-VALUE",
      messageId: "msg_other",
      emojiText: "😀",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fields).sort()).toEqual(["emojiText", "messageId", "text"]);
      expect(result.fields.text).toBe("Only the Reaction emoji can be set.");
      expect(JSON.stringify(result.fields)).not.toContain("SECRET-VALUE");
      expect(result.fields.emoji).toBeUndefined();
    }
  });
});

describe("buildReactionSummaries", () => {
  it("returns no groups when there are no Reactions", () => {
    expect(buildReactionSummaries([], ADA.id)).toEqual([]);
  });

  it("groups by emoji, counts reactors, and orders reactors by reaction time then User ID", () => {
    const rows = [
      row({ userId: CY.id, handle: CY.handle, displayName: CY.displayName, createdAt: "2026-12-16T12:00:00.000Z" }),
      row({ userId: BOB.id, handle: BOB.handle, displayName: BOB.displayName, createdAt: "2026-12-16T12:00:01.000Z" }),
      row({ userId: ADA.id, handle: ADA.handle, displayName: ADA.displayName, createdAt: "2026-12-16T12:00:02.000Z" }),
    ];
    expect(buildReactionSummaries(rows, ADA.id)).toEqual([
      { emoji: "😀", count: 3, reactors: [CY, BOB, ADA], reactedByMe: true },
    ]);
    expect(buildReactionSummaries(rows, "usr_other")).toEqual([
      { emoji: "😀", count: 3, reactors: [CY, BOB, ADA], reactedByMe: false },
    ]);
  });

  it("breaks reaction-time ties by User ID so ordering never depends on input order", () => {
    const sameTime = "2026-12-16T12:00:00.000Z";
    const rows = [
      row({ userId: CY.id, handle: CY.handle, displayName: CY.displayName, createdAt: sameTime }),
      row({ userId: ADA.id, handle: ADA.handle, displayName: ADA.displayName, createdAt: sameTime }),
      row({ userId: BOB.id, handle: BOB.handle, displayName: BOB.displayName, createdAt: sameTime }),
    ];
    const expected = { emoji: "😀", count: 3, reactors: [ADA, BOB, CY], reactedByMe: false };
    expect(buildReactionSummaries(rows, "usr_other")).toEqual([expected]);
    expect(buildReactionSummaries([...rows].reverse(), "usr_other")).toEqual([expected]);
  });

  it("orders groups by count descending, then emoji in Unicode code-point order", () => {
    const rows = [
      row({ emoji: "😀", userId: ADA.id }),
      row({ emoji: "🔥", userId: ADA.id }),
      row({ emoji: "❤️", userId: ADA.id }),
      row({ emoji: "❤️", userId: BOB.id, handle: BOB.handle, displayName: BOB.displayName }),
      row({ emoji: "😀", userId: BOB.id, handle: BOB.handle, displayName: BOB.displayName }),
      row({ emoji: "😀", userId: CY.id, handle: CY.handle, displayName: CY.displayName }),
      row({ emoji: "🎉", userId: CY.id, handle: CY.handle, displayName: CY.displayName }),
    ];
    const summaries = buildReactionSummaries(rows, ADA.id);
    expect(summaries.map((entry) => [entry.emoji, entry.count])).toEqual([
      ["😀", 3],
      ["❤️", 2],
      ["🎉", 1],
      ["🔥", 1],
    ]);
    // ❤️ (U+2764) sorts before 🎉 (U+1F389) and 🔥 (U+1F525) in code-point order.
  });

  it("distinguishes the same Member reacting with multiple distinct emoji", () => {
    const rows = [
      row({ emoji: "😀" }),
      row({ emoji: "👍" }),
      row({ emoji: "🎉", userId: BOB.id, handle: BOB.handle, displayName: BOB.displayName }),
    ];
    expect(buildReactionSummaries(rows, ADA.id).map((entry) => entry.emoji)).toEqual([
      "🎉",
      "👍",
      "😀",
    ]);
  });

  it("produces email-free author references with derived Avatars", () => {
    const summaries = buildReactionSummaries(
      [row({ userId: BOB.id, handle: BOB.handle, displayName: BOB.displayName })],
      ADA.id,
    );
    const reactor = summaries[0]?.reactors[0];
    expect(reactor).toEqual({
      id: BOB.id,
      handle: "bob",
      displayName: "Bob Builder",
      avatar: deriveAvatar("bob", "Bob Builder"),
    });
    expect(Object.keys(reactor ?? {}).sort()).toEqual(["avatar", "displayName", "handle", "id"]);
    expect(JSON.stringify(summaries)).not.toContain("@");
    expect(JSON.stringify(summaries)).not.toContain("example.test");
  });

  it("never mutates the input rows", () => {
    const rows = [
      row({ userId: CY.id, handle: CY.handle, displayName: CY.displayName, createdAt: "2026-12-16T12:00:01.000Z" }),
      row({ createdAt: "2026-12-16T12:00:00.000Z" }),
    ];
    const snapshot = JSON.stringify(rows);
    buildReactionSummaries(rows, ADA.id);
    expect(JSON.stringify(rows)).toBe(snapshot);
  });
});

describe("buildReactionsByMessage", () => {
  it("groups rows by Message ID and computes reactedByMe for the viewer", () => {
    const rows = [
      row({ messageId: "msg_a", emoji: "😀", userId: ADA.id }),
      row({ messageId: "msg_a", emoji: "🔥", userId: BOB.id, handle: BOB.handle, displayName: BOB.displayName }),
      row({ messageId: "msg_b", emoji: "😀", userId: BOB.id, handle: BOB.handle, displayName: BOB.displayName }),
    ];
    const byMessage = buildReactionsByMessage(rows, ADA.id);
    expect([...byMessage.keys()].sort()).toEqual(["msg_a", "msg_b"]);
    expect(byMessage.get("msg_a")).toEqual([
      { emoji: "🔥", count: 1, reactors: [BOB], reactedByMe: false },
      { emoji: "😀", count: 1, reactors: [ADA], reactedByMe: true },
    ]);
    expect(byMessage.get("msg_b")).toEqual([
      { emoji: "😀", count: 1, reactors: [BOB], reactedByMe: false },
    ]);
  });

  it("returns an empty map for no rows", () => {
    expect(buildReactionsByMessage([], ADA.id).size).toBe(0);
  });
});

describe("formatReactionReactors", () => {
  it("formats email-free display names and handles in reactor order", () => {
    expect(formatReactionReactors([ADA, BOB])).toBe("Ada Lovelace (@ada), Bob Builder (@bob)");
    expect(formatReactionReactors([ADA])).toBe("Ada Lovelace (@ada)");
    expect(formatReactionReactors([])).toBe("");
  });
});

describe("isReactionSummary and isReactionSummaryList", () => {
  it("accepts well-formed summaries and lists", () => {
    expect(isReactionSummary(summary())).toBe(true);
    expect(isReactionSummary(summary({ reactedByMe: false, reactors: [ADA, BOB], count: 2 }))).toBe(true);
    expect(isReactionSummaryList([summary(), summary({ emoji: "🔥" })])).toBe(true);
    expect(isReactionSummaryList([])).toBe(true);
  });

  it("rejects malformed summaries", () => {
    expect(isReactionSummary(null)).toBe(false);
    expect(isReactionSummary("😀")).toBe(false);
    expect(isReactionSummary([])).toBe(false);
    expect(isReactionSummary({ ...summary(), emoji: "not-an-emoji" })).toBe(false);
    expect(isReactionSummary({ ...summary(), emoji: "" })).toBe(false);
    expect(isReactionSummary({ ...summary(), count: 2 })).toBe(false);
    expect(isReactionSummary({ ...summary(), count: 0 })).toBe(false);
    expect(isReactionSummary({ ...summary(), count: -1 })).toBe(false);
    expect(isReactionSummary({ ...summary(), count: 1.5 })).toBe(false);
    expect(isReactionSummary({ ...summary(), reactors: "ada" })).toBe(false);
    expect(isReactionSummary({ ...summary(), reactors: [] })).toBe(false);
    expect(isReactionSummary({ ...summary(), reactors: [{ ...ADA, email: "ada@example.test" }] })).toBe(false);
    expect(isReactionSummary({ ...summary(), reactors: [ADA, ADA], count: 2 })).toBe(false);
    expect(isReactionSummary({ ...summary(), reactedByMe: "yes" })).toBe(false);
    expect(isReactionSummary({ ...summary(), reactedByMe: false, reactors: [] })).toBe(false);
    expect(isReactionSummary({ emoji: "😀", count: 1, reactors: [ADA] })).toBe(false);
  });

  it("rejects malformed lists", () => {
    expect(isReactionSummaryList(null)).toBe(false);
    expect(isReactionSummaryList("😀")).toBe(false);
    expect(isReactionSummaryList([summary(), { emoji: "😀" }])).toBe(false);
    expect(isReactionSummaryList([summary(), summary()])).toBe(false);
  });
});

function createReactionSqliteWorkspace(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const t0 = new Date(Date.UTC(2026, 11, 17, 12, 0, 0)).toISOString();
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_1', 'Reactions Unit Workspace', '${t0}', '${t0}');

    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_ada', 'ada@example.test', 'ada', 'Ada Lovelace', 'hash', '${t0}', '${t0}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob Builder', 'hash', '${t0}', '${t0}'),
      ('usr_deactivated', 'off@example.test', 'off', 'Deactivated User', 'hash', '${t0}', '${t0}');

    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_ada', 'wsp_1', 'admin', 'active', '${t0}', '${t0}'),
      ('usr_bob', 'wsp_1', 'member', 'active', '${t0}', '${t0}'),
      ('usr_deactivated', 'wsp_1', 'member', 'deactivated', '${t0}', '${t0}');

    INSERT INTO conversations (id, kind, last_sequence, created_at)
    VALUES ('cnv_general', 'channel', 1, '${t0}');

    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
    VALUES ('cnv_general', 'general', 'public', 1, '${t0}');

    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_ada', '${t0}'),
      ('cnv_general', 'usr_bob', '${t0}'),
      ('cnv_general', 'usr_deactivated', '${t0}');

    INSERT INTO messages (
      id, conversation_id, author_id, sequence, body, client_message_id,
      root_message_id, created_at, edited_at, deleted_at
    ) VALUES (
      'msg_root', 'cnv_general', 'usr_ada', 1, 'Hello reactions', 'cmid_root',
      NULL, '${t0}', NULL, NULL
    );
  `);

  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = statement.all(...params) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) {
              throw new Error(`Expected 1 row, got ${rows.length}`);
            }
            return rows[0]!;
          },
        };
      }
      statement.run(...params);
      return {
        toArray: () => [] as T[],
        one: () => {
          throw new Error("No rows returned");
        },
      };
    },
  };

  return { db, sql };
}

describe("Reaction domain cap and per-Member toggle rate limit", () => {
  const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
  const GENEROUS_LIMIT = { maxAttempts: 120, windowSeconds: 60 } as const;

  it("enforces MAX_DISTINCT_REACTIONS_PER_MESSAGE (50) while allowing shared emoji and removals", () => {
    const { sql } = createReactionSqliteWorkspace();
    expect(REACTION_PICKER_EMOJIS.length).toBeGreaterThanOrEqual(MAX_DISTINCT_REACTIONS_PER_MESSAGE + 2);

    const firstFifty = REACTION_PICKER_EMOJIS.slice(0, MAX_DISTINCT_REACTIONS_PER_MESSAGE);
    const fiftyFirst = REACTION_PICKER_EMOJIS[MAX_DISTINCT_REACTIONS_PER_MESSAGE]!;
    const fiftySecond = REACTION_PICKER_EMOJIS[MAX_DISTINCT_REACTIONS_PER_MESSAGE + 1]!;

    for (let index = 0; index < firstFifty.length; index += 1) {
      const added = addReaction(
        sql,
        { actingUserId: "usr_ada", messageId: "msg_root", emoji: firstFifty[index]! },
        GENEROUS_LIMIT,
        T0 + index,
      );
      expect(added.status).toBe("ok");
      if (added.status === "ok") {
        expect(added.changed).toBe(true);
        expect(added.message.reactions).toHaveLength(index + 1);
      }
    }

    // Adding a 51st distinct emoji is rejected with reaction_limit_reached.
    const rejected = addReaction(
      sql,
      { actingUserId: "usr_ada", messageId: "msg_root", emoji: fiftyFirst },
      GENEROUS_LIMIT,
      T0 + 100,
    );
    expect(rejected).toEqual({ status: "reaction_limit_reached" });

    // Re-adding an already-present own Reaction stays an idempotent no-op.
    const repeatOwn = addReaction(
      sql,
      { actingUserId: "usr_ada", messageId: "msg_root", emoji: firstFifty[0]! },
      GENEROUS_LIMIT,
      T0 + 101,
    );
    expect(repeatOwn.status).toBe("ok");
    if (repeatOwn.status === "ok") {
      expect(repeatOwn.changed).toBe(false);
      expect(repeatOwn.message.reactionsVersion).toBe(50);
    }

    // Another Member reacting with an already-present emoji still succeeds at 50 distinct emoji.
    const sharedEmoji = addReaction(
      sql,
      { actingUserId: "usr_bob", messageId: "msg_root", emoji: firstFifty[0]! },
      GENEROUS_LIMIT,
      T0 + 102,
    );
    expect(sharedEmoji.status).toBe("ok");
    if (sharedEmoji.status === "ok") {
      expect(sharedEmoji.changed).toBe(true);
      expect(sharedEmoji.message.reactions).toHaveLength(50);
      expect(sharedEmoji.message.reactions.find((entry) => entry.emoji === firstFifty[0])?.count).toBe(2);
    }

    // Bob still cannot add a 51st distinct emoji.
    expect(
      addReaction(
        sql,
        { actingUserId: "usr_bob", messageId: "msg_root", emoji: fiftyFirst },
        GENEROUS_LIMIT,
        T0 + 103,
      ),
    ).toEqual({ status: "reaction_limit_reached" });

    // Removing the sole reactor's emoji frees a slot for a new distinct emoji.
    const removed = removeReaction(
      sql,
      { actingUserId: "usr_ada", messageId: "msg_root", emoji: firstFifty[1]! },
      GENEROUS_LIMIT,
      T0 + 104,
    );
    expect(removed.status).toBe("ok");
    if (removed.status === "ok") {
      expect(removed.changed).toBe(true);
      expect(removed.message.reactions).toHaveLength(49);
    }

    const replacement = addReaction(
      sql,
      { actingUserId: "usr_bob", messageId: "msg_root", emoji: fiftySecond },
      GENEROUS_LIMIT,
      T0 + 105,
    );
    expect(replacement.status).toBe("ok");
    if (replacement.status === "ok") {
      expect(replacement.changed).toBe(true);
      expect(replacement.message.reactions).toHaveLength(50);
      expect(replacement.message.reactions.some((entry) => entry.emoji === fiftySecond)).toBe(true);
    }
  });

  it("throttles Reaction adds and removes per Member in one shared window without resetting on success", () => {
    const { db, sql } = createReactionSqliteWorkspace();
    const tightLimit = { maxAttempts: 2, windowSeconds: 60 } as const;

    // Inactive Member is rejected before consuming any rate-limit bucket.
    expect(
      addReaction(
        sql,
        { actingUserId: "usr_deactivated", messageId: "msg_root", emoji: "😀" },
        tightLimit,
        T0,
      ),
    ).toEqual({ status: "forbidden" });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM rate_limit_buckets").get(),
    ).toEqual({ count: 0 });

    // 1st attempt: add 😀 succeeds.
    const first = addReaction(
      sql,
      { actingUserId: "usr_ada", messageId: "msg_root", emoji: "😀" },
      tightLimit,
      T0,
    );
    expect(first.status).toBe("ok");

    // 2nd attempt: remove 😀 consumes the same per-Member bucket and succeeds.
    const second = removeReaction(
      sql,
      { actingUserId: "usr_ada", messageId: "msg_root", emoji: "😀" },
      tightLimit,
      T0 + 5_000,
    );
    expect(second.status).toBe("ok");

    // 3rd attempt inside the window is rate-limited for both add and remove.
    expect(
      addReaction(
        sql,
        { actingUserId: "usr_ada", messageId: "msg_root", emoji: "🔥" },
        tightLimit,
        T0 + 10_000,
      ),
    ).toEqual({ status: "rate_limited", retryAfterSeconds: 50 });
    expect(
      removeReaction(
        sql,
        { actingUserId: "usr_ada", messageId: "msg_root", emoji: "🔥" },
        tightLimit,
        T0 + 10_000,
      ),
    ).toEqual({ status: "rate_limited", retryAfterSeconds: 50 });

    // Another Member has an independent bucket and is unaffected.
    const bobAdd = addReaction(
      sql,
      { actingUserId: "usr_bob", messageId: "msg_root", emoji: "🔥" },
      tightLimit,
      T0 + 10_000,
    );
    expect(bobAdd.status).toBe("ok");

    // After the window expires, Ada can react again.
    const afterWindow = addReaction(
      sql,
      { actingUserId: "usr_ada", messageId: "msg_root", emoji: "👍" },
      tightLimit,
      T0 + 60_000,
    );
    expect(afterWindow.status).toBe("ok");
  });
});

it("counts the emoji of a text that holds nothing else", () => {
  expect(countOnlyEmoji("🎉")).toBe(1);
  expect(countOnlyEmoji(" 👩‍👩‍👧‍👦👍🏽\n🇳🇱 ")).toBe(3);
  expect(countOnlyEmoji("❤️1️⃣")).toBe(2);
  expect(countOnlyEmoji(" ")).toBe(0);
  for (const text of ["🎉!", "3", "ok", "🎉 ok", "🇳"]) {
    expect(countOnlyEmoji(text), text).toBeNull();
  }
});
