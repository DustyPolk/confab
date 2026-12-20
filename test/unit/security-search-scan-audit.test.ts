import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { formatSearchCursor, parseSearchCursor, parseSearchQuery } from "../../src/shared/search";
import { searchMessages } from "../../src/worker/domain/search";
import {
  indexMessageForSearch,
  removeMessageFromSearchIndex,
  updateMessageSearchIndex,
} from "../../src/worker/domain/search-index";
import { rebuildMessages } from "./search-rebuild-unit";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

/**
 * Search cost benchmark for the Workspace DO, the single writer for the whole
 * deployment. Three Workspace shapes, each at every size in
 * CONFAB_SECURITY_BENCH_SIZES:
 * - `hidden`: every Message sits in a private Channel the searcher has not
 *   joined, so text pages come back empty (the denial-of-service case);
 * - `visible`: every Message sits in #general, which the searcher has joined
 *   (the ordinary case);
 * - `small`: Messages spread over 100 public Channels; the searcher has joined
 *   only the three smallest, which together hold 0.3% of the Messages;
 * - `many`: the searcher has joined MANY_CHANNELS public Channels, which hold
 *   one Message in 1,000; the rest sit in the private Channel (how many
 *   Conversations a Search can afford to name in its FTS5 query).
 * Every Message body contains "status", "roadmap", and "quarterly"; one in
 * 1,000 also contains "zebra"; one in 100 has an attached file `report-N.pdf`.
 *
 * Each query runs RUNS times; the benchmark prints the median, minimum, and
 * maximum, the result count, a hash of the result IDs (so runs at two commits
 * can be compared for identical output), and the query plan of every search
 * statement. It also times re-indexing (edit) and removing (Tombstone) one
 * Message's search entry, each in its own transaction, on RUNS different
 * Messages, a page behind a cursor halfway back in time, and how long
 * Migration 18 and each chunk of its index rebuild take on a schema 17
 * database.
 *
 * Opt-in because it builds large fixtures:
 *   CONFAB_SECURITY_BENCH=1 CONFAB_SKIP_BUILD=1 npx vitest run test/unit/security-search-scan-audit.test.ts --reporter=verbose
 * CONFAB_SECURITY_BENCH_SIZES  comma-separated Message counts (default 100000,300000)
 * CONFAB_SECURITY_BENCH_RUNS   timed runs per measurement (default 7)
 * CONFAB_SECURITY_BENCH_MANY   Channels the searcher joins in the `many` shape (default 50000)
 * CONFAB_SECURITY_BENCH_OUT    optional path; one JSON line per measurement is appended
 */

const SIZES = (process.env.CONFAB_SECURITY_BENCH_SIZES ?? "100000,300000")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isSafeInteger(value) && value > 0);
const RUNS = Number(process.env.CONFAB_SECURITY_BENCH_RUNS ?? 7);
const OUT = process.env.CONFAB_SECURITY_BENCH_OUT;
const T0 = Date.UTC(2026, 0, 1);
const LIMIT = 50;
const SEARCHER = "usr_searcher";
const SMALL_CHANNELS = ["ch097", "ch098", "ch099"] as const;
const MANY_CHANNELS = Number(process.env.CONFAB_SECURITY_BENCH_MANY ?? 50_000);

type Shape = "hidden" | "visible" | "small" | "many";

const QUERIES: Record<Shape, readonly string[]> = {
  hidden: ["status", "roadmap quarterly", "st", '"status update"', "zebra", "from:@author status", "from:@author", "has:attachment", "in:#private"],
  visible: [
    "status",
    "roadmap quarterly",
    "st",
    '"status update"',
    "zebra",
    "report",
    "in:#general status",
    "from:@author status",
    "has:attachment status",
    "from:@author",
    "has:attachment",
    "in:#general",
  ],
  small: ["status", "roadmap quarterly", "st", '"status update"', "zebra", "in:#ch099 status", "from:@author", "has:attachment", "in:#ch099"],
  many: ["status", "zebra", "in:#m00007 status", "from:@author", "has:attachment", "in:#m00007"],
};

