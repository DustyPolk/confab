import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { MessageAuthor, ThreadSummary } from "../../src/shared/api";
import { paginateBySequence, parseMessagePageQuery } from "../../src/shared/messages";
import {
  emptyThreadSummary,
  formatThreadReplyCount,
  isMessageAuthorReference,
  isThreadSummary,
  mergeThreadSummaries,
} from "../../src/shared/threads";
import { validateSendReplyInput } from "../../src/shared/validation";
import { sendMessage } from "../../src/worker/domain/messages";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { sendReply } from "../../src/worker/domain/threads";
import { MIGRATIONS } from "../../src/worker/migrations";

function author(id: string, handle: string, displayName: string): MessageAuthor {
  return {
    id,
    handle,
    displayName,
    avatar: { initials: displayName.slice(0, 2).toUpperCase(), color: "#0369a1", imageUrl: null },
  };
}

function summary(
  replyCount: number,
  lastReplyAt: string | null = null,
  lastReplyAuthor: MessageAuthor | null = null,
  version: number = 0,
): ThreadSummary {
  return { replyCount, lastReplyAt, lastReplyAuthor, version };
}

describe("Thread summary helpers", () => {
  it("creates an empty Thread summary for a root with no Replies", () => {
    expect(emptyThreadSummary()).toEqual({
      replyCount: 0,
      lastReplyAt: null,
      lastReplyAuthor: null,
      version: 0,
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

  it("merges Thread summaries by version so additions and Tombstone deletions both settle in order", () => {
    const ada = author("usr_ada", "ada", "Ada");
    const bob = author("usr_bob", "bob", "Bob");
    const first = summary(1, "2026-12-16T12:00:01.000Z", ada, 1);
    const second = summary(2, "2026-12-16T12:00:02.000Z", bob, 2);
    // Deleting Bob's Reply lowers the count and moves last-reply metadata back to
    // Ada while advancing the version; the deletion must beat the stale addition.
    const afterDelete = summary(1, "2026-12-16T12:00:01.000Z", ada, 3);

    expect(mergeThreadSummaries(null, null)).toBeNull();
    expect(mergeThreadSummaries(null, first)).toEqual(first);
    expect(mergeThreadSummaries(first, null)).toEqual(first);
    expect(mergeThreadSummaries(first, second)).toEqual(second);
    // A stale fetch snapshot with an older version never overwrites a live update.
    expect(mergeThreadSummaries(second, first)).toEqual(second);
    expect(mergeThreadSummaries(emptyThreadSummary(), second)).toEqual(second);
    expect(mergeThreadSummaries(second, emptyThreadSummary())).toEqual(second);
    // A deletion (lower count, higher version) wins over the stale newer count.
    expect(mergeThreadSummaries(second, afterDelete)).toEqual(afterDelete);
    expect(mergeThreadSummaries(afterDelete, second)).toEqual(afterDelete);
    // Deleting the last Reply leaves an empty summary at a non-zero version.
    const allDeleted = summary(0, null, null, 4);
    expect(mergeThreadSummaries(afterDelete, allDeleted)).toEqual(allDeleted);
    expect(mergeThreadSummaries(allDeleted, afterDelete)).toEqual(allDeleted);
    expect(mergeThreadSummaries(emptyThreadSummary(), allDeleted)).toEqual(allDeleted);
  });

  it("prefers the incoming summary when versions tie and order by version regardless of timestamp", () => {
    const ada = author("usr_ada", "ada", "Ada");
    const bob = author("usr_bob", "bob", "Bob");
    const earlierTimestamp = summary(2, "2026-12-16T12:00:02.000Z", ada, 2);
    const laterTimestamp = summary(2, "2026-12-16T12:00:03.000Z", bob, 2);

    // Exact version ties keep the incoming summary so reconciliation stays predictable.
    expect(mergeThreadSummaries(earlierTimestamp, laterTimestamp)).toEqual(laterTimestamp);
    expect(mergeThreadSummaries(laterTimestamp, earlierTimestamp)).toEqual(earlierTimestamp);
    expect(mergeThreadSummaries(earlierTimestamp, { ...earlierTimestamp })).toEqual({
      ...earlierTimestamp,
    });
    // Version, not timestamp recency, decides: a higher version with an older
    // last-reply timestamp (for example after deleting the newest Reply) wins.
    const newerVersionOlderTimestamp = summary(1, "2026-12-16T12:00:01.000Z", ada, 3);
    expect(mergeThreadSummaries(laterTimestamp, newerVersionOlderTimestamp)).toEqual(
      newerVersionOlderTimestamp,
    );
    expect(mergeThreadSummaries(newerVersionOlderTimestamp, laterTimestamp)).toEqual(
      newerVersionOlderTimestamp,
    );
  });

  it("recognizes valid Thread summaries and rejects inconsistent or malformed shapes", () => {
    const ada = author("usr_ada", "ada", "Ada");
    expect(isThreadSummary(emptyThreadSummary())).toBe(true);
    expect(isThreadSummary(summary(1, "2026-12-16T12:00:01.000Z", ada, 1))).toBe(true);
    expect(isThreadSummary(summary(0, null, null, 2))).toBe(true);

    for (const invalid of [
      null,
      "summary",
      [],
      {},
      { replyCount: -1, lastReplyAt: null, lastReplyAuthor: null, version: 0 },
      { replyCount: 1.5, lastReplyAt: "x", lastReplyAuthor: ada, version: 0 },
      { replyCount: 1, lastReplyAt: null, lastReplyAuthor: null, version: 0 },
      { replyCount: 1, lastReplyAt: "2026-12-16T12:00:01.000Z", lastReplyAuthor: null, version: 0 },
      { replyCount: 0, lastReplyAt: "2026-12-16T12:00:01.000Z", lastReplyAuthor: ada, version: 0 },
      { replyCount: 1, lastReplyAt: 42, lastReplyAuthor: ada, version: 0 },
      {
        replyCount: 1,
        lastReplyAt: "2026-12-16T12:00:01.000Z",
        lastReplyAuthor: { id: "usr_ada" },
        version: 0,
      },
      // Version is required and must be a non-negative integer.
      { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null },
      { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: -1 },
      { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 1.5 },
      { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: "0" },
      // Unexpected extra keys and email-leaking or malformed-Avatar authors are rejected.
      { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0, extra: true },
      {
        replyCount: 1,
        lastReplyAt: "2026-12-16T12:00:01.000Z",
        lastReplyAuthor: { ...ada, email: "ada@example.test" },
        version: 1,
      },
      {
        replyCount: 1,
        lastReplyAt: "2026-12-16T12:00:01.000Z",
        lastReplyAuthor: {
          ...ada,
          avatar: { ...ada.avatar, imageUrl: "https://evil.example/avatar.png" },
        },
        version: 1,
      },
    ]) {
      expect(isThreadSummary(invalid), JSON.stringify(invalid)).toBe(false);
    }

    expect(isMessageAuthorReference(ada)).toBe(true);
    expect(
      isMessageAuthorReference({
        ...ada,
        avatar: { ...ada.avatar, imageUrl: "/api/avatars/avt_123" },
      }),
    ).toBe(true);
    for (const badAuthor of [
      { ...ada, email: "ada@example.test" },
      { ...ada, id: "" },
      { ...ada, handle: "" },
      { ...ada, displayName: "" },
      { ...ada, avatar: { initials: "AD", color: "#0369a1" } },
      { ...ada, avatar: { ...ada.avatar, imageUrl: "/api/avatars/" } },
      { ...ada, avatar: { ...ada.avatar, imageUrl: "https://evil.example/a.png" } },
    ]) {
      expect(isMessageAuthorReference(badAuthor), JSON.stringify(badAuthor)).toBe(false);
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
      values: { body: "Hello thread", clientMessageId: "reply-key-1", attachmentIds: [] },
    });
    expect(validateSendReplyInput({ body: "  padded\n", clientMessageId: "a.b:c-d_e" })).toEqual({
      ok: true,
      values: { body: "  padded\n", clientMessageId: "a.b:c-d_e", attachmentIds: [] },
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
      values: { body: asciiLimit, clientMessageId: "key", attachmentIds: [] },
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

  it("accepts Attachment IDs and Attachment-only Replies like any root send", () => {
    expect(
      validateSendReplyInput({
        body: "Reply with file",
        clientMessageId: "key",
        attachmentIds: ["att_one", "att_two"],
      }),
    ).toEqual({
      ok: true,
      values: {
        body: "Reply with file",
        clientMessageId: "key",
        attachmentIds: ["att_one", "att_two"],
      },
    });
    expect(
      validateSendReplyInput({
        body: "  ",
        clientMessageId: "key",
        attachmentIds: ["att_one"],
      }),
    ).toEqual({
      ok: true,
      values: { body: "", clientMessageId: "key", attachmentIds: ["att_one"] },
    });
    const invalid = validateSendReplyInput({
      body: "Hello",
      clientMessageId: "key",
      attachmentIds: ["bad/id"],
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(Object.keys(invalid.fields)).toEqual(["attachmentIds"]);
      expect(JSON.stringify(invalid.fields)).not.toContain("bad/id");
    }
  });

  it("rejects a body root reference explicitly without echoing values", () => {
    const unsupported = validateSendReplyInput({
      body: "SECRET_BODY_CANARY",
      clientMessageId: "key",
      rootMessageId: "msg_other_root",
    });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(Object.keys(unsupported.fields).sort()).toEqual(["rootMessageId"]);
      expect(JSON.stringify(unsupported.fields)).not.toContain("SECRET_BODY_CANARY");
      expect(JSON.stringify(unsupported.fields)).not.toContain("msg_other_root");
    }
  });
});

function createThreadSqliteWorkspace(): { db: DatabaseSync; sql: DomainSqlStorage } {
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
    VALUES (1, 'wsp_1', 'Threads Unit Workspace', '${t0}', '${t0}');

    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_ada', 'ada@example.test', 'ada', 'Ada Lovelace', 'hash', '${t0}', '${t0}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob Builder', 'hash', '${t0}', '${t0}');

    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_ada', 'wsp_1', 'admin', 'active', '${t0}', '${t0}'),
      ('usr_bob', 'wsp_1', 'member', 'active', '${t0}', '${t0}');

    INSERT INTO conversations (id, kind, last_sequence, created_at)
    VALUES ('cnv_general', 'channel', 0, '${t0}');

    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
    VALUES ('cnv_general', 'general', 'public', 1, '${t0}');

    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_ada', '${t0}'),
      ('cnv_general', 'usr_bob', '${t0}');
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

describe("Thread Reply per-Member messageSend rate limit", () => {
  const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
  const TIGHT_LIMIT = { maxAttempts: 2, windowSeconds: 60 } as const;

  it("shares the per-Member messageSend window between root Messages and Replies", () => {
    const { sql } = createThreadSqliteWorkspace();

    // 1st attempt: Ada posts a root Message.
    const root = sendMessage(
      sql,
      {
        actingUserId: "usr_ada",
        conversationId: "cnv_general",
        messageId: "msg_root",
        body: "Root",
        attachmentIds: [],
        clientMessageId: "cmid_root",
      },
      TIGHT_LIMIT,
      T0,
    );
    expect(root.status).toBe("created");

    // 2nd attempt: Ada posts a Reply in that Thread, consuming the same bucket.
    const firstReply = sendReply(
      sql,
      {
        actingUserId: "usr_ada",
        conversationId: "cnv_general",
        rootMessageId: "msg_root",
        messageId: "msg_reply_1",
        body: "Reply 1",
        attachmentIds: [],
        clientMessageId: "cmid_reply_1",
      },
      TIGHT_LIMIT,
      T0 + 5_000,
    );
    expect(firstReply.status).toBe("created");

    // 3rd attempt: Ada is rate-limited on Replies until the window elapses.
    expect(
      sendReply(
        sql,
        {
          actingUserId: "usr_ada",
          conversationId: "cnv_general",
          rootMessageId: "msg_root",
          messageId: "msg_reply_2",
          body: "Reply 2 throttled",
          attachmentIds: [],
          clientMessageId: "cmid_reply_2",
        },
        TIGHT_LIMIT,
        T0 + 15_000,
      ),
    ).toEqual({ status: "rate_limited", retryAfterSeconds: 45 });

    // Bob's bucket is independent and unaffected.
    const bobReply = sendReply(
      sql,
      {
        actingUserId: "usr_bob",
        conversationId: "cnv_general",
        rootMessageId: "msg_root",
        messageId: "msg_bob_reply",
        body: "Bob reply",
        attachmentIds: [],
        clientMessageId: "cmid_bob_reply",
      },
      TIGHT_LIMIT,
      T0 + 15_000,
    );
    expect(bobReply.status).toBe("created");

    // Once the window expires, Ada can reply again.
    const recovered = sendReply(
      sql,
      {
        actingUserId: "usr_ada",
        conversationId: "cnv_general",
        rootMessageId: "msg_root",
        messageId: "msg_reply_3",
        body: "Reply after window",
        attachmentIds: [],
        clientMessageId: "cmid_reply_3",
      },
      TIGHT_LIMIT,
      T0 + 60_000,
    );
    expect(recovered.status).toBe("created");
  });
});
