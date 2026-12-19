import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { parseSearchQuery } from "../../src/shared/search";
import { searchMessages } from "../../src/worker/domain/search";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

/**
 * Search cost benchmark for the Workspace DO, the single writer for the whole
 * deployment. Two shapes:
 * - `hidden`: every Message sits in a private Channel the searcher has not
 *   joined, so each page comes back empty (the denial-of-service case from the
 *   security audit);
 * - `visible`: every Message sits in #general, which the searcher has joined
 *   (the ordinary case, to check the fix does not slow normal search).
 * Prints the median of RUNS timings and the page query's plan for each query.
 *
 * Opt-in because it builds a large fixture:
 *   TEAM_CHAT_SECURITY_BENCH=1 TEAM_CHAT_SKIP_BUILD=1 npx vitest run test/unit/security-search-scan-audit.test.ts
 * Set TEAM_CHAT_SECURITY_BENCH_MESSAGES to change the fixture size (default 300000).
 */

const MESSAGE_COUNT = Number(process.env.TEAM_CHAT_SECURITY_BENCH_MESSAGES ?? 300_000);
const RUNS = 5;
const T0 = Date.UTC(2026, 0, 1);
const QUERIES = ["status", "roadmap quarterly", "st", "from:@victim", "has:attachment", "in:#general status"];

type Shape = "hidden" | "visible";

function fixture(shape: Shape): { sql: DomainSqlStorage; plans: Map<string, string[]> } {
  const db = new DatabaseSync(":memory:");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const at = new Date(T0).toISOString();
  db.prepare("INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp', 'Bench', ?, ?)").run(at, at);
  for (const [id, handle] of [["usr_victim", "victim"], ["usr_attacker", "attacker"]] as const) {
    db.prepare(
      "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'h', ?, ?)",
    ).run(id, `${handle}@example.test`, handle, handle, at, at);
    db.prepare(
      "INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp', 'member', 'active', ?, ?)",
    ).run(id, at, at);
  }
  for (const [id, slug, visibility, members] of [
    ["cnv_general", "general", "public", ["usr_victim", "usr_attacker"]],
    ["cnv_private", "private", "private", ["usr_victim"]],
  ] as const) {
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
  const conversationId = shape === "hidden" ? "cnv_private" : "cnv_general";
  const insertMessage = db.prepare(
    `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
     VALUES (?, ?, 'usr_victim', ?, ?, ?, NULL, ?)`,
  );
  const insertFts = db.prepare(
    "INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES (?, ?, ?, '')",
  );
  db.exec("BEGIN");
  for (let index = 1; index <= MESSAGE_COUNT; index += 1) {
    const id = `msg_${String(index).padStart(8, "0")}`;
    const body = `status update number ${index} about the quarterly roadmap`;
    insertMessage.run(id, conversationId, index, body, `cm_${index}`, new Date(T0 + index * 1_000).toISOString());
    insertFts.run(id, conversationId, body);
  }
  db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?").run(MESSAGE_COUNT, conversationId);
  db.exec("COMMIT");

  const plans = new Map<string, string[]>();
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const params = bindings as SQLInputValue[];
      if (query.includes("ORDER BY m.created_at DESC, m.id DESC") && !plans.has(query)) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[];
        plans.set(query, plan.map((row) => row.detail));
      }
      const statement = db.prepare(query);
      const rows = (statement.columns().length > 0 ? statement.all(...params) : (statement.run(...params), [])) as T[];
      return { toArray: () => rows, one: () => rows[0]! };
    },
  };
  return { sql, plans };
}

describe.skipIf(process.env.TEAM_CHAT_SECURITY_BENCH !== "1")("security audit: search scan cost", () => {
  for (const shape of ["hidden", "visible"] as const) {
    it(`measures how long one Search page holds the Workspace DO (${shape})`, () => {
      const { sql, plans } = fixture(shape);
      const rate = { maxAttempts: 1_000_000, windowSeconds: 60 };
      for (const q of QUERIES) {
        const parsed = parseSearchQuery(q);
        if (!parsed.ok) throw new Error(parsed.message);
        plans.clear();
        const samples: number[] = [];
        for (let run = 0; run < RUNS; run += 1) {
          const started = performance.now();
          const result = searchMessages(sql, { actingUserId: "usr_attacker", parsed: parsed.value, before: null, limit: 50 }, rate);
          samples.push(performance.now() - started);
          expect(result.status).toBe("ok");
          if (result.status !== "ok") continue;
          const expected = shape === "hidden" || q === "has:attachment" ? 0 : 50;
          expect(result.results).toHaveLength(expected);
        }
        samples.sort((a, b) => a - b);
        const median = samples[Math.floor(RUNS / 2)]!;
        console.log(`[search-scan] shape=${shape} messages=${MESSAGE_COUNT} runs=${RUNS} q=${JSON.stringify(q)} median=${median.toFixed(1)}ms`);
        for (const detail of [...plans.values()].flat()) {
          console.log(`[search-plan]   ${detail}`);
        }
      }
    }, 600_000);
  }
});
