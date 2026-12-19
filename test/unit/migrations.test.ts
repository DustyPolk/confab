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

  it("includes Migration 16 for FTS5 search, Channel topics, Pins, and Notification preferences", () => {
    const migration = MIGRATIONS.find((candidate) => candidate.version === 16);
    expect(migration).toBeDefined();
    expect(migration?.name).toBe("v02_search_topics_pins_notifications");
    const sql = migration?.statements.join("\n") ?? "";
    expect(sql).toContain("CREATE VIRTUAL TABLE message_search_fts USING fts5");
    expect(sql).toContain("ALTER TABLE channels ADD COLUMN topic TEXT DEFAULT NULL");
    expect(sql).toContain("CREATE TABLE conversation_pins");
    expect(sql).toContain("conversation_pins_conversation_pinned_idx");
    expect(sql).toContain("conversation_pins_require_live_message");
    expect(sql).toContain("conversation_pins_conversation_matches");
    expect(sql).toContain("conversation_pins_immutable");
    expect(sql).toContain("conversation_pins_limit");
    expect(sql).toContain("CREATE TABLE conversation_notification_preferences");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(16);
  });

  it("applies Migration 16 additively over a v15 database, backfills FTS5, and enforces topic, Pin, and Notification constraints", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");

    const nowIso = "2026-12-17T12:00:00.000Z";
    for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= 15)) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }

    // Seed pre-Migration-16 state: live root with 2 ordered attachments, live reply,
    // tombstoned message, pending attachment, and a second channel.
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_1', 'Migration 16 Test', '${nowIso}', '${nowIso}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
        ('usr_a', 'a@example.test', 'alice', 'Alice', 'hash', '${nowIso}', '${nowIso}'),
        ('usr_b', 'b@example.test', 'bob', 'Bob', 'hash', '${nowIso}', '${nowIso}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
        ('usr_a', 'wsp_1', 'admin', 'active', '${nowIso}', '${nowIso}'),
        ('usr_b', 'wsp_1', 'member', 'active', '${nowIso}', '${nowIso}');
      INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
        ('cnv_general', 'channel', 30, '${nowIso}'),
        ('cnv_other', 'channel', 1, '${nowIso}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
        ('cnv_general', 'general', 'public', 1, '${nowIso}'),
        ('cnv_other', 'other', 'public', 0, '${nowIso}');
      INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at, deleted_at) VALUES
        ('msg_live', 'cnv_general', 'usr_a', 1, 'Deployment checklist ready', 'cid_live', NULL, '${nowIso}', NULL),
        ('msg_reply', 'cnv_general', 'usr_b', 2, 'Rollout verified in staging', 'cid_reply', 'msg_live', '${nowIso}', NULL),
        ('msg_tomb', 'cnv_general', 'usr_a', 3, '', 'cid_tomb', NULL, '${nowIso}', '${nowIso}'),
        ('msg_other', 'cnv_other', 'usr_a', 1, 'Other channel post', 'cid_other', NULL, '${nowIso}', NULL);
      INSERT INTO attachments (
        id, uploader_id, object_key, filename, content_type, byte_size, status,
        conversation_id, message_id, position, created_at, expires_at, attached_at
      ) VALUES
        ('att_2', 'usr_a', 'attachments/k2', 'second-notes.txt', 'text/plain', 10, 'attached', 'cnv_general', 'msg_live', 1, '${nowIso}', '${nowIso}', '${nowIso}'),
        ('att_1', 'usr_a', 'attachments/k1', 'first-runbook.pdf', 'application/pdf', 20, 'attached', 'cnv_general', 'msg_live', 0, '${nowIso}', '${nowIso}', '${nowIso}'),
        ('att_pending', 'usr_a', 'attachments/kp', 'pending-secret.pdf', 'application/pdf', 20, 'pending', NULL, NULL, NULL, '${nowIso}', '${nowIso}', NULL);
    `);

    // Apply Migrations 16 and 17; Migration 18 rebuilds the index and has its own test.
    for (const migration of MIGRATIONS.filter((candidate) => candidate.version >= 16 && candidate.version <= 17)) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }

    // 1. FTS5 backfill contains only live Messages with ordered Attachment filenames.
    const ftsRows = db
      .prepare(
        "SELECT message_id, conversation_id, body, attachment_names FROM message_search_fts ORDER BY message_id ASC",
      )
      .all() as Array<{
      message_id: string;
      conversation_id: string;
      body: string;
      attachment_names: string;
    }>;
    expect(ftsRows).toEqual([
      {
        message_id: "msg_live",
        conversation_id: "cnv_general",
        body: "Deployment checklist ready",
        attachment_names: "first-runbook.pdf second-notes.txt",
      },
      {
        message_id: "msg_other",
        conversation_id: "cnv_other",
        body: "Other channel post",
        attachment_names: "",
      },
      {
        message_id: "msg_reply",
        conversation_id: "cnv_general",
        body: "Rollout verified in staging",
        attachment_names: "",
      },
    ]);

    // FTS5 MATCH finds both body tokens and attachment filename tokens.
    expect(
      db
        .prepare("SELECT message_id FROM message_search_fts WHERE message_search_fts MATCH ?")
        .all('"runbook"*'),
    ).toEqual([expect.objectContaining({ message_id: "msg_live" })]);
    expect(
      db
        .prepare("SELECT message_id FROM message_search_fts WHERE message_search_fts MATCH ?")
        .all('"staging"*'),
    ).toEqual([expect.objectContaining({ message_id: "msg_reply" })]);

    // 2. channels.topic defaults to NULL, accepts 1..250 chars, rejects empty or > 250 chars.
    const defaultTopic = db
      .prepare("SELECT topic FROM channels WHERE conversation_id = 'cnv_general'")
      .get() as { topic: string | null };
    expect(defaultTopic.topic).toBeNull();
    expect(() =>
      db.prepare("UPDATE channels SET topic = ? WHERE conversation_id = 'cnv_general'").run("a".repeat(250)),
    ).not.toThrow();
    expect(() =>
      db.prepare("UPDATE channels SET topic = ? WHERE conversation_id = 'cnv_general'").run(null),
    ).not.toThrow();
    expect(() =>
      db.prepare("UPDATE channels SET topic = ? WHERE conversation_id = 'cnv_general'").run(""),
    ).toThrow();
    expect(() =>
      db.prepare("UPDATE channels SET topic = ? WHERE conversation_id = 'cnv_general'").run("a".repeat(251)),
    ).toThrow();
    // Identity fields remain strictly immutable after Migration 16.
    expect(() =>
      db.prepare("UPDATE channels SET slug = 'renamed' WHERE conversation_id = 'cnv_other'").run(),
    ).toThrow(/channels cannot be modified/);

    // 3. conversation_pins triggers: live Message, Conversation match, immutability, 25-pin cap.
    const insertPin = db.prepare(
      `INSERT INTO conversation_pins (conversation_id, message_id, pinned_by, pinned_at)
       VALUES (?, ?, ?, ?)`,
    );
    // Reject Tombstone.
    expect(() => insertPin.run("cnv_general", "msg_tomb", "usr_a", nowIso)).toThrow(/live Message/);
    // Reject wrong Conversation.
    expect(() => insertPin.run("cnv_other", "msg_live", "usr_a", nowIso)).toThrow(
      /must match the Message conversation/,
    );
    // Valid Pin + immutability check.
    expect(() => insertPin.run("cnv_general", "msg_live", "usr_a", nowIso)).not.toThrow();
    expect(() =>
      db
        .prepare("UPDATE conversation_pins SET pinned_by = 'usr_b' WHERE message_id = 'msg_live'")
        .run(),
    ).toThrow(/immutable/);

    // Fill up to 25 Pins in cnv_general (1 already inserted + 24 more).
    const insertMessage = db.prepare(
      `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
       VALUES (?, 'cnv_general', 'usr_a', ?, 'pin candidate', ?, ?)`,
    );
    for (let index = 1; index <= 25; index += 1) {
      insertMessage.run(`msg_pin_${index}`, 3 + index, `cid_pin_${index}`, nowIso);
    }
    for (let index = 1; index <= 24; index += 1) {
      insertPin.run("cnv_general", `msg_pin_${index}`, "usr_a", nowIso);
    }
    // 26th Pin in cnv_general is rejected.
    expect(() => insertPin.run("cnv_general", "msg_pin_25", "usr_a", nowIso)).toThrow(/25 Pins/);
    // Another Conversation can still pin.
    expect(() => insertPin.run("cnv_other", "msg_other", "usr_a", nowIso)).not.toThrow();
    // Removing 1 Pin drops cnv_general to 24 and lets the 25th succeed.
    db.prepare("DELETE FROM conversation_pins WHERE conversation_id = 'cnv_general' AND message_id = 'msg_pin_1'").run();
    expect(() => insertPin.run("cnv_general", "msg_pin_25", "usr_a", nowIso)).not.toThrow();

    // 4. conversation_notification_preferences constraint.
    const insertPref = db.prepare(
      `INSERT INTO conversation_notification_preferences (user_id, conversation_id, level, updated_at)
       VALUES (?, ?, ?, ?)`,
    );
    expect(() => insertPref.run("usr_a", "cnv_general", "all", nowIso)).not.toThrow();
    expect(() => insertPref.run("usr_b", "cnv_general", "mentions", nowIso)).not.toThrow();
    expect(() => insertPref.run("usr_a", "cnv_other", "muted", nowIso)).not.toThrow();
    expect(() => insertPref.run("usr_b", "cnv_other", "loud", nowIso)).toThrow();

    db.close();
  });

  it("applies Migration 17 over a v16 database, replacing the timeline and participant indexes with covering ones", () => {
    const db = new DatabaseSync(":memory:");
    for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= 16)) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }
    const indexes = () =>
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>)
        .map((row) => row.name);
    expect(indexes()).toContain("messages_timeline_idx");
    expect(indexes()).toContain("thread_participants_user_id_idx");

    const migration = MIGRATIONS.find((candidate) => candidate.version === 17);
    expect(migration?.name).toBe("unread_count_indexes");
    for (const statement of migration?.statements ?? []) {
      db.exec(statement);
    }

    const after = indexes();
    expect(after).toEqual(
      expect.arrayContaining([
        "messages_timeline_covering_idx",
        "messages_author_timeline_idx",
        "thread_participants_user_conversation_idx",
        "message_mentions_conversation_user_idx",
      ]),
    );
    expect(after).not.toContain("messages_timeline_idx");
    expect(after).not.toContain("thread_participants_user_id_idx");
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(17);
    db.close();
  });
});
