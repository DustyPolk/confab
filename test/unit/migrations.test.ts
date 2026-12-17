import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  MigrationPlanError,
  planMigrations,
  type Migration,
} from "../../src/worker/migrations";

const fixture: readonly Migration[] = [
  { version: 1, name: "create_things", statements: ["CREATE TABLE things (id INTEGER PRIMARY KEY)"] },
  { version: 2, name: "add_names", statements: ["ALTER TABLE things ADD COLUMN name TEXT"] },
  { version: 3, name: "add_notes", statements: ["ALTER TABLE things ADD COLUMN note TEXT"] },
];

describe("planMigrations", () => {
  it("returns every migration in order for a fresh database", () => {
    expect(planMigrations(0, fixture).map((migration) => migration.version)).toEqual([1, 2, 3]);
  });

  it("returns only migrations newer than the applied version", () => {
    expect(planMigrations(2, fixture).map((migration) => migration.version)).toEqual([3]);
  });

  it("returns nothing when the database is up to date", () => {
    expect(planMigrations(3, fixture)).toEqual([]);
  });

  it("refuses to run when the database schema is newer than the application", () => {
    expect(() => planMigrations(4, fixture)).toThrow(MigrationPlanError);
    expect(() => planMigrations(4, fixture)).toThrow(/newer/i);
  });

  it("rejects a negative or non-integer applied version", () => {
    expect(() => planMigrations(-1, fixture)).toThrow(MigrationPlanError);
    expect(() => planMigrations(1.5, fixture)).toThrow(MigrationPlanError);
  });

  it("rejects migration definitions that are not contiguous from version 1", () => {
    const withGap: readonly Migration[] = [
      { version: 1, name: "one", statements: ["SELECT 1"] },
      { version: 3, name: "three", statements: ["SELECT 3"] },
    ];
    expect(() => planMigrations(0, withGap)).toThrow(MigrationPlanError);

    const duplicate: readonly Migration[] = [
      { version: 1, name: "one", statements: ["SELECT 1"] },
      { version: 1, name: "one-again", statements: ["SELECT 1"] },
    ];
    expect(() => planMigrations(0, duplicate)).toThrow(MigrationPlanError);
  });

  it("rejects a migration with a missing name or empty statement list", () => {
    const unnamed: readonly Migration[] = [{ version: 1, name: " ", statements: ["SELECT 1"] }];
    expect(() => planMigrations(0, unnamed)).toThrow(MigrationPlanError);

    const empty: readonly Migration[] = [{ version: 1, name: "empty", statements: [] }];
    expect(() => planMigrations(0, empty)).toThrow(MigrationPlanError);
  });
});