interface Fixture {
  readonly db: DatabaseSync;
  readonly sql: DomainSqlStorage;
  readonly plans: Map<string, string[]>;
  recordPlans: boolean;
  readonly buildMs: number;
}

function conversationFor(shape: Shape, index: number): string {
  if (shape === "hidden") return "cnv_private";
  if (shape === "visible") return "cnv_general";
  if (shape === "many") return index % 1000 === 0 ? `cnv_m${String((index / 1000) % MANY_CHANNELS).padStart(5, "0")}` : "cnv_private";
  if (index % 1000 === 0) return `cnv_${SMALL_CHANNELS[(index / 1000) % 3]}`;
  return `cnv_ch${String(index % 97).padStart(3, "0")}`;
}

function messageId(index: number): string {
  return `msg_${String(index).padStart(8, "0")}`;
}

function fixture(shape: Shape, messageCount: number, schemaVersion = Infinity): Fixture {
  const started = performance.now();
  const db = new DatabaseSync(":memory:");
  for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= schemaVersion)) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const statements = new Map<string, StatementSync>();
  const prepare = (query: string): StatementSync => {
    let statement = statements.get(query);
    if (statement === undefined) {
      statement = db.prepare(query);
      statements.set(query, statement);
    }
    return statement;
  };
  const self: Fixture = {
    db,
    plans: new Map(),
    recordPlans: false,
    buildMs: 0,
    sql: {
      exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
        const params = bindings as SQLInputValue[];
        if (self.recordPlans && /^\s*(SELECT|WITH)\b/i.test(query) && query.includes("message_search") && !self.plans.has(query)) {
          const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[];
          self.plans.set(query, plan.map((row) => row.detail));
        }
        if (self.recordPlans && /ORDER BY m\.created_at DESC, m\.id DESC/.test(query) && !self.plans.has(query)) {
          const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[];
          self.plans.set(query, plan.map((row) => row.detail));
        }
        const statement = prepare(query);
        const rows = (statement.columns().length > 0 ? statement.all(...params) : (statement.run(...params), [])) as T[];
        return { toArray: () => rows, one: () => rows[0]! };
      },
    },
  };

  const at = new Date(T0).toISOString();
  db.prepare("INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp', 'Bench', ?, ?)").run(at, at);
  for (const [id, handle] of [["usr_author", "author"], [SEARCHER, "searcher"]] as const) {
    db.prepare(
      "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'h', ?, ?)",
    ).run(id, `${handle}@example.test`, handle, handle, at, at);
    db.prepare(
      "INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp', 'member', 'active', ?, ?)",
    ).run(id, at, at);
  }
  const channels: Array<readonly [string, string, string, readonly string[]]> = [
    ["cnv_general", "general", "public", shape === "small" ? ["usr_author"] : ["usr_author", SEARCHER]],
    ["cnv_private", "private", "private", ["usr_author"]],
  ];
  if (shape === "small") {
    for (let index = 0; index < 100; index += 1) {
      const slug = `ch${String(index).padStart(3, "0")}`;
      const members = (SMALL_CHANNELS as readonly string[]).includes(slug) ? ["usr_author", SEARCHER] : ["usr_author"];
      channels.push([`cnv_${slug}`, slug, "public", members]);
    }
  }
  if (shape === "many") {
    for (let index = 0; index < MANY_CHANNELS; index += 1) {
      channels.push([`cnv_m${String(index).padStart(5, "0")}`, `m${String(index).padStart(5, "0")}`, "public", ["usr_author", SEARCHER]]);
    }
  }
  for (const [id, slug, visibility, members] of channels) {
    db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)").run(id, at);
    db.prepare("INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, ?, ?, ?, ?)").run(
      id,
      slug,
      visibility,
      slug === "general" ? 1 : 0,
      at,
    );
    for (const userId of members) {
      db.prepare("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)").run(id, userId, at);
    }
  }

  const insertMessage = db.prepare(
    `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
     VALUES (?, ?, 'usr_author', ?, ?, ?, NULL, ?)`,
  );
  const insertAttachment = db.prepare(
    `INSERT INTO attachments (id, uploader_id, object_key, filename, content_type, byte_size, status, conversation_id, message_id, position, created_at, expires_at, attached_at)
     VALUES (?, 'usr_author', ?, ?, 'application/pdf', 10, 'attached', ?, ?, 0, ?, ?, ?)`,
  );
  const sequences = new Map<string, number>();
  db.exec("BEGIN");
  for (let index = 1; index <= messageCount; index += 1) {
    const id = messageId(index);
    const conversationId = conversationFor(shape, index);
    const sequence = (sequences.get(conversationId) ?? 0) + 1;
    sequences.set(conversationId, sequence);
    const body = `status update number ${index} about the quarterly roadmap${index % 1000 === 7 ? " zebra" : ""}`;
    const createdAt = new Date(T0 + index * 1_000).toISOString();
    insertMessage.run(id, conversationId, sequence, body, `cm_${index}`, createdAt);
    const hasAttachments = index % 100 === 3;
    if (hasAttachments) {
      insertAttachment.run(`att_${index}`, `objects/${index}`, `report-${index}.pdf`, conversationId, id, createdAt, createdAt, createdAt);
    }
    indexMessageForSearch(self.sql, { messageId: id, conversationId, body, hasAttachments });
  }
  for (const [conversationId, sequence] of sequences) {
    db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?").run(sequence, conversationId);
  }
  db.exec("COMMIT");
  return Object.assign(self, { buildMs: performance.now() - started });
}

