import { describe, expect, it } from "vitest";

import {
  MESSAGE_PAGE_DEFAULT_LIMIT,
  MESSAGE_PAGE_MAX_LIMIT,
  formatSequenceCursor,
  isCompatibleMessageReplay,
  createClientMessageId,
  paginateBySequence,
  parseMessagePageQuery,
  parseSequenceCursor,
} from "../../src/shared/messages";
import { validateClientMessageId } from "../../src/shared/validation";

describe("Message pagination query parsing", () => {
  it("defaults to 50 Messages and accepts an optional sequence cursor and limit", () => {
    expect(MESSAGE_PAGE_DEFAULT_LIMIT).toBe(50);
    expect(MESSAGE_PAGE_MAX_LIMIT).toBe(100);
    expect(parseMessagePageQuery({})).toEqual({
      ok: true,
      values: { before: null, limit: 50 },
    });
    expect(parseMessagePageQuery({ before: "17", limit: "25" })).toEqual({
      ok: true,
      values: { before: 17, limit: 25 },
    });
    expect(parseMessagePageQuery({ before: "1", limit: "1" })).toEqual({
      ok: true,
      values: { before: 1, limit: 1 },
    });
  });

  it("caps limits above 100 at the maximum page size", () => {
    expect(parseMessagePageQuery({ limit: "100" })).toEqual({
      ok: true,
      values: { before: null, limit: 100 },
    });
    expect(parseMessagePageQuery({ limit: "101" })).toEqual({
      ok: true,
      values: { before: null, limit: 100 },
    });
    expect(parseMessagePageQuery({ limit: "5000" })).toEqual({
      ok: true,
      values: { before: null, limit: 100 },
    });
  });

  it("rejects malformed or non-positive cursors and limits without echoing values", () => {
    for (const before of ["0", "-1", "1.5", "abc", "", " 5 ", "01", "SECRET_CURSOR"]) {
      const result = parseMessagePageQuery({ before });
      expect(result.ok, JSON.stringify(before)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["before"]);
        expect(result.fields.before).toMatch(/cursor/i);
        expect(result.fields.before).not.toContain("SECRET_CURSOR");
      }
    }
    for (const limit of ["0", "-1", "1.5", "abc", "", " 10 ", "01", "SECRET_LIMIT"]) {
      const result = parseMessagePageQuery({ limit });
      expect(result.ok, JSON.stringify(limit)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["limit"]);
        expect(result.fields.limit).toMatch(/limit/i);
        expect(result.fields.limit).not.toContain("SECRET_LIMIT");
      }
    }
    const both = parseMessagePageQuery({ before: "nope", limit: "nope" });
    expect(both.ok).toBe(false);
    if (!both.ok) {
      expect(Object.keys(both.fields).sort()).toEqual(["before", "limit"]);
    }
  });

  it("rejects integers outside the safe range", () => {
    expect(parseMessagePageQuery({ before: "9007199254740992" }).ok).toBe(false);
    expect(parseMessagePageQuery({ limit: "9007199254740992" }).ok).toBe(false);
  });
});

describe("sequence cursors and slicing", () => {
  it("formats and parses positive sequence cursors", () => {
    expect(formatSequenceCursor(1)).toBe("1");
    expect(formatSequenceCursor(42)).toBe("42");
    expect(parseSequenceCursor("1")).toBe(1);
    expect(parseSequenceCursor("42")).toBe(42);
    for (const invalid of ["0", "-1", "1.5", "abc", "", " 5", "01", "9007199254740992"]) {
      expect(parseSequenceCursor(invalid), JSON.stringify(invalid)).toBeNull();
    }
    expect(() => formatSequenceCursor(0)).toThrow(RangeError);
    expect(() => formatSequenceCursor(1.5)).toThrow(RangeError);
  });

  it("returns the newest page, slicing off the lookahead row, with a cursor to older Messages", () => {
    const rows = [10, 9, 8, 7, 6].map((sequence) => ({ sequence, body: `m${sequence}` }));

    expect(paginateBySequence(rows, 2)).toEqual({
      items: [
        { sequence: 10, body: "m10" },
        { sequence: 9, body: "m9" },
      ],
      nextCursor: "9",
    });

    const exact = paginateBySequence(
      [5, 4, 3].map((sequence) => ({ sequence })),
      3,
    );
    expect(exact.items.map((item) => item.sequence)).toEqual([5, 4, 3]);
    expect(exact.nextCursor).toBeNull();
  });

  it("returns an empty page with no cursor and handles a single-page short list", () => {
    expect(paginateBySequence([], 50)).toEqual({ items: [], nextCursor: null });
    const short = paginateBySequence([{ sequence: 3 }, { sequence: 2 }], 50);
    expect(short.items.map((item) => item.sequence)).toEqual([3, 2]);
    expect(short.nextCursor).toBeNull();
  });

  it("rejects invalid page limits", () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(() => paginateBySequence([], limit)).toThrow(RangeError);
    }
  });
});

describe("idempotent send compatibility", () => {
  const existing = {
    conversationId: "cnv_one",
    body: "Hello team",
    rootMessageId: null,
    attachmentIds: [] as string[],
  };

  it("treats an identical target and payload as a replay", () => {
    expect(isCompatibleMessageReplay(existing, { ...existing })).toBe(true);
    expect(
      isCompatibleMessageReplay(existing, {
        conversationId: "cnv_one",
        body: "Hello team",
        rootMessageId: null,
        attachmentIds: [],
      }),
    ).toBe(true);
    expect(
      isCompatibleMessageReplay(
        { ...existing, attachmentIds: ["att_one", "att_two"] },
        { ...existing, attachmentIds: ["att_one", "att_two"] },
      ),
    ).toBe(true);
  });

  it("rejects a reused key aimed at a different Conversation, body, root, or Attachment set", () => {
    expect(
      isCompatibleMessageReplay(existing, { ...existing, conversationId: "cnv_two" }),
    ).toBe(false);
    expect(isCompatibleMessageReplay(existing, { ...existing, body: "Different" })).toBe(false);
    expect(isCompatibleMessageReplay(existing, { ...existing, body: "Hello team " })).toBe(false);
    expect(
      isCompatibleMessageReplay(existing, { ...existing, rootMessageId: "msg_root" }),
    ).toBe(false);
    expect(
      isCompatibleMessageReplay(existing, { ...existing, attachmentIds: ["att_one"] }),
    ).toBe(false);
    expect(
      isCompatibleMessageReplay(
        { ...existing, attachmentIds: ["att_one"] },
        { ...existing, attachmentIds: [] },
      ),
    ).toBe(false);
    // Attachment order is part of the payload: display order is preserved, so a
    // different order is an incompatible reuse rather than a replay.
    expect(
      isCompatibleMessageReplay(
        { ...existing, attachmentIds: ["att_one", "att_two"] },
        { ...existing, attachmentIds: ["att_two", "att_one"] },
      ),
    ).toBe(false);
  });
});

describe("client-generated idempotency keys", () => {
  it("produces keys accepted by the shared validation helper", () => {
    const first = createClientMessageId();
    const second = createClientMessageId();
    expect(first).not.toBe(second);
    expect(validateClientMessageId(first).ok).toBe(true);
    expect(validateClientMessageId(second).ok).toBe(true);
  });
});
