import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type Migration,
} from "../../src/worker/migrations";

/** Ticket 17's mention Thread-participation backfill schema version. */
const MENTION_PARTICIPATION_MIGRATION_VERSION = 12;
const PREVIOUS_VERSION = 11;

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
 * Seeds a schema-11 Workspace (tickets 15 and 16 already applied) with
 * Channels, a DM, Messages, Replies, pre-existing T15 Thread participants, and
 * T16 Mention rows. It deliberately covers: a root Mention and a later Reply
 * Mention for the same Member (earliest Mention initializes the position), a
 * Mention in a reply whose author already participates (position preserved), a
 * self-Mention by a root author, a Mention in a Tombstoned reply (must be
 * skipped), a Mention by a non-member, and a DM root Mention.
 */
function seedSchema11(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_test', 'Migration Workspace', '${NOW}', '${NOW}');

    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW}', '${NOW}'),
      ('usr_carol', 'carol@example.test', 'carol', 'Carol', 'hash', '${NOW}', '${NOW}'),
      ('usr_dave', 'dave@example.test', 'dave', 'Dave', 'hash', '${NOW}', '${NOW}'),
      ('usr_erin', 'erin@example.test', 'erin', 'Erin', 'hash', '${NOW}', '${NOW}');

    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_ada', 'wsp_test', 'admin', 'active', '${NOW}', '${NOW}'),
      ('usr_bob', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}'),
      ('usr_carol', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}'),
      ('usr_dave', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}'),
      ('usr_erin', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}');

    INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
      ('cnv_general', 'channel', 6, '${NOW}'),
      ('cnv_room', 'channel', 8, '${NOW}'),
      ('cnv_dm', 'dm', 3, '${NOW}');

    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
      ('cnv_general', 'general', 'public', 1, '${NOW}'),
      ('cnv_room', 'room', 'public', 0, '${NOW}');

    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_ada', '${NOW}'),
      ('cnv_general', 'usr_bob', '${NOW}'),
      ('cnv_general', 'usr_carol', '${NOW}'),
      ('cnv_general', 'usr_dave', '${NOW}'),
      ('cnv_general', 'usr_erin', '${NOW}'),
      ('cnv_room', 'usr_ada', '${NOW}'),
      ('cnv_room', 'usr_bob', '${NOW}'),
      ('cnv_room', 'usr_dave', '${NOW}');

    INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at)
    VALUES ('cnv_dm', 'usr_ada', 'usr_dave', '${NOW}');

    INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at, deleted_at) VALUES
      -- #general: g1 root by Ada; g2 reply by Bob mentioning Carol; g3 reply
      -- by Ada mentioning Dave; g4 reply by Carol mentioning Dave (already
      -- mentioned at g3); g5 root by Bob mentioning himself; g6 reply by Dave
      -- mentioning Bob (root author already at g5).
      ('msg_g1', 'cnv_general', 'usr_ada', 1, 'g1 @carol', 'g1', NULL, '${NOW}', NULL),
      ('msg_g2', 'cnv_general', 'usr_bob', 2, 'g2 @carol', 'g2', 'msg_g1', '${NOW}', NULL),
      ('msg_g3', 'cnv_general', 'usr_ada', 3, 'g3 @dave', 'g3', 'msg_g1', '${NOW}', NULL),
      ('msg_g4', 'cnv_general', 'usr_carol', 4, 'g4 @dave', 'g4', 'msg_g1', '${NOW}', NULL),
      ('msg_g5', 'cnv_general', 'usr_bob', 5, 'g5 @bob', 'g5', NULL, '${NOW}', NULL),
      ('msg_g6', 'cnv_general', 'usr_dave', 6, 'g6 @bob', 'g6', 'msg_g5', '${NOW}', NULL),
      -- Room: r1 root by Ada mentioning non-member Carol; r2 reply by Bob
      -- mentioning Carol again; r3 reply by Ada mentioning Dave; r4 reply by
      -- Dave mentioning himself; r5 root by Ada mentioning Bob; r6 reply by Bob
      -- mentioning Erin and later Tombstoned; r7 root by Carol; r8 root by Dave
      -- mentioning Erin.
      ('msg_r1', 'cnv_room', 'usr_ada', 1, 'r1 @carol', 'r1', NULL, '${NOW}', NULL),
      ('msg_r2', 'cnv_room', 'usr_bob', 2, 'r2 @carol', 'r2', 'msg_r1', '${NOW}', NULL),
      ('msg_r3', 'cnv_room', 'usr_ada', 3, 'r3 @dave', 'r3', 'msg_r1', '${NOW}', NULL),
      ('msg_r4', 'cnv_room', 'usr_dave', 4, 'r4 @dave', 'r4', 'msg_r1', '${NOW}', NULL),
      ('msg_r5', 'cnv_room', 'usr_ada', 5, 'r5 @bob', 'r5', NULL, '${NOW}', NULL),
      ('msg_r6', 'cnv_room', 'usr_bob', 6, 'r6 @erin', 'r6', 'msg_r1', '${NOW}', NULL),
      ('msg_r7', 'cnv_room', 'usr_carol', 7, 'r7', 'r7', NULL, '${NOW}', NULL),
      ('msg_r8', 'cnv_room', 'usr_dave', 8, 'r8 @erin', 'r8', NULL, '${NOW}', NULL),
      -- DM: d1 root by Ada mentioning Dave; d2 reply by Dave mentioning Ada;
      -- d3 root by Dave.
      ('msg_d1', 'cnv_dm', 'usr_ada', 1, 'd1 @dave', 'd1', NULL, '${NOW}', NULL),
      ('msg_d2', 'cnv_dm', 'usr_dave', 2, 'd2 @ada', 'd2', 'msg_d1', '${NOW}', NULL),
      ('msg_d3', 'cnv_dm', 'usr_dave', 3, 'd3', 'd3', NULL, '${NOW}', NULL);

    -- T15 Thread participants for root and Reply authors (what migration 10
    -- backfilled on upgrade).
    INSERT INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at) VALUES
      ('msg_g1', 'cnv_general', 'usr_ada', 'root_author', 1, '${NOW}', '${NOW}'),
      ('msg_g1', 'cnv_general', 'usr_bob', 'reply_author', 2, '${NOW}', '${NOW}'),
      ('msg_g1', 'cnv_general', 'usr_carol', 'reply_author', 4, '${NOW}', '${NOW}'),
      ('msg_g5', 'cnv_general', 'usr_bob', 'root_author', 5, '${NOW}', '${NOW}'),
      ('msg_g5', 'cnv_general', 'usr_dave', 'reply_author', 6, '${NOW}', '${NOW}'),
      ('msg_r1', 'cnv_room', 'usr_ada', 'root_author', 1, '${NOW}', '${NOW}'),
      ('msg_r1', 'cnv_room', 'usr_bob', 'reply_author', 2, '${NOW}', '${NOW}'),
      ('msg_r1', 'cnv_room', 'usr_dave', 'reply_author', 4, '${NOW}', '${NOW}'),
      ('msg_r5', 'cnv_room', 'usr_ada', 'root_author', 5, '${NOW}', '${NOW}'),
      ('msg_r7', 'cnv_room', 'usr_carol', 'root_author', 7, '${NOW}', '${NOW}'),
      ('msg_r8', 'cnv_room', 'usr_dave', 'root_author', 8, '${NOW}', '${NOW}'),
      ('msg_d1', 'cnv_dm', 'usr_ada', 'root_author', 1, '${NOW}', '${NOW}'),
      ('msg_d1', 'cnv_dm', 'usr_dave', 'reply_author', 2, '${NOW}', '${NOW}'),
      ('msg_d3', 'cnv_dm', 'usr_dave', 'root_author', 3, '${NOW}', '${NOW}');

    -- T16 Mention rows. The Tombstoned r6 row is inserted before the Tombstone
    -- is applied so the Mention trigger accepts it; migration 12 must skip it.
    INSERT INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at) VALUES
      ('msg_g1', 'cnv_general', 'usr_carol', '${NOW}'),
      ('msg_g2', 'cnv_general', 'usr_carol', '${NOW}'),
      ('msg_g3', 'cnv_general', 'usr_dave', '${NOW}'),
      ('msg_g4', 'cnv_general', 'usr_dave', '${NOW}'),
      ('msg_g5', 'cnv_general', 'usr_bob', '${NOW}'),
      ('msg_g6', 'cnv_general', 'usr_bob', '${NOW}'),
      ('msg_r1', 'cnv_room', 'usr_carol', '${NOW}'),
      ('msg_r2', 'cnv_room', 'usr_carol', '${NOW}'),
      ('msg_r3', 'cnv_room', 'usr_dave', '${NOW}'),
      ('msg_r4', 'cnv_room', 'usr_dave', '${NOW}'),
      ('msg_r5', 'cnv_room', 'usr_bob', '${NOW}'),
      ('msg_r6', 'cnv_room', 'usr_erin', '${NOW}'),
      ('msg_r8', 'cnv_room', 'usr_erin', '${NOW}'),
      ('msg_d1', 'cnv_dm', 'usr_dave', '${NOW}'),
      ('msg_d2', 'cnv_dm', 'usr_ada', '${NOW}');

    UPDATE messages SET body = '', deleted_at = '${NOW}' WHERE id = 'msg_r6';
  `);
}

type Row = Record<string, unknown>;

function rows(db: DatabaseSync, sql: string): Row[] {
  return db.prepare(sql).all() as Row[];
}

describe("migration 12 mention Thread participation", () => {
  it("is the latest migration and defines the Mention ordering index and backfill", () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(MENTION_PARTICIPATION_MIGRATION_VERSION);
    const entry = migration(MENTION_PARTICIPATION_MIGRATION_VERSION);
    expect(entry.name).toBe("mention_thread_participation");
    const sql = entry.statements.join("\n");
    expect(sql).toContain("CREATE INDEX message_mentions_user_created_idx");
    expect(sql).toContain("INSERT OR IGNORE INTO thread_participants");
    expect(sql).toContain("'mention'");
    expect(sql).toContain("m.deleted_at IS NULL");
  });

  it("applies cleanly to an empty schema-11 database and leaves no participant rows", () => {
    const db = openAtVersion(LATEST_SCHEMA_VERSION);
    expect(rows(db, "SELECT * FROM thread_participants")).toEqual([]);
    const indexes = rows(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'message_mentions_user_created_idx'",
    );
    expect(indexes).toEqual([{ name: "message_mentions_user_created_idx" }]);
    db.close();
  });

  it("backfills mention-created participants at the earliest mentioning Message without moving existing participants", () => {
    const db = openAtVersion(PREVIOUS_VERSION);
    seedSchema11(db);
    for (const statement of migration(MENTION_PARTICIPATION_MIGRATION_VERSION).statements) {
      db.exec(statement);
    }

    const mentionParticipants = rows(
      db,
      `SELECT root_message_id, conversation_id, user_id, source, read_sequence
         FROM thread_participants
        WHERE source = 'mention'
        ORDER BY root_message_id, user_id`,
    );
    expect(mentionParticipants).toEqual([
      // #general g1: Dave mentioned in g3 (sequence 3 -> 2). Carol, Bob, and
      // Dave already had advanced root/Reply-author positions, so mentions never
      // move them backward.
      {
        root_message_id: "msg_g1",
        conversation_id: "cnv_general",
        user_id: "usr_dave",
        source: "mention",
        read_sequence: 2,
      },
      // Room r1: Carol (no existing participation) mentioned in r1 (sequence
      // 1 -> 0), r2, and r4; earliest Mention wins. Dave is a Reply author at 4
      // and also mentioned at r3; the existing Reply-author position is kept.
      {
        root_message_id: "msg_r1",
        conversation_id: "cnv_room",
        user_id: "usr_carol",
        source: "mention",
        read_sequence: 0,
      },
      // Room r5: Bob mentioned in the root at sequence 5 -> 4.
      {
        root_message_id: "msg_r5",
        conversation_id: "cnv_room",
        user_id: "usr_bob",
        source: "mention",
        read_sequence: 4,
      },
      // Room r8: Erin mentioned in the root at sequence 8 -> 7. The Tombstoned
      // r6 Mention of Erin is skipped.
      {
        root_message_id: "msg_r8",
        conversation_id: "cnv_room",
        user_id: "usr_erin",
        source: "mention",
        read_sequence: 7,
      },
    ]);

    // Existing root- and Reply-author participants keep their original source
    // and read positions; mention backfill never overwrites or removes them.
    const preserved = rows(
      db,
      `SELECT root_message_id, user_id, source, read_sequence
         FROM thread_participants
        WHERE source IN ('root_author', 'reply_author')
        ORDER BY root_message_id, user_id`,
    );
    expect(preserved).toEqual([
      { root_message_id: "msg_d1", user_id: "usr_ada", source: "root_author", read_sequence: 1 },
      { root_message_id: "msg_d1", user_id: "usr_dave", source: "reply_author", read_sequence: 2 },
      { root_message_id: "msg_d3", user_id: "usr_dave", source: "root_author", read_sequence: 3 },
      { root_message_id: "msg_g1", user_id: "usr_ada", source: "root_author", read_sequence: 1 },
      { root_message_id: "msg_g1", user_id: "usr_bob", source: "reply_author", read_sequence: 2 },
      { root_message_id: "msg_g1", user_id: "usr_carol", source: "reply_author", read_sequence: 4 },
      { root_message_id: "msg_g5", user_id: "usr_bob", source: "root_author", read_sequence: 5 },
      { root_message_id: "msg_g5", user_id: "usr_dave", source: "reply_author", read_sequence: 6 },
      { root_message_id: "msg_r1", user_id: "usr_ada", source: "root_author", read_sequence: 1 },
      { root_message_id: "msg_r1", user_id: "usr_bob", source: "reply_author", read_sequence: 2 },
      { root_message_id: "msg_r1", user_id: "usr_dave", source: "reply_author", read_sequence: 4 },
      { root_message_id: "msg_r5", user_id: "usr_ada", source: "root_author", read_sequence: 5 },
      { root_message_id: "msg_r7", user_id: "usr_carol", source: "root_author", read_sequence: 7 },
      { root_message_id: "msg_r8", user_id: "usr_dave", source: "root_author", read_sequence: 8 },
    ]);

    // The Mentioned-in-a-Tombstone user has no participant row for that root,
    // and no row is duplicated.
    expect(
      rows(
        db,
        "SELECT * FROM thread_participants WHERE root_message_id = 'msg_r6' AND user_id = 'usr_erin'",
      ),
    ).toEqual([]);
    expect(
      rows(
        db,
        `SELECT root_message_id, user_id, COUNT(*) AS count
           FROM thread_participants
          GROUP BY root_message_id, user_id
         HAVING count > 1`,
      ),
    ).toEqual([]);

    // The Mention ordering index is present and ordered by mention time then
    // Message ID.
    const indexColumns = rows(db, "PRAGMA index_info('message_mentions_user_created_idx')").map(
      (row) => row.name,
    );
    expect(indexColumns).toEqual(["mentioned_user_id", "created_at", "message_id"]);
    db.close();
  });
});