interface Stats {
  readonly median: number;
  readonly min: number;
  readonly max: number;
}

function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)]!, min: sorted[0]!, max: sorted[sorted.length - 1]! };
}

function report(record: Record<string, unknown>): void {
  console.log(`[search-bench] ${JSON.stringify(record)}`);
  if (OUT !== undefined) appendFileSync(OUT, `${JSON.stringify(record)}\n`);
}

function timeSearch(f: Fixture, shape: Shape, messages: number, q: string, page: 1 | 2 | "deep"): string | null {
  const parsed = parseSearchQuery(q);
  if (!parsed.ok) throw new Error(parsed.message);
  const rate = { maxAttempts: 1_000_000_000, windowSeconds: 60 };
  let before = null;
  if (page === "deep") {
    // A cursor halfway back in time, as a client could send directly.
    const middle = Math.floor(messages / 2);
    before = { createdAt: new Date(T0 + middle * 1_000).toISOString(), messageId: messageId(middle) };
  } else if (page === 2) {
    const first = searchMessages(f.sql, { actingUserId: SEARCHER, parsed: parsed.value, before: null, limit: LIMIT }, rate);
    if (first.status !== "ok" || first.nextCursor === null) return null;
    before = parseSearchCursor(first.nextCursor);
  }
  f.plans.clear();
  const samples: number[] = [];
  let ids: string[] = [];
  let nextCursor: string | null = null;
  // Run 0 warms the statement cache and records plans; it is not timed.
  for (let run = 0; run <= RUNS; run += 1) {
    f.recordPlans = run === 0;
    const started = performance.now();
    const result = searchMessages(f.sql, { actingUserId: SEARCHER, parsed: parsed.value, before, limit: LIMIT }, rate);
    const elapsed = performance.now() - started;
    f.recordPlans = false;
    if (run > 0) samples.push(elapsed);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") continue;
    ids = result.results.map((item) => item.messageId);
    nextCursor = result.nextCursor;
  }
  // Every result must be readable to the searcher and newest-first.
  const sorted = [...ids].sort().reverse();
  expect(ids).toEqual(sorted);
  const resultHash = createHash("sha256").update(`${ids.join(",")}|${nextCursor ?? ""}`).digest("hex").slice(0, 16);
  report({
    kind: "search",
    shape,
    messages,
    q,
    page: page === "deep" ? 2 : page,
    deep: page === "deep",
    runs: samples.length,
    ...stats(samples),
    count: ids.length,
    hasMore: nextCursor !== null,
    resultHash,
    plans: [...f.plans.values()],
  });
  return nextCursor;
}

