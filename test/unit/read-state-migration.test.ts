import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type Migration,
} from "../../src/worker/migrations";

/** Migration 10's read-state / Thread-participant schema version. */
const READ_STATE_MIGRATION_VERSION = 10;

const NOW = "2026-12-16T12:00:00.000Z";

function migration(version: number): Migration {
  const found = MIGRATIONS.find((candidate) => candidate.version === version);
  if (found === undefined) {
    throw new Error(`Migration ${version} is missing.`);
  }
  return found;
}

/**
 * Runs the real application migrations up to `version` against an in-memory
 * SQLite database. This is a migration test, not an application state seam: it
 * proves the schema and backfill SQL behave as specified on a synthetic
 * previous-version dataset, which the running-app boundary cannot construct.
 */
function openAtVersion(version: number): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const entry of MIGRATIONS) {
    if (entry.version > version) {
      break;
    }
    for (const statement of entry.statements) {
      db.exec(statement);
    }
  }
  return db;
}

/**
 * Seeds a schema-9 Workspace with Channels, a DM, Messages, Replies, and
 * Channel memberships so migration 10's backfill can be observed. The dataset
 * deliberately covers: Channels with Replies at the newest sequence, a Member
 * who both rooted a Thread and replied to it, a Member who replied multiple
 * times, a Reply author who later rooted another Thread, a root author who is
 * not a Channel member, and both participants of an existing DM.
 */
