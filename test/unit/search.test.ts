import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  SEARCH_PAGE_DEFAULT_LIMIT,
  SEARCH_PAGE_MAX_LIMIT,
  SEARCH_QUERY_MAX_LENGTH,
  buildSearchMatchHighlights,
  formatSearchCursor,
  parseSearchCursor,
  parseSearchPageQuery,
  parseSearchQuery,
  splitTextWithHighlights,
  updateSearchQueryFilter,
} from "../../src/shared/search";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { deleteMessage, editMessage, sendMessage } from "../../src/worker/domain/messages";
import { searchMessages } from "../../src/worker/domain/search";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { sendReply } from "../../src/worker/domain/threads";
import { MIGRATIONS } from "../../src/worker/migrations";

describe("parseSearchQuery", () => {
  it("extracts inline filters (case-insensitive) alongside prefix terms and quoted phrases", () => {
    const parsed = parseSearchQuery('IN:#General FROM:@Ada has:Attachment deploy "rollout checklist"');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.filters).toEqual({
      channelSlug: "general",
      fromHandle: "ada",
      hasAttachment: true,
      conflicting: false,
    });
    expect(parsed.value.terms).toEqual([
      { kind: "term", value: "deploy" },
      { kind: "phrase", value: "rollout checklist" },
    ]);
    expect(parsed.value.ftsQuery).toBe('"deploy"* "rollout checklist"');
  });

  it("accepts in:slug and from:handle without # or @ prefixes", () => {
    const parsed = parseSearchQuery("in:engineering from:bob_1 status");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.filters).toEqual({
      channelSlug: "engineering",
      fromHandle: "bob_1",
      hasAttachment: false,
      conflicting: false,
    });
    expect(parsed.value.ftsQuery).toBe('"status"*');
  });

  it("supports filter-only queries with no FTS5 MATCH expression", () => {
    const parsed = parseSearchQuery("in:#general has:attachment");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.filters).toEqual({
      channelSlug: "general",
      fromHandle: null,
      hasAttachment: true,
      conflicting: false,
    });
    expect(parsed.value.terms).toEqual([]);
    expect(parsed.value.ftsQuery).toBeNull();
  });

  it("handles duplicate identical filters idempotently and flags conflicting filters deterministically", () => {
    const same = parseSearchQuery("in:#general in:GENERAL from:@ada from:ada");
    expect(same.ok).toBe(true);
    if (same.ok) {
      expect(same.value.filters.channelSlug).toBe("general");
      expect(same.value.filters.fromHandle).toBe("ada");
      expect(same.value.filters.conflicting).toBe(false);
    }

    const conflictChannel = parseSearchQuery("in:#general in:#random hello");
    expect(conflictChannel.ok).toBe(true);
    if (conflictChannel.ok) {
      expect(conflictChannel.value.filters.conflicting).toBe(true);
    }

    const conflictAuthor = parseSearchQuery("from:@ada from:@bob hello");
    expect(conflictAuthor.ok).toBe(true);
    if (conflictAuthor.ok) {
      expect(conflictAuthor.value.filters.conflicting).toBe(true);
    }
  });

  it("does not append wildcard * to 1-character plain terms or quoted phrases", () => {
    const parsed = parseSearchQuery('a "exact" bb');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.ftsQuery).toBe('"a" "exact" "bb"*');
  });

  it("treats filter-looking text inside quotes as literal phrase text", () => {
    const parsed = parseSearchQuery('"in:#general" "from:@ada"');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.filters).toEqual({
      channelSlug: null,
      fromHandle: null,
      hasAttachment: false,
      conflicting: false,
    });
    expect(parsed.value.ftsQuery).toBe('"in:#general" "from:@ada"');
  });

  it("rejects empty, whitespace-only, empty-quote-only, and over-length queries", () => {
    for (const bad of ["", "   ", '""', '  "  "  ', "a".repeat(SEARCH_QUERY_MAX_LENGTH + 1)]) {
      const result = parseSearchQuery(bad);
      expect(result.ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseSearchQuery("a".repeat(SEARCH_QUERY_MAX_LENGTH)).ok).toBe(true);
  });

  it("safely escapes arbitrary punctuation, FTS5 operators, unbalanced quotes, and NUL bytes for real SQLite FTS5", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE VIRTUAL TABLE fts USING fts5(message_id UNINDEXED, conversation_id UNINDEXED, body, attachment_names, tokenize='unicode61')",
      );
      db.prepare("INSERT INTO fts VALUES (?, ?, ?, ?)").run(
        "m1",
        "c1",
        'NEAR NOT AND OR v0.2 C++ foo-bar (hello) ^caret col:val "quoted" report_2026.pdf',
        "spec-v2.pdf",
      );

      const nastyQueries = [
        "NEAR",
        "NOT",
        "AND OR NOT",
        "body:secret",
        "^start",
        'unbalanced "quote here',
        'foo"bar',
        "***",
        "---",
        "((()))",
        "v0.2 C++ foo-bar",
        "spec-v2.pdf",
        "hello\u0000world",
        "in: from: has:unknown",
        "foo* bar:baz -neg +pos",
      ];

      const stmt = db.prepare("SELECT message_id FROM fts WHERE fts MATCH ?");
      for (const raw of nastyQueries) {
        const parsed = parseSearchQuery(raw);
        expect(parsed.ok, raw).toBe(true);
        if (!parsed.ok || parsed.value.ftsQuery === null) continue;
        expect(() => stmt.all(parsed.value.ftsQuery!), raw).not.toThrow();
      }

      // Specific matches succeed.
      const v02 = parseSearchQuery("v0.2");
      expect(v02.ok && v02.value.ftsQuery !== null && stmt.all(v02.value.ftsQuery).length).toBe(1);
      const att = parseSearchQuery("spec-v2");
      expect(att.ok && att.value.ftsQuery !== null && stmt.all(att.value.ftsQuery).length).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("parseSearchPageQuery and Search cursors", () => {
  it("formats and parses stable (createdAt, messageId) cursors", () => {
    const cursor = { createdAt: "2026-12-17T12:00:00.000Z", messageId: "msg_abc123" };
    const formatted = formatSearchCursor(cursor);
    expect(parseSearchCursor(formatted)).toEqual(cursor);
    for (const invalid of ["", "not-a-cursor", "bad-date|msg_1", "2026-12-17T12:00:00.000Z|", "|msg_1"]) {
      expect(parseSearchCursor(invalid), invalid).toBeNull();
    }
  });

  it("defaults limit to 25, caps at 50, and validates q, before, and limit", () => {
    const okDefault = parseSearchPageQuery({ q: "hello" });
    expect(okDefault.ok).toBe(true);
    if (okDefault.ok) {
      expect(okDefault.values.limit).toBe(SEARCH_PAGE_DEFAULT_LIMIT);
      expect(okDefault.values.before).toBeNull();
    }

    const okCapped = parseSearchPageQuery({ q: "hello", limit: "999" });
    expect(okCapped.ok).toBe(true);
    if (okCapped.ok) {
      expect(okCapped.values.limit).toBe(SEARCH_PAGE_MAX_LIMIT);
    }

    const bad = parseSearchPageQuery({ q: "   ", before: "bad", limit: "0" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.fields.q).toBeDefined();
      expect(bad.fields.before).toBeDefined();
      expect(bad.fields.limit).toBeDefined();
    }
  });
});

describe("buildSearchMatchHighlights and splitTextWithHighlights", () => {
  it("produces non-overlapping plain-text ranges for body terms, quoted phrases, and Attachment filenames", () => {
    const parsed = parseSearchQuery('depl "rollout plan" runbook');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const highlights = buildSearchMatchHighlights(
      "Check the deployment rollout plan before shipping.",
      [
        { id: "att_1", filename: "runbook-v2.pdf" },
        { id: "att_2", filename: "diagram.png" },
      ],
      parsed.value.terms,
    );

    expect(highlights.bodyExcerpt).toBe("Check the deployment rollout plan before shipping.");
    const bodySegments = splitTextWithHighlights(highlights.bodyExcerpt, highlights.bodyRanges);
    expect(bodySegments.filter((segment) => segment.highlighted).map((segment) => segment.text)).toEqual([
      "deployment",
      "rollout plan",
    ]);

    expect(highlights.attachments).toHaveLength(1);
    expect(highlights.attachments[0]!.attachmentId).toBe("att_1");
    const attSegments = splitTextWithHighlights(
      highlights.attachments[0]!.filename,
      highlights.attachments[0]!.ranges,
    );
    expect(attSegments.filter((segment) => segment.highlighted).map((segment) => segment.text)).toEqual([
      "runbook",
    ]);
  });

  it("centers long body excerpts around the first match with valid in-bounds ranges", () => {
    const parsed = parseSearchQuery("needle");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const longBody = `${"alpha ".repeat(80)}found the needle right here${" omega".repeat(80)}`;
    const highlights = buildSearchMatchHighlights(longBody, [], parsed.value.terms);
    expect(highlights.bodyExcerpt.length).toBeLessThanOrEqual(244);
    expect(highlights.bodyExcerpt).toContain("needle");
    expect(highlights.bodyRanges).toHaveLength(1);
    const range = highlights.bodyRanges[0]!;
    expect(highlights.bodyExcerpt.slice(range.start, range.end)).toBe("needle");
  });

  it("updates query filter tokens cleanly for UI filter controls", () => {
    expect(updateSearchQueryFilter("deploy", { channelSlug: "general" })).toBe("in:#general deploy");
    expect(updateSearchQueryFilter("in:#general deploy", { channelSlug: "ops" })).toBe(
      "in:#ops deploy",
    );
    expect(updateSearchQueryFilter("in:#ops deploy", { channelSlug: null })).toBe("deploy");
    expect(updateSearchQueryFilter("deploy", { fromHandle: "ada", hasAttachment: true })).toBe(
      "from:@ada has:attachment deploy",
    );
    expect(
      updateSearchQueryFilter("from:@ada has:attachment deploy", { hasAttachment: false }),
    ).toBe("from:@ada deploy");
  });
});

function createSearchTestDb(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      if (/^\s*(SELECT|WITH)\b/i.test(query)) {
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

describe("searchMessages and atomic FTS5 index maintenance (node:sqlite)", () => {
  it("indexes root Messages, DMs, Replies, and Attachment filenames, updates on edit, removes on Tombstone, and enforces ADR-0003 and rate limits", () => {
    const { db, sql } = createSearchTestDb();
    try {
      const baseMs = Date.UTC(2026, 11, 17, 12, 0, 0);
      const nowIso = new Date(baseMs).toISOString();
      const expiresIso = new Date(baseMs + 86_400_000).toISOString();
      db.exec(`
        INSERT INTO workspace (singleton, id, name, created_at, updated_at)
        VALUES (1, 'wsp_1', 'Search Unit Workspace', '${nowIso}', '${nowIso}');
        INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
          ('usr_admin', 'admin@example.test', 'admin', 'Admin User', 'hash', '${nowIso}', '${nowIso}'),
          ('usr_bob', 'bob@example.test', 'bob', 'Bob User', 'hash', '${nowIso}', '${nowIso}'),
          ('usr_carol', 'carol@example.test', 'carol', 'Carol User', 'hash', '${nowIso}', '${nowIso}');
        INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
          ('usr_admin', 'wsp_1', 'admin', 'active', '${nowIso}', '${nowIso}'),
          ('usr_bob', 'wsp_1', 'member', 'active', '${nowIso}', '${nowIso}'),
          ('usr_carol', 'wsp_1', 'member', 'active', '${nowIso}', '${nowIso}');
        INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
          ('cnv_general', 'channel', 0, '${nowIso}'),
          ('cnv_priv', 'channel', 0, '${nowIso}'),
          ('cnv_pub_unjoined', 'channel', 0, '${nowIso}');
        INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
          ('cnv_general', 'general', 'public', 1, '${nowIso}'),
          ('cnv_priv', 'secret', 'private', 0, '${nowIso}'),
          ('cnv_pub_unjoined', 'ops', 'public', 0, '${nowIso}');
        INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
          ('cnv_general', 'usr_admin', '${nowIso}'),
          ('cnv_general', 'usr_bob', '${nowIso}'),
          ('cnv_general', 'usr_carol', '${nowIso}'),
          ('cnv_priv', 'usr_bob', '${nowIso}'),
          ('cnv_pub_unjoined', 'usr_bob', '${nowIso}');
        INSERT INTO attachments (
          id, uploader_id, object_key, filename, content_type, byte_size, status,
          conversation_id, message_id, position, created_at, expires_at, attached_at
        ) VALUES (
          'att_runbook', 'usr_admin', 'attachments/r1', 'quarterly-runbook.pdf', 'application/pdf',
          128, 'pending', NULL, NULL, NULL, '${nowIso}', '${expiresIso}', NULL
        );
      `);

      const generousLimit = { maxAttempts: 100, windowSeconds: 60 };

      // 1. Root Message with Attachment in #general
      const root = sendMessage(
        sql,
        {
          actingUserId: "usr_admin",
          conversationId: "cnv_general",
          messageId: "msg_root",
          body: "Alpha deployment kickoff",
          attachmentIds: ["att_runbook"],
          clientMessageId: "cid_root",
        },
        generousLimit,
        baseMs + 1_000,
      );
      expect(root.status).toBe("created");

      // 2. Reply in #general
      const reply = sendReply(
        sql,
        {
          actingUserId: "usr_bob",
          conversationId: "cnv_general",
          rootMessageId: "msg_root",
          messageId: "msg_reply",
          body: "Alpha staging reply confirmed",
          attachmentIds: [],
          clientMessageId: "cid_reply",
        },
        generousLimit,
        baseMs + 2_000,
      );
      expect(reply.status).toBe("created");

      // 3. Private Channel Message by Bob (Admin is NOT a member — ADR-0003)
      const priv = sendMessage(
        sql,
        {
          actingUserId: "usr_bob",
          conversationId: "cnv_priv",
          messageId: "msg_priv",
          body: "Alpha secret vault note",
          attachmentIds: [],
          clientMessageId: "cid_priv",
        },
        generousLimit,
        baseMs + 3_000,
      );
      expect(priv.status).toBe("created");

      // 4. Unjoined public Channel Message by Bob
      const pubUnjoined = sendMessage(
        sql,
        {
          actingUserId: "usr_bob",
          conversationId: "cnv_pub_unjoined",
          messageId: "msg_ops",
          body: "Alpha ops rotation",
          attachmentIds: [],
          clientMessageId: "cid_ops",
        },
        generousLimit,
        baseMs + 4_000,
      );
      expect(pubUnjoined.status).toBe("created");

      // 5. DM between Bob and Carol (Admin is NOT a participant — ADR-0003)
      const dm = sendDirectMessage(
        sql,
        {
          actingUserId: "usr_bob",
          recipientUserId: "usr_carol",
          conversationId: "cnv_dm_bc",
          messageId: "msg_dm",
          body: "Alpha private dm whisper",
          attachmentIds: [],
          clientMessageId: "cid_dm",
        },
        generousLimit,
        baseMs + 5_000,
      );
      expect(dm.status).toBe("created");

      const runSearch = (actingUserId: string, q: string, limit = 25, rateLimit = generousLimit) => {
        const parsed = parseSearchQuery(q);
        if (!parsed.ok) throw new Error(parsed.message);
        return searchMessages(
          sql,
          { actingUserId, parsed: parsed.value, before: null, limit },
          rateLimit,
          baseMs + 10_000,
        );
      };

      // Admin sees ONLY #general messages (newest-first: reply then root), never private/unjoined/DM.
      const adminAlpha = runSearch("usr_admin", "alpha");
      expect(adminAlpha.status).toBe("ok");
      if (adminAlpha.status !== "ok") return;
      expect(adminAlpha.results.map((item) => item.messageId)).toEqual(["msg_reply", "msg_root"]);
      expect(adminAlpha.results[0]!.thread).toMatchObject({
        rootMessageId: "msg_root",
        rootSequence: 1,
        rootDeleted: false,
      });

      // Bob sees all 5 conversations he belongs to, newest-first.
      const bobAlpha = runSearch("usr_bob", "alpha");
      expect(bobAlpha.status).toBe("ok");
      if (bobAlpha.status === "ok") {
        expect(bobAlpha.results.map((item) => item.messageId)).toEqual([
          "msg_dm",
          "msg_ops",
          "msg_priv",
          "msg_reply",
          "msg_root",
        ]);
      }

      // Attachment filename search works.
      const byFile = runSearch("usr_admin", "runbook");
      expect(byFile.status === "ok" && byFile.results.map((item) => item.messageId)).toEqual([
        "msg_root",
      ]);

      // Zero-leak filters for unknown/unjoined channels and unknown handle.
      for (const zeroLeak of ["in:#secret alpha", "in:#ops alpha", "in:#nope alpha", "from:@ghost alpha"]) {
        const res = runSearch("usr_admin", zeroLeak);
        expect(res, zeroLeak).toEqual({
          status: "ok",
          query: zeroLeak,
          results: [],
          nextCursor: null,
        });
      }

      // Edit updates FTS5 body immediately while keeping Attachment filename searchable.
      const edited = editMessage(
        sql,
        { actingUserId: "usr_admin", messageId: "msg_root", body: "Beta launch complete" },
        generousLimit,
        baseMs + 11_000,
      );
      expect(edited.status).toBe("edited");
      const oldTerm = runSearch("usr_admin", "kickoff");
      expect(oldTerm.status === "ok" && oldTerm.results).toEqual([]);
      const newTerm = runSearch("usr_admin", "beta");
      expect(newTerm.status === "ok" && newTerm.results.map((item) => item.messageId)).toEqual([
        "msg_root",
      ]);
      const fileStillMatches = runSearch("usr_admin", "quarterly");
      expect(fileStillMatches.status === "ok" && fileStillMatches.results.map((item) => item.messageId)).toEqual([
        "msg_root",
      ]);

      // Tombstone removes FTS5 row immediately.
      const deleted = deleteMessage(
        sql,
        { actingUserId: "usr_admin", messageId: "msg_root" },
        baseMs + 12_000,
      );
      expect(deleted.status).toBe("deleted");
      const afterDelete = runSearch("usr_admin", "beta");
      expect(afterDelete.status === "ok" && afterDelete.results).toEqual([]);
      const fileAfterDelete = runSearch("usr_admin", "quarterly");
      expect(fileAfterDelete.status === "ok" && fileAfterDelete.results).toEqual([]);

      // Rate limiting enforces per-Member search quota.
      const tightLimit = { maxAttempts: 1, windowSeconds: 60 };
      const firstHit = runSearch("usr_carol", "alpha", 25, tightLimit);
      expect(firstHit.status).toBe("ok");
      const secondHit = runSearch("usr_carol", "alpha", 25, tightLimit);
      expect(secondHit).toEqual({ status: "rate_limited", retryAfterSeconds: 60 });
    } finally {
      db.close();
    }
  });
});

describe("searchMessages work stays inside the caller's Conversations", () => {
  // Page queries read index entries, or Messages directly for a sparse filter.
  const PAGE_QUERY_MARKERS = ["FROM message_search_index f", "m.search_key AS search_key"];
  const baseMs = Date.UTC(2026, 11, 18, 9, 0, 0);
  const generousLimit = { maxAttempts: 100, windowSeconds: 60 };

  /**
   * Builds a Workspace where Carol has joined only #general and Bob also
   * belongs to #secret, and records the query plan of each Search page query.
   */
  function setup() {
    const { db, sql } = createSearchTestDb();
    const nowIso = new Date(baseMs).toISOString();
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_1', 'Search Plan Workspace', '${nowIso}', '${nowIso}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
        ('usr_bob', 'bob@example.test', 'bob', 'Bob User', 'hash', '${nowIso}', '${nowIso}'),
        ('usr_carol', 'carol@example.test', 'carol', 'Carol User', 'hash', '${nowIso}', '${nowIso}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
        ('usr_bob', 'wsp_1', 'member', 'active', '${nowIso}', '${nowIso}'),
        ('usr_carol', 'wsp_1', 'member', 'active', '${nowIso}', '${nowIso}');
      INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
        ('cnv_general', 'channel', 0, '${nowIso}'),
        ('cnv_secret', 'channel', 0, '${nowIso}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
        ('cnv_general', 'general', 'public', 1, '${nowIso}'),
        ('cnv_secret', 'secret', 'private', 0, '${nowIso}');
      INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
        ('cnv_general', 'usr_bob', '${nowIso}'),
        ('cnv_general', 'usr_carol', '${nowIso}'),
        ('cnv_secret', 'usr_bob', '${nowIso}');
    `);
    const posts = [
      ["cnv_secret", "msg_secret_1", "rollout plan for the vault"],
      ["cnv_general", "msg_general_1", "rollout plan for everyone"],
      ["cnv_secret", "msg_secret_2", "rollout plan revised"],
    ] as const;
    posts.forEach(([conversationId, messageId, body], index) => {
      const sent = sendMessage(
        sql,
        { actingUserId: "usr_bob", conversationId, messageId, body, attachmentIds: [], clientMessageId: `cid_${messageId}` },
        generousLimit,
        baseMs + (index + 1) * 1_000,
      );
      expect(sent.status).toBe("created");
    });

    const plans: string[][] = [];
    const matches: string[] = [];
    const recording: DomainSqlStorage = {
      exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
        if (PAGE_QUERY_MARKERS.some((marker) => query.includes(marker))) {
          const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(bindings as SQLInputValue[])) as {
            detail: string;
          }[];
          plans.push(plan.map((row) => row.detail));
          matches.push(String(bindings[0]));
        }
        return sql.exec<T>(query, ...bindings);
      },
    };
    const search = (actingUserId: string, q: string) => {
      const parsed = parseSearchQuery(q);
      if (!parsed.ok) throw new Error(parsed.message);
      plans.length = 0;
      matches.length = 0;
      const result = searchMessages(
        recording,
        { actingUserId, parsed: parsed.value, before: null, limit: 25 },
        generousLimit,
        baseMs + 10_000,
      );
      if (result.status !== "ok") throw new Error(`search returned ${result.status}`);
      expect(plans.length).toBeLessThanOrEqual(1);
      return {
        ids: result.results.map((item) => item.messageId),
        pageQueries: plans.length,
        plan: plans[0] ?? [],
        match: matches[0] ?? "",
      };
    };
    const indexMatches = (match: string) =>
      (db.prepare("SELECT count(*) AS n FROM message_search_index WHERE message_search_index MATCH ?").get(match) as { n: number }).n;
    return { db, search, indexMatches };
  }

  it("asks FTS5 only for matches in the caller's Conversations and reads one page in index order", () => {
    const { db, search, indexMatches } = setup();
    try {
      const bob = search("usr_bob", "rollout");
      expect(bob.ids).toEqual(["msg_secret_2", "msg_general_1", "msg_secret_1"]);
      expect(indexMatches(bob.match)).toBe(3);

      const carol = search("usr_carol", "rollout");
      expect(carol.ids).toEqual(["msg_general_1"]);
      // The FTS5 query itself selects only Carol's readable matches, so the
      // two #secret matches are never visited, let alone looked up.
      expect(indexMatches(carol.match)).toBe(1);
      // FTS5 drives the page in search key order and each Message is found by
      // key; SQLite sorts nothing, and only the page itself is sorted after.
      const { plan } = carol;
      const ftsScan = plan.findIndex((detail) => /^SCAN f VIRTUAL TABLE INDEX \d+:M/.test(detail));
      const messageLookup = plan.findIndex((detail) => detail.startsWith("SEARCH m USING INDEX messages_search_key_idx"));
      expect(ftsScan, plan.join("\n")).toBeGreaterThanOrEqual(0);
      expect(messageLookup, plan.join("\n")).toBeGreaterThan(ftsScan);
      expect(plan, plan.join("\n")).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    } finally {
      db.close();
    }
  });

  it("reaches Messages only through the caller's Conversations when there is no text query", () => {
    const { db, search, indexMatches } = setup();
    try {
      // Sparse filters read Messages through the author or Attachment index;
      // neither path scans the Messages table.
      for (const q of ["from:@bob", "has:attachment", "in:#general from:@bob", "in:#general"]) {
        const { ids, plan } = search("usr_carol", q);
        expect(ids, q).toEqual(q === "has:attachment" ? [] : ["msg_general_1"]);
        expect(plan.some((detail) => /^SEARCH (m|f)\b/.test(detail) || /^SCAN f\b/.test(detail)), `${q}\n${plan.join("\n")}`).toBe(true);
        expect(plan.some((detail) => /^SCAN m\b/.test(detail)), `${q}\n${plan.join("\n")}`).toBe(false);
      }
      // A Channel filter alone walks only that Channel's index entries.
      const general = search("usr_carol", "in:#general");
      expect(indexMatches(general.match)).toBe(1);
      // A Channel the caller cannot read is not even queried.
      expect(search("usr_carol", "in:#secret rollout")).toMatchObject({ ids: [], pageQueries: 0 });
    } finally {
      db.close();
    }
  });
});