function timeIndexWrites(f: Fixture, shape: Shape, messages: number): void {
  const edit: number[] = [];
  const remove: number[] = [];
  for (let run = 0; run < RUNS + 1; run += 1) {
    const editIndex = Math.floor(messages / 2) + run * 2;
    const removeIndex = editIndex + 1;
    const editConversation = conversationFor(shape, editIndex);
    const editBody = `edited status ${editIndex}`;
    f.db.prepare("UPDATE messages SET body = ?, edited_at = ? WHERE id = ?").run(editBody, new Date(T0).toISOString(), messageId(editIndex));
    let started = performance.now();
    f.db.exec("BEGIN");
    updateMessageSearchIndex(f.sql, { messageId: messageId(editIndex), conversationId: editConversation, body: editBody });
    f.db.exec("COMMIT");
    if (run > 0) edit.push(performance.now() - started);

    f.db.prepare("UPDATE messages SET body = '', deleted_at = ? WHERE id = ?").run(new Date(T0).toISOString(), messageId(removeIndex));
    started = performance.now();
    f.db.exec("BEGIN");
    removeMessageFromSearchIndex(f.sql, messageId(removeIndex));
    f.db.exec("COMMIT");
    if (run > 0) remove.push(performance.now() - started);
  }
  report({ kind: "index-write", op: "edit", shape, messages, runs: edit.length, ...stats(edit) });
  report({ kind: "index-write", op: "delete", shape, messages, runs: remove.length, ...stats(remove) });
}

/**
 * Times Migration 18 itself, then its index rebuild in the Workspace's
 * chunks of 10,000 Messages, each its own transaction: the longest chunk is
 * the longest the rebuild holds the Workspace DO at once.
 */
function timeRebuild(messages: number): void {
  const latest = MIGRATIONS[MIGRATIONS.length - 1]!;
  if (latest.version !== 18) return;
  const migration: number[] = [];
  const longestChunk: number[] = [];
  const total: number[] = [];
  for (let run = 0; run < Math.min(RUNS, 3); run += 1) {
    const f = fixture("small", messages, 17);
    try {
      let started = performance.now();
      f.db.exec("BEGIN");
      for (const statement of latest.statements) f.db.exec(statement);
      f.db.exec("COMMIT");
      migration.push(performance.now() - started);
      const rebuildStarted = performance.now();
      let longest = 0;
      for (let finished = false; !finished; ) {
        started = performance.now();
        f.db.exec("BEGIN");
        finished = rebuildMessages(f.sql, 10_000);
        f.db.exec("COMMIT");
        longest = Math.max(longest, performance.now() - started);
      }
      longestChunk.push(longest);
      total.push(performance.now() - rebuildStarted);
    } finally {
      f.db.close();
    }
  }
  report({ kind: "migration", op: "migration 18", shape: "small", messages, runs: migration.length, ...stats(migration) });
  report({ kind: "migration", op: "rebuild, longest chunk", shape: "small", messages, runs: longestChunk.length, ...stats(longestChunk) });
  report({ kind: "migration", op: "rebuild, total", shape: "small", messages, runs: total.length, ...stats(total) });
}

describe.skipIf(process.env.CONFAB_SECURITY_BENCH !== "1")("security audit: search scan cost", () => {
  for (const messages of SIZES) {
    it(`measures how long Migration 18 and each chunk of its index rebuild hold the Workspace DO (${messages} Messages)`, () => {
      timeRebuild(messages);
    }, 3_600_000);
    for (const shape of ["hidden", "visible", "small", "many"] as const) {
      it(`measures how long Search and index writes hold the Workspace DO (${shape}, ${messages} Messages)`, () => {
        const f = fixture(shape, messages);
        try {
          report({ kind: "fixture", shape, messages, buildMs: Math.round(f.buildMs) });
          for (const q of QUERIES[shape]) {
            const next = timeSearch(f, shape, messages, q, 1);
            if (next !== null && (q === "status" || q === "in:#general")) {
              timeSearch(f, shape, messages, q, 2);
              timeSearch(f, shape, messages, q, "deep");
            }
          }
          timeIndexWrites(f, shape, messages);
          // Sanity: the cursor format the benchmark pages with is the API's.
          expect(formatSearchCursor({ createdAt: new Date(T0).toISOString(), messageId: "msg_1" })).toContain("|");
        } finally {
          f.db.close();
        }
      }, 3_600_000);
    }
  }
});