function seedSchema9(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_test', 'Migration Workspace', '${NOW}', '${NOW}');

    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW}', '${NOW}'),
      ('usr_carol', 'carol@example.test', 'carol', 'Carol', 'hash', '${NOW}', '${NOW}'),
      ('usr_dave', 'dave@example.test', 'dave', 'Dave', 'hash', '${NOW}', '${NOW}');

    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_ada', 'wsp_test', 'admin', 'active', '${NOW}', '${NOW}'),
      ('usr_bob', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}'),
      ('usr_carol', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}'),
      ('usr_dave', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}');

    INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
      ('cnv_general', 'channel', 5, '${NOW}'),
      ('cnv_room', 'channel', 7, '${NOW}'),
      ('cnv_dm', 'dm', 3, '${NOW}');

    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
      ('cnv_general', 'general', 'public', 1, '${NOW}'),
      ('cnv_room', 'room', 'public', 0, '${NOW}');

    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_ada', '${NOW}'),
      ('cnv_general', 'usr_bob', '${NOW}'),
      ('cnv_general', 'usr_carol', '${NOW}'),
      ('cnv_room', 'usr_ada', '${NOW}'),
      ('cnv_room', 'usr_bob', '${NOW}');

    INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at)
    VALUES ('cnv_dm', 'usr_ada', 'usr_dave', '${NOW}');

    INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at) VALUES
      -- #general: root by Bob, Reply by Ada; Conversation last_sequence is 5 (newest).
      ('msg_g_root', 'cnv_general', 'usr_bob', 1, 'general root', 'g1', NULL, '${NOW}'),
      ('msg_g_reply', 'cnv_general', 'usr_ada', 2, 'general reply', 'g2', 'msg_g_root', '${NOW}'),
      -- Room: Ada roots r1; Bob replies twice; Dave replies; Bob roots r5;
      -- Ada replies to her own root; Carol (non-member) roots r7.
      ('msg_r1', 'cnv_room', 'usr_ada', 1, 'r1', 'r1', NULL, '${NOW}'),
      ('msg_r2', 'cnv_room', 'usr_bob', 2, 'r2', 'r2', 'msg_r1', '${NOW}'),
      ('msg_r3', 'cnv_room', 'usr_bob', 3, 'r3', 'r3', 'msg_r1', '${NOW}'),
      ('msg_r4', 'cnv_room', 'usr_dave', 4, 'r4', 'r4', 'msg_r1', '${NOW}'),
      ('msg_r5', 'cnv_room', 'usr_bob', 5, 'r5', 'r5', NULL, '${NOW}'),
      ('msg_r6', 'cnv_room', 'usr_ada', 6, 'r6', 'r6', 'msg_r1', '${NOW}'),
      ('msg_r7', 'cnv_room', 'usr_carol', 7, 'r7', 'r7', NULL, '${NOW}'),
      -- DM: Ada roots d1, Dave replies d2, Dave roots d3.
      ('msg_d1', 'cnv_dm', 'usr_ada', 1, 'd1', 'd1', NULL, '${NOW}'),
      ('msg_d2', 'cnv_dm', 'usr_dave', 2, 'd2', 'd2', 'msg_d1', '${NOW}'),
      ('msg_d3', 'cnv_dm', 'usr_dave', 3, 'd3', 'd3', NULL, '${NOW}');
  `);
}

type Row = Record<string, unknown>;

function rows(db: DatabaseSync, sql: string): Row[] {
  return db.prepare(sql).all() as Row[];
}

describe("migration 10 read-state backfill", () => {
  it("is the latest migration and defines read positions, Thread participants, indexes, and triggers", () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(READ_STATE_MIGRATION_VERSION);
    const readStateMigration = migration(READ_STATE_MIGRATION_VERSION);
    expect(readStateMigration.name).toBe("read_state_and_thread_participants");
    const sql = readStateMigration.statements.join("\n");
    expect(sql).toContain("CREATE TABLE conversation_read_positions");
    expect(sql).toContain("CREATE TABLE thread_participants");
    expect(sql).toContain("conversation_read_positions_monotonic");
    expect(sql).toContain("conversation_read_positions_capped");
    expect(sql).toContain("thread_participants_root_valid");
    expect(sql).toContain("thread_participants_read_sequence_monotonic");
    expect(sql).toContain("thread_participants_read_capped");
    expect(sql).toContain("conversation_read_positions_user_id_idx");
    expect(sql).toContain("thread_participants_user_id_idx");
    expect(sql).toContain("INSERT INTO conversation_read_positions");
    expect(sql).toContain("INSERT INTO thread_participants");
  });

  it("applies cleanly to an empty schema-9 database and leaves no read rows", () => {
    const db = openAtVersion(LATEST_SCHEMA_VERSION);
    expect(rows(db, "SELECT * FROM conversation_read_positions")).toEqual([]);
    expect(rows(db, "SELECT * FROM thread_participants")).toEqual([]);
    db.close();
  });

  it("initializes existing Channel memberships and DM participants at the newest sequence", () => {
    const db = openAtVersion(9);
    seedSchema9(db);
    for (const statement of migration(READ_STATE_MIGRATION_VERSION).statements) {
      db.exec(statement);
    }

    const positions = rows(
      db,
      `SELECT conversation_id, user_id, read_sequence
         FROM conversation_read_positions
        ORDER BY conversation_id, user_id`,
    );
    expect(positions).toEqual([
      // Existing DM participants start at newest so pre-feature DM history is not Unread.
      { conversation_id: "cnv_dm", user_id: "usr_ada", read_sequence: 3 },
      { conversation_id: "cnv_dm", user_id: "usr_dave", read_sequence: 3 },
      // #general has last_sequence 5, so every existing member starts at newest.
      { conversation_id: "cnv_general", user_id: "usr_ada", read_sequence: 5 },
      { conversation_id: "cnv_general", user_id: "usr_bob", read_sequence: 5 },
      { conversation_id: "cnv_general", user_id: "usr_carol", read_sequence: 5 },
      // Room has last_sequence 7 (a root by a non-member); members start at 7.
      { conversation_id: "cnv_room", user_id: "usr_ada", read_sequence: 7 },
      { conversation_id: "cnv_room", user_id: "usr_bob", read_sequence: 7 },
    ]);
    db.close();
  });

  it("backfills Thread participants: root authors at the root and Reply authors at their earliest own Reply", () => {
    const db = openAtVersion(9);
    seedSchema9(db);
    for (const statement of migration(READ_STATE_MIGRATION_VERSION).statements) {
      db.exec(statement);
    }

    const participants = rows(
      db,
      `SELECT root_message_id, conversation_id, user_id, source, read_sequence
         FROM thread_participants
        ORDER BY root_message_id, read_sequence, user_id`,
    );
    expect(participants).toEqual([
      // DM thread d1: root author at 1, Reply author at 2.
      {
        root_message_id: "msg_d1",
        conversation_id: "cnv_dm",
        user_id: "usr_ada",
        source: "root_author",
        read_sequence: 1,
      },
      {
        root_message_id: "msg_d1",
        conversation_id: "cnv_dm",
        user_id: "usr_dave",
        source: "reply_author",
        read_sequence: 2,
      },
      // DM root d3: root author at 3.
      {
        root_message_id: "msg_d3",
        conversation_id: "cnv_dm",
        user_id: "usr_dave",
        source: "root_author",
        read_sequence: 3,
      },
      // #general root g_root: root author at 1, Reply author at 2.
      {
        root_message_id: "msg_g_root",
        conversation_id: "cnv_general",
        user_id: "usr_bob",
        source: "root_author",
        read_sequence: 1,
      },
      {
        root_message_id: "msg_g_root",
        conversation_id: "cnv_general",
        user_id: "usr_ada",
        source: "reply_author",
        read_sequence: 2,
      },
      // Room root r1: Ada rooted at 1 (her later Reply at 6 does not move it),
      // Bob replied at 2 and 3 (earliest own Reply = 2), Dave replied at 4.
      {
        root_message_id: "msg_r1",
        conversation_id: "cnv_room",
        user_id: "usr_ada",
        source: "root_author",
        read_sequence: 1,
      },
      {
        root_message_id: "msg_r1",
        conversation_id: "cnv_room",
        user_id: "usr_bob",
        source: "reply_author",
        read_sequence: 2,
      },
      {
        root_message_id: "msg_r1",
        conversation_id: "cnv_room",
        user_id: "usr_dave",
        source: "reply_author",
        read_sequence: 4,
      },
      // Room root r5: Bob's own root starts at 5 (he is a reply author in r1, not here).
      {
        root_message_id: "msg_r5",
        conversation_id: "cnv_room",
        user_id: "usr_bob",
        source: "root_author",
        read_sequence: 5,
      },
      // Root r7: Carol is a root author even though she is not a room member today.
      {
        root_message_id: "msg_r7",
        conversation_id: "cnv_room",
        user_id: "usr_carol",
        source: "root_author",
        read_sequence: 7,
      },
    ]);
    db.close();
  });

  it("enforces monotonic, capped read positions and root-bound Thread participation at the storage layer", () => {
    const db = openAtVersion(LATEST_SCHEMA_VERSION);
    db.exec(`
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
        ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}'),
        ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW}', '${NOW}');
      INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
        ('cnv_room', 'channel', 2, '${NOW}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
        ('cnv_room', 'room', 'public', 0, '${NOW}');
      INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at) VALUES
        ('msg_root', 'cnv_room', 'usr_ada', 1, 'root', 'k1', NULL, '${NOW}'),
        ('msg_reply', 'cnv_room', 'usr_bob', 2, 'reply', 'k2', 'msg_root', '${NOW}');
      INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at)
      VALUES ('cnv_room', 'usr_ada', 2, '${NOW}');
      INSERT INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
      VALUES ('msg_root', 'cnv_room', 'usr_ada', 'root_author', 1, '${NOW}', '${NOW}');
    `);

    // Conversation read positions cannot move backward or exceed the newest Message.
    expect(() =>
      db.exec(
        "UPDATE conversation_read_positions SET read_sequence = 1 WHERE conversation_id = 'cnv_room' AND user_id = 'usr_ada'",
      ),
    ).toThrow(/cannot move backward/);
    expect(() =>
      db.exec(
        "UPDATE conversation_read_positions SET read_sequence = 3 WHERE conversation_id = 'cnv_room' AND user_id = 'usr_ada'",
      ),
    ).toThrow(/cannot exceed/);
    expect(() =>
      db.exec(
        `INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at)
         VALUES ('cnv_room', 'usr_bob', 3, '${NOW}')`,
      ),
    ).toThrow(/cannot exceed/);

    // Thread participation must target a root Message in the same Conversation.
    expect(() =>
      db.exec(
        `INSERT INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
         VALUES ('msg_reply', 'cnv_room', 'usr_bob', 'reply_author', 2, '${NOW}', '${NOW}')`,
      ),
    ).toThrow(/must reference a root Message/);
    expect(() =>
      db.exec(
        `INSERT INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
         VALUES ('msg_root', 'cnv_other', 'usr_bob', 'reply_author', 2, '${NOW}', '${NOW}')`,
      ),
    ).toThrow(/must reference a root Message/);

    // Thread positions cannot move backward or exceed the Thread's newest Message.
    expect(() =>
      db.exec(
        "UPDATE thread_participants SET read_sequence = 0 WHERE root_message_id = 'msg_root' AND user_id = 'usr_ada'",
      ),
    ).toThrow(/cannot move backward/);
    expect(() =>
      db.exec(
        `INSERT INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
         VALUES ('msg_root', 'cnv_room', 'usr_bob', 'reply_author', 3, '${NOW}', '${NOW}')`,
      ),
    ).toThrow(/cannot exceed/);

    // Ticket 17 seam: a mention-created participant can initialize immediately
    // before the mentioning Message (including sequence 0 for a root mention),
    // and a later Reply advances the position monotonically.
    db.exec(
      `INSERT INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
       VALUES ('msg_root', 'cnv_room', 'usr_bob', 'mention', 0, '${NOW}', '${NOW}')`,
    );
    db.exec(
      "UPDATE thread_participants SET read_sequence = 2 WHERE root_message_id = 'msg_root' AND user_id = 'usr_bob'",
    );
    expect(
      rows(
        db,
        "SELECT read_sequence, source FROM thread_participants WHERE root_message_id = 'msg_root' AND user_id = 'usr_bob'",
      ),
    ).toEqual([{ read_sequence: 2, source: "mention" }]);
    db.close();
  });
});
