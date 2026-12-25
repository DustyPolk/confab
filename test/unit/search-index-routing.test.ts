import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { SEARCH_ROUTING } from "../../src/worker/domain/search";
import { indexMessageForSearch } from "../../src/worker/domain/search-index";
import { MIGRATIONS } from "../../src/worker/migrations";
import {
  BASE_MS,
  currentSearchPage,
  legacySearchPage,
  paginate,
  wrap,
} from "./search-index-fixture";

describe("Search routing by how many Conversations the caller can read", () => {
  it("returns the Migration 16 results on both sides of every production routing threshold", () => {
    // Searchers who can read exactly as many Conversations as each threshold
    // and one more: always named, unnamed probe then named, and never named
    // (4, 5, 256, and 257 in production). A private Channel
    // none of them joined holds 120,000 newer matches, more than any probe
    // reads, so every probe falls through to the next step.
    const sizes = [SEARCH_ROUTING.alwaysNameUpTo, SEARCH_ROUTING.alwaysNameUpTo + 1, SEARCH_ROUTING.neverNameAbove, SEARCH_ROUTING.neverNameAbove + 1];
    expect(SEARCH_ROUTING.probeMatchesPerConversation * SEARCH_ROUTING.neverNameAbove).toBeLessThan(120_000);
    const channelCount = Math.max(...sizes);
    const at = new Date(BASE_MS).toISOString();
    const build = (schema: number): DatabaseSync => {
      const db = new DatabaseSync(":memory:");
      for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= schema)) {
        for (const statement of migration.statements) db.exec(statement);
      }
      db.exec(`INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp', 'W', '${at}', '${at}')`);
      const users = ["usr_author", ...sizes.map((size) => `usr_reads${size}`)];
      for (const user of users) {
        db.prepare("INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'h', ?, ?)")
          .run(user, `${user}@e.test`, user.replace("_", ""), user, at, at);
        db.prepare("INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp', 'member', 'active', ?, ?)")
          .run(user, at, at);
      }
      db.exec("BEGIN");
      const conversation = db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)");
      const channel = db.prepare("INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, ?, ?, 0, ?)");
      const member = db.prepare("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)");
      for (let index = 0; index < channelCount; index += 1) {
        const id = `cnv_${String(index).padStart(5, "0")}`;
        conversation.run(id, at);
        channel.run(id, `ch${index}`, "public", at);
        for (const size of sizes) if (index < size) member.run(id, `usr_reads${size}`, at);
      }
      conversation.run("cnv_hidden", at);
      channel.run("cnv_hidden", "hidden", "private", at);
      const message = db.prepare(
        `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
         VALUES (?, ?, 'usr_author', ?, ?, ?, NULL, ?)`,
      );
      const index17 = db.prepare("INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES (?, ?, ?, '')");
      const sql = wrap(db);
      const add = (id: string, conversationId: string, sequence: number, body: string, ms: number) => {
        message.run(id, conversationId, sequence, body, `c_${id}`, new Date(ms).toISOString());
        if (schema <= 17) index17.run(id, conversationId, body);
        else indexMessageForSearch(sql, { messageId: id, conversationId, body, hasAttachments: false });
      };
      // Readable matches, older than every hidden one; every third Channel's
      // pair shares a millisecond.
      for (let index = 0; index < channelCount; index += 1) {
        const id = `cnv_${String(index).padStart(5, "0")}`;
        add(`msg_r${index}a`, id, 1, index % 5 === 0 ? "status zebra" : "status", BASE_MS + index * 10);
        add(`msg_r${index}b`, id, 2, "status", BASE_MS + index * 10 + (index % 3 === 0 ? 0 : 1));
      }
      for (let index = 1; index <= 120_000; index += 1) {
        add(`msg_h${index}`, "cnv_hidden", index, "status zebra", BASE_MS + 1e8 + index);
      }
      db.exec("COMMIT");
      return db;
    };
    const legacy = build(17);
    const current = build(Infinity);
    const sql = wrap(current);
    try {
      for (const size of sizes) {
        for (const q of ["status", "zebra", "in:#ch3 status", "from:@usrauthor"]) {
          for (const limit of [7, 50]) {
            // Every page walks past the hidden matches, so three pages suffice.
            const expected = paginate((before) => legacySearchPage(legacy, `usr_reads${size}`, q, before, limit), 3);
            expect(expected.flatMap((page) => page.ids).length, `${size} ${q}`).toBeGreaterThan(0);
            expect(
              paginate((before) => currentSearchPage(sql, `usr_reads${size}`, q, before, limit), 3),
              `reads ${size}: ${JSON.stringify(q)} limit ${limit}`,
            ).toEqual(expected);
          }
        }
      }
    } finally {
      legacy.close();
      current.close();
    }
  }, 300_000);
});
