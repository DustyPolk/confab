import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { parseSearchCursor, parseSearchQuery, type SearchCursor } from "../../src/shared/search";
import { checkConversationAccess } from "../../src/worker/domain/conversation-access";
import { searchMessages } from "../../src/worker/domain/search";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

/** One migrated database for all seeds, since the migrations cost more than a seed does. Compiles each query once. */
function createDb(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) for (const s of migration.statements) db.exec(s);
  const statements = new Map<string, StatementSync>();
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      let st = statements.get(query);
      if (st === undefined) statements.set(query, (st = db.prepare(query)));
      const params = bindings as SQLInputValue[];
      if (st.columns().length > 0) {
        const rows = st.all(...params) as T[];
        return { toArray: () => rows, one: () => rows[0]! };
      }
      st.run(...params);
      return { toArray: () => [] as T[], one: () => { throw new Error("none"); } };
    },
  };
  return { db, sql };
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("search access parity with checkConversationAccess", () => {
  it("admits exactly the Conversations checkConversationAccess allows, across random workspaces", () => {
    const { db, sql } = createDb();
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed);
      db.exec("BEGIN");
      const now = "2026-12-18T09:00:00.000Z";
      db.exec(`INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1,'wsp','W','${now}','${now}')`);
      const users = Array.from({ length: 6 }, (_, i) => `usr_${i}`);
      for (const u of users) {
        db.exec(`INSERT INTO users (id,email,handle,display_name,password_hash,created_at,updated_at) VALUES ('${u}','${u}@e.t','${u.replace("_", "")}','${u}','h','${now}','${now}')`);
        db.exec(`INSERT INTO memberships (user_id,workspace_id,role,status,created_at,updated_at) VALUES ('${u}','wsp','${r() < 0.3 ? "admin" : "member"}','active','${now}','${now}')`);
      }
      const convs: string[] = [];
      for (let c = 0; c < 5; c++) {
        const id = `cnv_ch${c}`;
        convs.push(id);
        db.exec(`INSERT INTO conversations (id,kind,last_sequence,created_at) VALUES ('${id}','channel',0,'${now}')`);
        db.exec(`INSERT INTO channels (conversation_id,slug,visibility,is_general,created_at) VALUES ('${id}','${c === 0 ? "general" : "ch" + c}','${c === 0 ? "public" : r() < 0.5 ? "public" : "private"}',${c === 0 ? 1 : 0},'${now}')`);
        for (const u of users) if (c === 0 || r() < 0.5) db.exec(`INSERT INTO channel_members (conversation_id,user_id,joined_at) VALUES ('${id}','${u}','${now}')`);
      }
      for (let a = 0; a < users.length; a++)
        for (let b = a + 1; b < users.length; b++) {
          if (r() < 0.4) {
            const id = `cnv_dm${a}${b}`;
            convs.push(id);
            db.exec(`INSERT INTO conversations (id,kind,last_sequence,created_at) VALUES ('${id}','dm',0,'${now}')`);
            db.exec(`INSERT INTO dm_conversations (conversation_id,user_low_id,user_high_id,created_at) VALUES ('${id}','${users[a]}','${users[b]}','${now}')`);
          }
        }
      for (let g = 0; g < 4; g++) {
        const people = users.filter(() => r() < 0.6);
        const key = people.join(",");
        if (people.length < 3 || db.prepare("SELECT 1 FROM group_dms WHERE participants_key = ?").get(key) !== undefined) continue;
        const id = `cnv_group${g}`;
        convs.push(id);
        db.exec(`INSERT INTO conversations (id,kind,last_sequence,created_at) VALUES ('${id}','dm',0,'${now}')`);
        db.exec(`INSERT INTO group_dms (conversation_id,participants_key,created_at) VALUES ('${id}','${key}','${now}')`);
        for (const u of people) db.exec(`INSERT INTO group_dm_participants (conversation_id,user_id) VALUES ('${id}','${u}')`);
      }
      // One Message per Conversation, inserted directly to bypass the send checks.
      let n = 0;
      for (const conv of convs) {
        const author =
          (db.prepare(`SELECT user_id AS u FROM channel_members WHERE conversation_id=? LIMIT 1`).get(conv) as { u: string } | undefined)?.u ??
          (db.prepare(`SELECT user_id AS u FROM dm_participants WHERE conversation_id=? LIMIT 1`).get(conv) as { u: string } | undefined)?.u;
        if (author === undefined) continue;
        n++;
        const id = `msg_${String(n).padStart(3, "0")}`;
        const ts = new Date(Date.UTC(2026, 11, 18, 9, 0, n)).toISOString();
        db.exec(`UPDATE conversations SET last_sequence = 1 WHERE id='${conv}'`);
        db.exec(`INSERT INTO messages (id,conversation_id,author_id,sequence,body,client_message_id,created_at) VALUES ('${id}','${conv}','${author}',1,'needle ${conv}','c${id}','${ts}')`);
        db.exec(`INSERT INTO message_search_fts (message_id,conversation_id,body,attachment_names) VALUES ('${id}','${conv}','needle ${conv}','')`);
      }
      // Deactivate some users afterwards (keeps their channel rows, as the product does).
      for (const u of users) if (r() < 0.25) db.exec(`UPDATE memberships SET status='deactivated' WHERE user_id='${u}'`);

      for (const u of users) {
        const expected = new Set(
          convs.filter(
            (c) =>
              checkConversationAccess(sql, c, u).status === "allowed" &&
              db.prepare(`SELECT 1 FROM messages WHERE conversation_id=?`).get(c) !== undefined,
          ),
        );
        const parsed = parseSearchQuery("needle");
        if (!parsed.ok) throw new Error(parsed.message);
        const found: string[] = [];
        let before: SearchCursor | null = null;
        for (let page = 0; page < 20; page++) {
          const res = searchMessages(
            sql,
            { actingUserId: u, parsed: parsed.value, before, limit: 2 },
            { maxAttempts: 1e6, windowSeconds: 60 },
            Date.UTC(2026, 11, 19),
          );
          if (res.status !== "ok") {
            expect(res.status).toBe("forbidden");
            expect(expected.size).toBe(0);
            break;
          }
          found.push(...res.results.map((x) => x.conversation.id));
          if (res.nextCursor === null) break;
          before = parseSearchCursor(res.nextCursor);
          if (before === null) throw new Error("bad cursor");
        }
        expect(new Set(found), `seed ${seed} user ${u}`).toEqual(expected);
        expect(found.length).toBe(new Set(found).size);
      }
      db.exec("ROLLBACK");
    }
    db.close();
  });
});