describe("application migrations", () => {
  it("define a valid, contiguous sequence starting at version 1", () => {
    expect(MIGRATIONS.length).toBeGreaterThan(0);
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual(
      MIGRATIONS.map((_migration, index) => index + 1),
    );
    expect(planMigrations(0, MIGRATIONS)).toHaveLength(MIGRATIONS.length);
  });

  it("report the latest schema version", () => {
    expect(LATEST_SCHEMA_VERSION).toBe(MIGRATIONS[MIGRATIONS.length - 1]?.version);
  });

  it("include the read-state and Thread-participant schema at version 10", () => {
    // Ticket 15 adds Conversation read positions and Thread participant rows
    // additively after ticket 14's migration 9; later tickets append higher
    // versions without rewriting it.
    const readStateMigration = MIGRATIONS.find((migration) => migration.version === 10);
    expect(readStateMigration?.name).toBe("read_state_and_thread_participants");
    const sql = readStateMigration?.statements.join("\n") ?? "";
    expect(sql).toContain("CREATE TABLE conversation_read_positions");
    expect(sql).toContain("CREATE TABLE thread_participants");
    expect(sql).toContain("conversation_read_positions_monotonic");
    expect(sql).toContain("thread_participants_read_sequence_monotonic");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(10);
  });

  it("include the structured Message Mention schema at version 11", () => {
    // Ticket 16 appends the Mention table additively after ticket 15's
    // read-state migration 10; later tickets append higher versions without
    // rewriting it.
    const mentionsMigration = MIGRATIONS.find((migration) => migration.name === "message_mentions");
    expect(mentionsMigration).toBeDefined();
    expect(mentionsMigration?.version).toBe(11);
    expect(mentionsMigration?.version).toBeGreaterThanOrEqual(10);
    const sql = mentionsMigration?.statements.join("\n") ?? "";
    expect(sql).toContain("CREATE TABLE message_mentions");
    expect(sql).toContain("message_mentions_user_idx");
    expect(sql).toContain("message_mentions_conversation_idx");
    expect(sql).toContain("message_mentions_require_live_message");
    expect(sql).toContain("message_mentions_conversation_matches");
    expect(sql).toContain("message_mentions_require_active_member");
    expect(sql).toContain("message_mentions_immutable");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(mentionsMigration?.version ?? 0);
  });

  it("include mention-based Thread participation backfill and ordering index at version 12", () => {
    // Ticket 17 appends the Mention ordering index and Thread-participant
    // backfill additively after ticket 16's migration 11; later tickets append
    // higher versions without rewriting it.
    const migration = MIGRATIONS.find((candidate) => candidate.name === "mention_thread_participation");
    expect(migration).toBeDefined();
    expect(migration?.version).toBe(12);
    const sql = migration?.statements.join("\n") ?? "";
    expect(sql).toContain("CREATE INDEX message_mentions_user_created_idx");
    expect(sql).toContain("INSERT OR IGNORE INTO thread_participants");
    expect(sql).toContain("'mention'");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(migration?.version ?? 0);
  });

  it("include the Attachment metadata and pending-cleanup schema at version 8", () => {
    // Ticket 13 adds the Attachment tables additively after ticket 12's
    // migration 7; later tickets append higher versions without rewriting it.
    const attachmentsMigration = MIGRATIONS.find((migration) => migration.version === 8);
    expect(attachmentsMigration?.name).toBe("attachments");
    const sql = attachmentsMigration?.statements.join("\n") ?? "";
    expect(sql).toContain("CREATE TABLE attachments");
    expect(sql).toContain("CREATE TABLE attachment_cleanup");
    expect(sql).toContain("attachments_pending_expiry_idx");
    expect(sql).toContain("attachment_cleanup_queued_at_idx");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
  });

  it("include the Reaction column, table, indexes, and triggers at version 9", () => {
    // Ticket 14 appends Reaction storage after ticket 13's migration 8; later
    // tickets append higher versions without rewriting it.
    const reactionsMigration = MIGRATIONS.find((migration) => migration.version === 9);
    expect(reactionsMigration?.name).toBe("message_reactions");
    const sql = reactionsMigration?.statements.join("\n") ?? "";
    expect(sql).toContain("ALTER TABLE messages ADD COLUMN reactions_version");
    expect(sql).toContain("CREATE TABLE message_reactions");
    expect(sql).toContain("PRIMARY KEY (message_id, user_id, emoji)");
    expect(sql).toContain("message_reactions_conversation_idx");
    expect(sql).toContain("message_reactions_user_id_idx");
    expect(sql).toContain("message_reactions_require_live_message");
    expect(sql).toContain("message_reactions_conversation_matches");
    expect(sql).toContain("message_reactions_immutable");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
  });

  it("include the user Avatar metadata and cleanup-queue schema at version 13", () => {
    const avatarMigration = MIGRATIONS.find((migration) => migration.version === 13);
    expect(avatarMigration?.name).toBe("user_avatars");
    const sql = avatarMigration?.statements.join("\n") ?? "";
    expect(sql).toContain("ALTER TABLE users ADD COLUMN avatar_id TEXT");
    expect(sql).toContain("CREATE UNIQUE INDEX users_avatar_id_idx");
    expect(sql).toContain("CREATE TABLE avatar_cleanup");
    expect(sql).toContain("users_avatar_columns_consistent_update");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(13);
  });

  it("include the pending Avatar upload reservation schema at version 14", () => {
    const pendingAvatarsMigration = MIGRATIONS.find((migration) => migration.version === 14);
    expect(pendingAvatarsMigration?.name).toBe("pending_avatars");
    const sql = pendingAvatarsMigration?.statements.join("\n") ?? "";
    expect(sql).toContain("CREATE TABLE pending_avatars");
    expect(sql).toContain("pending_avatars_expires_idx");
    expect(sql).toContain("pending_avatars_user_idx");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(14);
  });

  it("include indexed rate-limit expiry and distinct Reaction cap trigger at version 15", () => {
    const migration = MIGRATIONS.find((candidate) => candidate.version === 15);
    expect(migration).toBeDefined();
    const sql = migration?.statements.join("\n") ?? "";
    expect(sql).toContain("ALTER TABLE rate_limit_buckets ADD COLUMN expires_at TEXT");
    expect(sql).toContain("rate_limit_buckets_expires_at_idx");
    expect(sql).toContain("message_reactions_distinct_emoji_limit");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(15);
  });

  it("applies Migration 15 additively over an existing v14 database and enforces the 50 distinct Reaction emoji cap", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");

    const nowIso = "2026-12-17T12:00:00.000Z";
    for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= 14)) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }

    // Seed pre-migration state including a legacy rate-limit bucket row.
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_1', 'Migration Test', '${nowIso}', '${nowIso}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
        ('usr_a', 'a@example.test', 'alice', 'Alice', 'hash', '${nowIso}', '${nowIso}'),
        ('usr_b', 'b@example.test', 'bob', 'Bob', 'hash', '${nowIso}', '${nowIso}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
        ('usr_a', 'wsp_1', 'admin', 'active', '${nowIso}', '${nowIso}'),
        ('usr_b', 'wsp_1', 'member', 'active', '${nowIso}', '${nowIso}');
      INSERT INTO conversations (id, kind, last_sequence, created_at)
      VALUES ('cnv_general', 'channel', 1, '${nowIso}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
      VALUES ('cnv_general', 'general', 'public', 1, '${nowIso}');
      INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
      VALUES ('msg_1', 'cnv_general', 'usr_a', 1, 'Hello', 'cid_1', '${nowIso}');
      INSERT INTO rate_limit_buckets (bucket, window_started_at, attempts, updated_at)
      VALUES ('legacy_bucket:1', '${nowIso}', 2, '${nowIso}');
    `);

    // Apply Migration 15+ additively.
    for (const migration of MIGRATIONS.filter((candidate) => candidate.version >= 15)) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }

    // Existing legacy bucket row survives with NULL expires_at.
    const legacyRow = db
      .prepare("SELECT bucket, expires_at FROM rate_limit_buckets WHERE bucket = ?")
      .get("legacy_bucket:1") as { bucket: string; expires_at: string | null } | undefined;
    expect(legacyRow).toEqual({ bucket: "legacy_bucket:1", expires_at: null });

    // Insert 50 distinct emoji on msg_1 by usr_a — all 50 succeed.
    const insertReaction = db.prepare(
      `INSERT INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const emojis = Array.from({ length: 51 }, (_, index) =>
      String.fromCodePoint(0x1f600 + index),
    );
    for (let index = 0; index < 50; index += 1) {
      insertReaction.run("msg_1", "cnv_general", "usr_a", emojis[index]!, nowIso);
    }

    // A 51st distinct emoji is rejected by the SQLite trigger.
    expect(() =>
      insertReaction.run("msg_1", "cnv_general", "usr_a", emojis[50]!, nowIso),
    ).toThrow(/50 distinct Reaction emoji/);

    // Another Member reacting with an already-present emoji is still allowed at cap.
    expect(() =>
      insertReaction.run("msg_1", "cnv_general", "usr_b", emojis[0]!, nowIso),
    ).not.toThrow();

    // Removing the only reaction for one emoji drops distinct count to 49, allowing a new distinct emoji.
    db.prepare(
      "DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?",
    ).run("msg_1", "usr_a", emojis[49]!);
    expect(() =>
      insertReaction.run("msg_1", "cnv_general", "usr_b", emojis[50]!, nowIso),
    ).not.toThrow();

    db.close();
  });
});
