import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { MIGRATIONS } from "../../src/worker/migrations";

const VERSION = 22;
const NOW = "2026-12-20T12:00:00.000Z";

/**
 * Runs the real application migrations up to `version` against an in-memory
 * SQLite database, so Migration 22 can run on seats that only a pre-22
 * deployment could hold: private Channel memberships of deactivated Members.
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

function runMigration22(db: DatabaseSync): void {
  const migration = MIGRATIONS.find((candidate) => candidate.version === VERSION);
  if (migration === undefined) {
    throw new Error(`Migration ${VERSION} is missing.`);
  }
  for (const statement of migration.statements) {
    db.exec(statement);
  }
}

function seats(db: DatabaseSync): string[] {
  return db
    .prepare(
      "SELECT conversation_id || ':' || user_id AS seat FROM channel_members ORDER BY conversation_id, user_id",
    )
    .all()
    .map((row) => String(row.seat));
}

describe("Migration 22: deactivated Members leave private Channels", () => {
  it("removes only the private Channel seats of deactivated Members, and a second run changes nothing", () => {
    const db = openAtVersion(VERSION - 1);
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_test', 'Migration Workspace', '${NOW}', '${NOW}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
        ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}'),
        ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW}', '${NOW}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
        ('usr_ada', 'wsp_test', 'admin', 'active', '${NOW}', '${NOW}'),
        ('usr_bob', 'wsp_test', 'member', 'deactivated', '${NOW}', '${NOW}');
      INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
        ('cnv_general', 'channel', 0, '${NOW}'),
        ('cnv_room', 'channel', 0, '${NOW}'),
        ('cnv_secret', 'channel', 0, '${NOW}'),
        ('cnv_lone', 'channel', 0, '${NOW}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
        ('cnv_general', 'general', 'public', 1, '${NOW}'),
        ('cnv_room', 'room', 'public', 0, '${NOW}'),
        ('cnv_secret', 'secret', 'private', 0, '${NOW}'),
        ('cnv_lone', 'lone', 'private', 0, '${NOW}');
      INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
        ('cnv_general', 'usr_ada', '${NOW}'),
        ('cnv_general', 'usr_bob', '${NOW}'),
        ('cnv_room', 'usr_bob', '${NOW}'),
        ('cnv_secret', 'usr_ada', '${NOW}'),
        ('cnv_secret', 'usr_bob', '${NOW}'),
        ('cnv_lone', 'usr_bob', '${NOW}');
    `);

    runMigration22(db);
    const expected = [
      "cnv_general:usr_ada",
      "cnv_general:usr_bob",
      "cnv_room:usr_bob",
      "cnv_secret:usr_ada",
    ];
    expect(seats(db)).toEqual(expected);

    runMigration22(db);
    expect(seats(db)).toEqual(expected);
  });
});
