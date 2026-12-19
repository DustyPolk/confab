import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { parseSearchQuery } from "../../src/shared/search";
import { searchMessages } from "../../src/worker/domain/search";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

/**
 * Security audit PoC (denial of service): a Member who can see almost nothing
 * issues Search queries whose matches all sit in Conversations they cannot
 * access. The access filter runs after the FTS5 match or the newest-first
 * index walk, so the Workspace DO (the single writer for the whole
 * deployment) visits every matching Message before returning an empty page.
 *
 * Opt-in because it builds a large fixture:
 *   TEAM_CHAT_SECURITY_BENCH=1 TEAM_CHAT_SKIP_BUILD=1 npx vitest run test/unit/security-search-scan-audit.test.ts
 */

const MESSAGE_COUNT = Number(process.env.TEAM_CHAT_SECURITY_BENCH_MESSAGES ?? 300_000);
const T0 = Date.UTC(2026, 0, 1);

function fixture(): DomainSqlStorage {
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
  const insertMessage = db.prepare(
    `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
     VALUES (?, 'cnv_private', 'usr_victim', ?, ?, ?, NULL, ?)`,
  );
  const insertFts = db.prepare(
    "INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES (?, 'cnv_private', ?, '')",
  );
  db.exec("BEGIN");
  for (let index = 1; index <= MESSAGE_COUNT; index += 1) {
    const id = `msg_${String(index).padStart(8, "0")}`;
    const body = `status update number ${index} about the quarterly roadmap`;
    insertMessage.run(id, index, body, `cm_${index}`, new Date(T0 + index * 1_000).toISOString());
    insertFts.run(id, body);
  }
  db.exec(`UPDATE conversations SET last_sequence = ${MESSAGE_COUNT} WHERE id = 'cnv_private'`);
  db.exec("COMMIT");
  return {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const rows = (statement.columns().length > 0
        ? statement.all(...(bindings as SQLInputValue[]))
        : (statement.run(...(bindings as SQLInputValue[])), [])) as T[];
      return { toArray: () => rows, one: () => rows[0]! };
    },
  };
}

describe.skipIf(process.env.TEAM_CHAT_SECURITY_BENCH !== "1")("security audit: search scan cost", () => {
  it("measures how long one empty-result Search page holds the Workspace DO", () => {
    const sql = fixture();
    const rate = { maxAttempts: 1_000_000, windowSeconds: 60 };
    for (const q of ["status", "roadmap quarterly", "st", "from:@victim", "has:attachment", "in:#general status"]) {
      const parsed = parseSearchQuery(q);
      if (!parsed.ok) throw new Error(parsed.message);
      const samples: number[] = [];
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now();
        const result = searchMessages(sql, { actingUserId: "usr_attacker", parsed: parsed.value, before: null, limit: 50 }, rate);
        samples.push(performance.now() - started);
        expect(result).toMatchObject({ status: "ok", results: [] });
      }
      samples.sort((a, b) => a - b);
      console.log(`[search-scan] messages=${MESSAGE_COUNT} q=${JSON.stringify(q)} median=${samples[1]!.toFixed(1)}ms`);
    }
  }, 600_000);
});
