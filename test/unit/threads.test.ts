import { describe, expect, it } from "vitest";

import type { MessageAuthor, ThreadSummary } from "../../src/shared/api";
import { paginateBySequence, parseMessagePageQuery } from "../../src/shared/messages";
import {
  emptyThreadSummary,
  formatThreadReplyCount,
  isThreadSummary,
  mergeThreadSummaries,
} from "../../src/shared/threads";
import { validateSendReplyInput } from "../../src/shared/validation";

function author(id: string, handle: string, displayName: string): MessageAuthor {
  return {
    id,
    handle,
    displayName,
    avatar: { initials: displayName.slice(0, 2).toUpperCase(), color: "#0369a1" },
  };
}

function summary(
  replyCount: number,
  lastReplyAt: string | null = null,
  lastReplyAuthor: MessageAuthor | null = null,
): ThreadSummary {
  return { replyCount, lastReplyAt, lastReplyAuthor };
}

describe("Thread summary helpers", () => {
  it("creates an empty Thread summary for a root with no Replies", () => {
    expect(emptyThreadSummary()).toEqual({
      replyCount: 0,
      lastReplyAt: null,
      lastReplyAuthor: null,
    });
  });

  it("formats reply counts with singular and plural labels", () => {
    expect(formatThreadReplyCount(0)).toBe("0 replies");
    expect(formatThreadReplyCount(1)).toBe("1 reply");
    expect(formatThreadReplyCount(2)).toBe("2 replies");
    expect(formatThreadReplyCount(42)).toBe("42 replies");
    expect(formatThreadReplyCount(-1)).toBe("0 replies");
    expect(formatThreadReplyCount(Number.NaN)).toBe("0 replies");
  });

  it("merges Thread summaries monotonically so live Reply updates never regress", () => {
    const ada = author("usr_ada", "ada", "Ada");
    const bob = author("usr_bob", "bob", "Bob");
    const first = summary(1, "2026-12-16T12:00:01.000Z", ada);
    const second = summary(2, "2026-12-16T12:00:02.000Z", bob);

    expect(mergeThreadSummaries(null, null)).toBeNull();
    expect(mergeThreadSummaries(null, first)).toEqual(first);
    expect(mergeThreadSummaries(first, null)).toEqual(first);
    expect(mergeThreadSummaries(first, second)).toEqual(second);
    // A stale fetch snapshot with fewer Replies never overwrites a live update.
    expect(mergeThreadSummaries(second, first)).toEqual(second);
    expect(mergeThreadSummaries(emptyThreadSummary(), second)).toEqual(second);
    expect(mergeThreadSummaries(second, emptyThreadSummary())).toEqual(second);
  });

  it("keeps the later last-reply metadata when counts tie, preferring the incoming summary", () => {
    const ada = author("usr_ada", "ada", "Ada");
    const bob = author("usr_bob", "bob", "Bob");
    const earlier = summary(2, "2026-12-16T12:00:02.000Z", ada);
    const later = summary(2, "2026-12-16T12:00:03.000Z", bob);

    expect(mergeThreadSummaries(earlier, later)).toEqual(later);
    expect(mergeThreadSummaries(later, earlier)).toEqual(later);
    // Exact ties keep the incoming summary so reconciliation stays predictable.
    expect(mergeThreadSummaries(earlier, { ...earlier })).toEqual({ ...earlier });
  });

  it("recognizes valid Thread summaries and rejects inconsistent or malformed shapes", () => {
    const ada = author("usr_ada", "ada", "Ada");
    expect(isThreadSummary(emptyThreadSummary())).toBe(true);
    expect(isThreadSummary(summary(1, "2026-12-16T12:00:01.000Z", ada))).toBe(true);

    for (const invalid of [
      null,
      "summary",
      [],
      {},
      { replyCount: -1, lastReplyAt: null, lastReplyAuthor: null },
      { replyCount: 1.5, lastReplyAt: "x", lastReplyAuthor: ada },
      { replyCount: 1, lastReplyAt: null, lastReplyAuthor: null },
      { replyCount: 1, lastReplyAt: "2026-12-16T12:00:01.000Z", lastReplyAuthor: null },
      { replyCount: 0, lastReplyAt: "2026-12-16T12:00:01.000Z", lastReplyAuthor: ada },
      { replyCount: 1, lastReplyAt: 42, lastReplyAuthor: ada },
      { replyCount: 1, lastReplyAt: "2026-12-16T12:00:01.000Z", lastReplyAuthor: { id: "usr_ada" } },
    ]) {
      expect(isThreadSummary(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });
});

describe("Thread reply pagination", () => {
  // Replies consume Conversation sequences shared with roots and other Replies,
  // so reply sequences are never assumed to be contiguous.
  const replies = [14, 11, 9, 6, 4].map((sequence) => ({
    sequence,
    body: `r${sequence}`,
  }));

  it("pages replies newest-first by sequence cursor without gaps or duplicates", () => {
    expect(parseMessagePageQuery({})).toEqual({ ok: true, values: { before: null, limit: 50 } });
    expect(parseMessagePageQuery({ before: "11", limit: "2" })).toEqual({
      ok: true,
      values: { before: 11, limit: 2 },
    });

    const first = paginateBySequence(replies, 2);
    expect(first.items.map((reply) => reply.sequence)).toEqual([14, 11]);
    expect(first.nextCursor).toBe("11");
    const second = paginateBySequence(
      replies.filter((reply) => reply.sequence < 11),
      2,
    );
    expect(second.items.map((reply) => reply.sequence)).toEqual([9, 6]);
    expect(second.nextCursor).toBe("6");
    const third = paginateBySequence(
      replies.filter((reply) => reply.sequence < 6),
      2,
    );
    expect(third.items.map((reply) => reply.sequence)).toEqual([4]);
    expect(third.nextCursor).toBeNull();
  });

  it("returns no cursor when every reply fits on the page", () => {
    const page = paginateBySequence(replies, 50);
    expect(page.items.map((reply) => reply.sequence)).toEqual([14, 11, 9, 6, 4]);
    expect(page.nextCursor).toBeNull();
  });
});

describe("Reply send validation", () => {
  it("accepts canonical text plus a client idempotency key", () => {
    expect(validateSendReplyInput({ body: "Hello thread", clientMessageId: "reply-key-1" })).toEqual({
      ok: true,
      values: { body: "Hello thread", clientMessageId: "reply-key-1" },
    });
    expect(validateSendReplyInput({ body: "  padded\n", clientMessageId: "a.b:c-d_e" })).toEqual({
      ok: true,
      values: { body: "  padded\n", clientMessageId: "a.b:c-d_e" },
    });
  });

  it("enforces the same non-empty, 10,000-code-point body and client-key rules as root Messages", () => {
    for (const body of [undefined, null, "", "   ", " \n\t "]) {
      const result = validateSendReplyInput({ body, clientMessageId: "key" });
      expect(result.ok, JSON.stringify(body)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["body"]);
        expect(result.fields.body).toMatch(/enter a message/i);
      }
    }
    const nonString = validateSendReplyInput({ body: 42, clientMessageId: "key" });
    expect(nonString.ok).toBe(false);
    if (!nonString.ok) {
      expect(Object.keys(nonString.fields)).toEqual(["body"]);
      expect(nonString.fields.body).toMatch(/must be text/i);
    }

    const asciiLimit = "a".repeat(10_000);
    expect(validateSendReplyInput({ body: asciiLimit, clientMessageId: "key" })).toEqual({
      ok: true,
      values: { body: asciiLimit, clientMessageId: "key" },
    });
    const emojiLimit = "🙂".repeat(10_000);
    expect(validateSendReplyInput({ body: emojiLimit, clientMessageId: "key" }).ok).toBe(true);

    for (const body of ["a".repeat(10_001), "🙂".repeat(10_001)]) {
      const result = validateSendReplyInput({ body, clientMessageId: "key" });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.fields.body).toMatch(/10,000/);
      }
    }

    for (const clientMessageId of [undefined, "", "   ", "bad key", "bad/slash", "x".repeat(129)]) {
      const result = validateSendReplyInput({ body: "Hello", clientMessageId });
      expect(result.ok, JSON.stringify(clientMessageId)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["clientMessageId"]);
      }
    }

    const missing = validateSendReplyInput({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(Object.keys(missing.fields).sort()).toEqual(["body", "clientMessageId"]);
    }
  });

  it("rejects a body root reference and Attachments explicitly without echoing values", () => {
    const unsupported = validateSendReplyInput({
      body: "SECRET_BODY_CANARY",
      clientMessageId: "key",
      rootMessageId: "msg_other_root",
      attachmentIds: ["att_1"],
    });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(Object.keys(unsupported.fields).sort()).toEqual(["attachmentIds", "rootMessageId"]);
      expect(JSON.stringify(unsupported.fields)).not.toContain("SECRET_BODY_CANARY");
      expect(JSON.stringify(unsupported.fields)).not.toContain("msg_other_root");
    }
  });
});
