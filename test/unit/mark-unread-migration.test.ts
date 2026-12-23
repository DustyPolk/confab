/** What Migration 43 changes about read positions, and what it still refuses whichever code writes. */
import type { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import { MIGRATIONS } from "../../src/worker/migrations";
import { openMigrated } from "./support/migrated-sqlite";

const NOW = "2026-12-23T12:00:00.000Z";
const VERSION = MIGRATIONS.find(({ name }) => name === "mark_unread")!.version;
const TABLES = ["conversation_read_positions", "thread_participants"] as const;

let db: DatabaseSync;

const positions = (table: string, columns: string) =>
  db.prepare(`SELECT ${columns} FROM ${table} ORDER BY user_id`).all().map((row) => ({ ...row }));

const move = (table: string, user: string, sequence: number, revision: string) =>
  db
    .prepare(`UPDATE ${table} SET read_sequence = ?, read_revision = ${revision} WHERE user_id = ?`)
    .run(sequence, user);

/** Bob and a bot, each at sequence 2 of 3 in a Channel and in a Thread, from before the migration. */
beforeEach(() => {
  db = openMigrated(VERSION - 1);
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_test', 'Unread', '${NOW}', '${NOW}');
    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW}', '${NOW}'),
      ('bot_helper', 'bot_helper@bot.invalid', 'helper', 'Helper', '!', '${NOW}', '${NOW}');
    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_bob', 'wsp_test', 'admin', 'active', '${NOW}', '${NOW}'),
      ('bot_helper', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}');
    INSERT INTO bots (id, created_by, token_hash, created_at)
      VALUES ('bot_helper', 'usr_bob', '${"k".repeat(64)}', '${NOW}');
    INSERT INTO conversations (id, kind, last_sequence, created_at)
      VALUES ('cnv_general', 'channel', 3, '${NOW}');
    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
      VALUES ('cnv_general', 'general', 'public', 1, '${NOW}');
    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_bob', '${NOW}'), ('cnv_general', 'bot_helper', '${NOW}');
    INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
      VALUES ('msg_1', 'cnv_general', 'usr_bob', 1, 'one', 'c1', NULL, '${NOW}'),
             ('msg_2', 'cnv_general', 'usr_bob', 2, 'two', 'c2', 'msg_1', '${NOW}'),
             ('msg_3', 'cnv_general', 'usr_bob', 3, 'three', 'c3', 'msg_1', '${NOW}');
    INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at) VALUES
      ('cnv_general', 'usr_bob', 2, '${NOW}'), ('cnv_general', 'bot_helper', 2, '${NOW}');
    INSERT INTO thread_participants
      (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at) VALUES
      ('msg_1', 'cnv_general', 'usr_bob', 'root_author', 2, '${NOW}', '${NOW}'),
      ('msg_1', 'cnv_general', 'bot_helper', 'mention', 2, '${NOW}', '${NOW}');
  `);
});

describe.each(TABLES)("%s", (table) => {
  const migrate = () => MIGRATIONS[VERSION - 1]!.statements.forEach((statement) => db.exec(statement));

  it("keeps every position as it was, with nothing marked unread", () => {
    const before = positions(table, "user_id, read_sequence, updated_at");
    migrate();
    expect(positions(table, "user_id, read_sequence, updated_at")).toEqual(before);
    expect(positions(table, "read_revision, unread_revision")).toEqual(
      Array(2).fill({ read_revision: 0, unread_revision: 0 }),
    );
  });

  it("moves back only with a new revision, which never falls", () => {
    migrate();
    expect(() => move(table, "usr_bob", 1, "read_revision")).toThrow("cannot move backward");
    move(table, "usr_bob", 1, "read_revision + 1");
    move(table, "usr_bob", 2, "read_revision");
    expect(() => move(table, "usr_bob", 1, "read_revision - 1")).toThrow(/backward|cannot fall/);
    expect(() => move(table, "usr_bob", 3, "read_revision - 1")).toThrow("cannot fall");
    expect(positions(table, "user_id, read_sequence, read_revision")).toContainEqual({
      user_id: "usr_bob",
      read_sequence: 2,
      read_revision: 1,
    });
  });

  it("never moves the position of a bot back", () => {
    migrate();
    expect(() => move(table, "bot_helper", 1, "read_revision + 1")).toThrow("cannot move backward");
    move(table, "bot_helper", 3, "read_revision + 1");
  });

  it("still stops at the newest Message", () => {
    migrate();
    expect(() => move(table, "usr_bob", 4, "read_revision + 1")).toThrow();
  });
});
