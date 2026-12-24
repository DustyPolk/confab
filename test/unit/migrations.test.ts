import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { openMigrated } from "./support/migrated-sqlite";
import { isProjectChart } from "../../src/shared/project-charts";
import { parseSearchCursor, parseSearchQuery, type SearchCursor } from "../../src/shared/search";
import { searchMessages } from "../../src/worker/domain/search";
import {
  indexMessageForSearch,
  countUnsearchableMessages,
  isSearchIndexRebuilding,
  rebuildSearchIndexUnit,
  removeMessageFromSearchIndex,
  updateMessageSearchIndex,
} from "../../src/worker/domain/search-index";
import { rebuildMessages } from "./search-rebuild-unit";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";

import {
  assertMigration18Schema,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  MigrationPlanError,
  planMigrations,
  SchemaMismatchError,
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
  it("give existing Projects three valid charts at version 27", () => {
    const db = new DatabaseSync(":memory:");
    const run = (migrations: readonly Migration[]): void =>
      migrations.forEach(({ statements }) => statements.forEach((statement) => db.exec(statement)));
    run(MIGRATIONS.slice(0, 26));
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("INSERT INTO projects VALUES ('prj_1', 'cnv_1', 'Old', 'usr_1', '2026-12-01', 1)");
    run(MIGRATIONS.slice(26, 27));
    const row = db.prepare("SELECT charts FROM projects").get();
    const charts = JSON.parse(String(row?.charts)) as unknown[];
    expect(charts).toHaveLength(3);
    expect(charts.every(isProjectChart)).toBe(true);
    db.close();
  });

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

  describe("Migration 18 search index rebuild", () => {
    const nowIso = "2026-12-17T12:00:00.000Z";
    const sameMs = "2026-12-17T12:00:05.123Z";
    const migration18 = MIGRATIONS.find((candidate) => candidate.version === 18)!;

    /** A v17 database as the Migration 16 index maintenance left it. */
    function v17(createdAtOverride?: string): DatabaseSync {
      const db = new DatabaseSync(":memory:");
      db.exec("PRAGMA foreign_keys = ON");
      for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= 17)) {
        for (const statement of migration.statements) db.exec(statement);
      }
      // Search reads these from later migrations.
      db.exec("ALTER TABLE channels ADD COLUMN archived_at TEXT DEFAULT NULL");
      db.exec("CREATE TABLE channel_previous_slugs (conversation_id TEXT, slug TEXT, until TEXT)");
      db.exec("CREATE TABLE group_dms (conversation_id TEXT)");
      db.exec(`CREATE VIEW dm_participants (conversation_id, user_id) AS
        SELECT conversation_id, user_low_id FROM dm_conversations
        UNION ALL SELECT conversation_id, user_high_id FROM dm_conversations`);
      db.exec("ALTER TABLE messages ADD COLUMN channel_mention TEXT");
      db.exec("ALTER TABLE attachments ADD COLUMN voice_duration_ms INTEGER");
      db.exec("ALTER TABLE attachments ADD COLUMN preview_width INTEGER");
      db.exec("ALTER TABLE attachments ADD COLUMN preview_height INTEGER");
      db.exec("ALTER TABLE messages ADD COLUMN link_preview_version INTEGER NOT NULL DEFAULT 0");
      db.exec("CREATE TABLE polls (message_id, options, multiple, closed_at, version)");
      db.exec("CREATE TABLE link_previews (id, message_id, url, title, description, object_key, byte_size, width, height, removed)");
      db.exec("ALTER TABLE message_mentions ADD COLUMN by_handle INTEGER NOT NULL DEFAULT 1");
      db.exec(`
        INSERT INTO workspace (singleton, id, name, created_at, updated_at)
        VALUES (1, 'wsp_1', 'Migration 18 Test', '${nowIso}', '${nowIso}');
        INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
          ('usr_a', 'a@example.test', 'alice', 'Alice', 'hash', '${nowIso}', '${nowIso}'),
          ('usr_b', 'b@example.test', 'bob', 'Bob', 'hash', '${nowIso}', '${nowIso}');
        INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
          ('usr_a', 'wsp_1', 'admin', 'active', '${nowIso}', '${nowIso}'),
          ('usr_b', 'wsp_1', 'member', 'active', '${nowIso}', '${nowIso}');
        INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
          ('cnv_General', 'channel', 6, '${nowIso}'),
          ('cnv_dm', 'dm', 1, '${nowIso}');
        INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
          ('cnv_General', 'general', 'public', 1, '${nowIso}');
        INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
          ('cnv_General', 'usr_a', '${nowIso}'),
          ('cnv_General', 'usr_b', '${nowIso}');
        INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at)
        VALUES ('cnv_dm', 'usr_a', 'usr_b', '${nowIso}');
        INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at, edited_at, deleted_at) VALUES
          ('msg_live', 'cnv_General', 'usr_a', 1, 'Deployment **checklist** ready', 'cid_live', NULL, '${createdAtOverride ?? "2026-12-17T12:00:01.000Z"}', NULL, NULL),
          ('msg_reply', 'cnv_General', 'usr_b', 2, 'Rollout verified in staging', 'cid_reply', 'msg_live', '2026-12-17T12:00:02.000Z', NULL, NULL),
          ('msg_edited', 'cnv_General', 'usr_a', 3, 'Rollout plan v2', 'cid_edited', NULL, '2026-12-17T12:00:03.000Z', '2026-12-17T12:10:00.000Z', NULL),
          ('msg_tomb', 'cnv_General', 'usr_a', 4, '', 'cid_tomb', NULL, '2026-12-17T12:00:04.000Z', NULL, '2026-12-17T12:11:00.000Z'),
          ('msg_tie_z', 'cnv_General', 'usr_b', 5, 'rollout tie zulu', 'cid_tie_z', NULL, '${sameMs}', NULL, NULL),
          ('msg_tie_a', 'cnv_General', 'usr_b', 6, 'rollout tie alpha', 'cid_tie_a', NULL, '${sameMs}', NULL, NULL),
          ('msg_dm', 'cnv_dm', 'usr_a', 1, 'private rollout note', 'cid_dm', NULL, '2026-12-17T12:00:06.000Z', NULL, NULL);
        INSERT INTO attachments (
          id, uploader_id, object_key, filename, content_type, byte_size, status,
          conversation_id, message_id, position, created_at, expires_at, attached_at
        ) VALUES
          ('att_2', 'usr_a', 'attachments/k2', 'second-notes.txt', 'text/plain', 10, 'attached', 'cnv_General', 'msg_live', 1, '${nowIso}', '${nowIso}', '${nowIso}'),
          ('att_1', 'usr_a', 'attachments/k1', 'first-runbook.pdf', 'application/pdf', 20, 'attached', 'cnv_General', 'msg_live', 0, '${nowIso}', '${nowIso}', '${nowIso}'),
          ('att_pending', 'usr_a', 'attachments/kp', 'pending-secret.pdf', 'application/pdf', 20, 'pending', NULL, NULL, NULL, '${nowIso}', '${nowIso}', NULL);
        INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES
          ('msg_live', 'cnv_General', 'Deployment **checklist** ready', 'first-runbook.pdf second-notes.txt'),
          ('msg_reply', 'cnv_General', 'Rollout verified in staging', ''),
          ('msg_edited', 'cnv_General', 'Rollout plan v2', ''),
          ('msg_tie_z', 'cnv_General', 'rollout tie zulu', ''),
          ('msg_tie_a', 'cnv_General', 'rollout tie alpha', ''),
          ('msg_dm', 'cnv_dm', 'private rollout note', '');
      `);
      return db;
    }

    /** Runs Migration 18, then its index rebuild to the end in chunks of `chunkSize`. */
    function migrate(db: DatabaseSync, chunkSize = 2): void {
      for (const statement of migration18.statements) db.exec(statement);
      while (!rebuildMessages(wrap(db), chunkSize)) {
        // Each chunk is its own transaction in the Workspace.
      }
    }

    function wrap(db: DatabaseSync): DomainSqlStorage {
      return {
        exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
          const statement = db.prepare(query);
          const params = bindings as SQLInputValue[];
          const rows = (statement.columns().length > 0 ? statement.all(...params) : (statement.run(...params), [])) as T[];
          return { toArray: () => rows, one: () => rows[0]! };
        },
      };
    }

    function search(db: DatabaseSync, actingUserId: string, q: string): string[] {
      const parsed = parseSearchQuery(q);
      if (!parsed.ok) throw new Error(parsed.message);
      const result = searchMessages(
        wrap(db),
        { actingUserId, parsed: parsed.value, before: null, limit: 50 },
        { maxAttempts: 1_000, windowSeconds: 60 },
        Date.parse(nowIso),
      );
      if (result.status !== "ok") throw new Error(result.status);
      return result.results.map((item) => item.messageId);
    }

    function indexState(db: DatabaseSync) {
      return {
        keys: db.prepare("SELECT id, search_key FROM messages ORDER BY search_key").all(),
        entries: db.prepare("SELECT message_id, conversation_id, body, attachment_names FROM message_search_fts ORDER BY message_id").all(),
        tokens: db.prepare("SELECT rowid, conversation FROM message_search_index ORDER BY rowid").all(),
      };
    }

    it("is named", () => {
      expect(migration18.name).toBe("search_index_order_keys");
    });

    it("rebuilds the index from live Messages with newest-first keys, Conversation tokens, and Attachment filenames", () => {
      const db = v17();
      migrate(db);

      const keyOf = (createdAt: string, slot: number) =>
        (8_796_093_022_207 - Date.parse(createdAt)) * 1024 + slot;
      // Every live Message has a key and Tombstones none; keys sort newest
      // first, and Messages sharing a millisecond take slots in the order the
      // rebuild reaches them (ID descending), which Search re-sorts exactly.
      expect(db.prepare("SELECT id, search_key FROM messages ORDER BY search_key NULLS LAST, id").all()).toEqual([
        { id: "msg_dm", search_key: keyOf("2026-12-17T12:00:06.000Z", 0) },
        { id: "msg_tie_z", search_key: keyOf(sameMs, 0) },
        { id: "msg_tie_a", search_key: keyOf(sameMs, 1) },
        { id: "msg_edited", search_key: keyOf("2026-12-17T12:00:03.000Z", 0) },
        { id: "msg_reply", search_key: keyOf("2026-12-17T12:00:02.000Z", 0) },
        { id: "msg_live", search_key: keyOf("2026-12-17T12:00:01.000Z", 0) },
        { id: "msg_tomb", search_key: null },
      ]);
      // The range ends exactly at the largest exact JavaScript integer.
      expect(keyOf("1970-01-01T00:00:00.000Z", 1023)).toBe(Number.MAX_SAFE_INTEGER);
      expect(keyOf("2248-09-26T15:10:22.207Z", 0)).toBe(0);

      // The index holds exactly the live Messages, with ordered claimed filenames.
      expect(db.prepare("SELECT message_id, conversation_id, body, attachment_names FROM message_search_fts ORDER BY message_id").all()).toEqual([
        { message_id: "msg_dm", conversation_id: "cnv_dm", body: "private rollout note", attachment_names: "" },
        { message_id: "msg_edited", conversation_id: "cnv_General", body: "Rollout plan v2", attachment_names: "" },
        { message_id: "msg_live", conversation_id: "cnv_General", body: "Deployment **checklist** ready", attachment_names: "first-runbook.pdf second-notes.txt" },
        { message_id: "msg_reply", conversation_id: "cnv_General", body: "Rollout verified in staging", attachment_names: "" },
        { message_id: "msg_tie_a", conversation_id: "cnv_General", body: "rollout tie alpha", attachment_names: "" },
        { message_id: "msg_tie_z", conversation_id: "cnv_General", body: "rollout tie zulu", attachment_names: "" },
      ]);
      const tokens = new Set(
        (db.prepare("SELECT conversation FROM message_search_index").all() as Array<{ conversation: string }>).map((row) => row.conversation),
      );
      expect(tokens).toEqual(new Set([`c${Buffer.from("cnv_General").toString("hex").toUpperCase()}`, `c${Buffer.from("cnv_dm").toString("hex").toUpperCase()}`]));
      const objects = db.prepare("SELECT name, type FROM sqlite_master WHERE name IN ('message_search_fts', 'message_search_index')").all();
      expect(objects).toEqual(expect.arrayContaining([
        { name: "message_search_index", type: "table" },
        { name: "message_search_fts", type: "view" },
      ]));

      // Newest first by (created_at DESC, id DESC), Tombstones excluded,
      // filenames searchable, and the DM only for its participants.
      expect(search(db, "usr_a", "rollout")).toEqual(["msg_dm", "msg_tie_z", "msg_tie_a", "msg_edited", "msg_reply"]);
      expect(search(db, "usr_a", "runbook")).toEqual(["msg_live"]);
      expect(search(db, "usr_b", "private")).toEqual(["msg_dm"]);
      db.close();
    });

    it("keeps index writes working after the rebuild, by key, and keeps keys immutable", () => {
      const db = v17();
      migrate(db);
      const sql = wrap(db);
      db.exec(`INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
               VALUES ('msg_new', 'cnv_General', 'usr_a', 7, 'fresh rollout', 'cid_new', '${sameMs}')`);
      indexMessageForSearch(sql, { messageId: "msg_new", conversationId: "cnv_General", body: "fresh rollout", hasAttachments: false });
      const key = (db.prepare("SELECT search_key FROM messages WHERE id = 'msg_new'").get() as { search_key: number }).search_key;
      // The third Message in that millisecond takes the next free slot.
      expect(key % 1024).toBe(2);
      expect(search(db, "usr_a", "rollout")).toEqual(["msg_dm", "msg_tie_z", "msg_tie_a", "msg_new", "msg_edited", "msg_reply"]);

      db.prepare("UPDATE messages SET body = 'renamed launch', edited_at = ? WHERE id = 'msg_new'").run(nowIso);
      updateMessageSearchIndex(sql, { messageId: "msg_new", conversationId: "cnv_General", body: "renamed launch" });
      expect(db.prepare("SELECT rowid FROM message_search_index WHERE body = 'renamed launch'").all()).toEqual([{ rowid: key }]);
      expect(search(db, "usr_a", "launch")).toEqual(["msg_new"]);
      expect(search(db, "usr_a", "fresh")).toEqual([]);

      removeMessageFromSearchIndex(sql, "msg_new");
      expect(search(db, "usr_a", "launch")).toEqual([]);
      expect(db.prepare("SELECT count(*) AS n FROM message_search_index").get()).toEqual({ n: 6 });

      expect(() => db.exec("UPDATE messages SET search_key = search_key + 1 WHERE id = 'msg_live'")).toThrow(/cannot change/);
      expect(() => db.exec("INSERT INTO message_search_fts VALUES ('msg_live', 'cnv_General', 'dup', '')")).toThrow();
      expect(() => db.exec("INSERT INTO message_search_fts VALUES ('msg_live', 'cnv_dm', 'wrong', '')")).toThrow(/same Conversation/);
      db.close();
    });

    it("is all-or-nothing: an interrupted run leaves schema 17 intact and a rerun converges", () => {
      const clean = v17();
      migrate(clean);
      const expected = indexState(clean);
      clean.close();

      const db = v17();
      const v17Index = () => ({
        schema: db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all(),
        matches: db.prepare("SELECT message_id FROM message_search_fts WHERE message_search_fts MATCH 'rollout' ORDER BY message_id").all(),
      });
      const before = v17Index();
      expect(before.matches).toHaveLength(5);
      // The migration runner applies a migration inside one transaction. Stop
      // after every prefix of the statements and roll back, as a crash would.
      for (let stop = 1; stop < migration18.statements.length; stop += 1) {
        db.exec("BEGIN");
        for (const statement of migration18.statements.slice(0, stop)) db.exec(statement);
        db.exec("ROLLBACK");
        expect(v17Index(), `stopped after ${stop}`).toEqual(before);
      }
      db.exec("BEGIN");
      migrate(db);
      db.exec("COMMIT");
      expect(indexState(db)).toEqual(expected);
      expect(planMigrations(LATEST_SCHEMA_VERSION)).toEqual([]);
      db.close();
    });

    it("changes only the schema, and Search answers that it is rebuilding until the rebuild ends", () => {
      const db = v17();
      for (const statement of migration18.statements) db.exec(statement);
      const sql = wrap(db);
      expect(isSearchIndexRebuilding(sql)).toBe(true);
      expect(db.prepare("SELECT count(*) AS n FROM message_search_index").get()).toEqual({ n: 0 });
      const rebuilding = () =>
        searchMessages(
          sql,
          { actingUserId: "usr_a", parsed: (parseSearchQuery("rollout") as { ok: true; value: never }).value, before: null, limit: 50 },
          { maxAttempts: 1_000, windowSeconds: 60 },
          Date.parse(nowIso),
        ).status;
      expect(rebuilding()).toBe("rebuilding");
      // Six live Messages in chunks of four: the first chunk leaves it unfinished.
      expect(rebuildMessages(sql, 4)).toBe(false);
      expect(rebuilding()).toBe("rebuilding");
      expect(rebuildMessages(sql, 4)).toBe(true);
      expect(isSearchIndexRebuilding(sql)).toBe(false);
      expect(search(db, "usr_a", "rollout")).toEqual(["msg_dm", "msg_tie_z", "msg_tie_a", "msg_edited", "msg_reply"]);
      // A Workspace created at schema 18 has nothing to rebuild.
      const fresh = new DatabaseSync(":memory:");
      for (const migration of MIGRATIONS) for (const statement of migration.statements) fresh.exec(statement);
      expect(isSearchIndexRebuilding(wrap(fresh))).toBe(false);
      fresh.close();
      db.close();
    });

    it("rebuilds to the same index whatever the chunk size, and a chunk lost to a crash is redone", () => {
      const reference = v17();
      migrate(reference, 1_000);
      const expected = indexState(reference);
      reference.close();
      for (const chunkSize of [1, 2, 3, 6, 7]) {
        const db = v17();
        migrate(db, chunkSize);
        expect(indexState(db), `chunks of ${chunkSize}`).toEqual(expected);
        db.close();
      }

      // Every chunk first runs and rolls back, as a crash before its commit
      // would, then runs again.
      const db = v17();
      for (const statement of migration18.statements) db.exec(statement);
      const sql = wrap(db);
      for (let chunks = 0; chunks < 20; chunks += 1) {
        db.exec("BEGIN");
        rebuildMessages(sql, 2);
        db.exec("ROLLBACK");
        if (rebuildMessages(sql, 2)) break;
      }
      expect(isSearchIndexRebuilding(sql)).toBe(false);
      expect(indexState(db)).toEqual(expected);
      db.close();
    });

    it("keeps sends, edits, and Tombstones made during the rebuild", () => {
      const db = v17();
      for (const statement of migration18.statements) db.exec(statement);
      const sql = wrap(db);
      // The first chunk indexes msg_dm and msg_tie_z only.
      expect(rebuildMessages(sql, 2)).toBe(false);
      db.exec(`INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
               VALUES ('msg_during', 'cnv_General', 'usr_a', 7, 'rollout during rebuild', 'cid_during', '2026-12-17T12:30:00.000Z')`);
      indexMessageForSearch(sql, { messageId: "msg_during", conversationId: "cnv_General", body: "rollout during rebuild", hasAttachments: false });
      // Edit one Message the rebuild has reached and one it has not.
      db.prepare("UPDATE messages SET body = 'tie zulu renamed', edited_at = ? WHERE id = 'msg_tie_z'").run(nowIso);
      updateMessageSearchIndex(sql, { messageId: "msg_tie_z", conversationId: "cnv_General", body: "tie zulu renamed" });
      db.prepare("UPDATE messages SET body = 'reply renamed', edited_at = ? WHERE id = 'msg_reply'").run(nowIso);
      updateMessageSearchIndex(sql, { messageId: "msg_reply", conversationId: "cnv_General", body: "reply renamed" });
      // Tombstone one the rebuild has not reached.
      db.prepare("UPDATE messages SET body = '', deleted_at = ? WHERE id = 'msg_edited'").run(nowIso);
      removeMessageFromSearchIndex(sql, "msg_edited");
      while (!rebuildMessages(sql, 2)) {
        // Finish the rebuild.
      }
      expect(search(db, "usr_a", "rollout")).toEqual(["msg_during", "msg_dm", "msg_tie_a"]);
      expect(search(db, "usr_a", "renamed")).toEqual(["msg_tie_z", "msg_reply"]);
      expect(search(db, "usr_a", "runbook")).toEqual(["msg_live"]);
      expect(db.prepare("SELECT count(*) AS n FROM message_search_index").get()).toEqual({ n: 6 });
      expect(countUnsearchableMessages(sql)).toBe(0);
      db.close();
    });

    it("indexes Messages from before 1970 or after 2248 at the nearest end of the key range, in order", () => {
      const db = v17("1969-07-20T20:17:40.000Z");
      migrate(db);
      const sql = wrap(db);
      const edges: Array<readonly [string, string]> = [
        ["msg_e_epoch_a", "1970-01-01T00:00:00.000Z"],
        ["msg_e_epoch_b", "1970-01-01T00:00:00.000Z"],
        ["msg_e_epoch_next", "1970-01-01T00:00:00.001Z"],
        ["msg_e_last", "2248-09-26T15:10:22.207Z"],
        ["msg_e_last_prev", "2248-09-26T15:10:22.206Z"],
        ["msg_e_after", "2248-09-26T15:10:22.208Z"],
        ["msg_e_far", "9999-12-31T23:59:59.999Z"],
        ["msg_e_before", "0001-01-01T00:00:00.000Z"],
      ];
      edges.forEach(([id, createdAt], index) => {
        db.exec(`INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
                 VALUES ('${id}', 'cnv_General', 'usr_a', ${10 + index}, 'edge checklist', 'cid_${id}', '${createdAt}')`);
        indexMessageForSearch(sql, { messageId: id, conversationId: "cnv_General", body: "edge checklist", hasAttachments: false });
      });
      const keys = new Map(
        (db.prepare("SELECT id, search_key FROM messages").all() as Array<{ id: string; search_key: number }>).map((row) => [row.id, row.search_key]),
      );
      // Inside the range each millisecond has its own block; outside it,
      // Messages share the block of the nearest end, and every key is exact.
      expect(keys.get("msg_e_last")).toBe(0);
      expect(keys.get("msg_e_after")).toBe(1);
      expect(keys.get("msg_e_far")).toBe(2);
      expect(keys.get("msg_e_last_prev")).toBe(1024);
      expect(keys.get("msg_e_epoch_next")).toBe(8_796_093_022_206 * 1024);
      expect(keys.get("msg_live")).toBe(8_796_093_022_207 * 1024);
      expect(keys.get("msg_e_epoch_a")).toBe(8_796_093_022_207 * 1024 + 1);
      expect(keys.get("msg_e_before")).toBe(8_796_093_022_207 * 1024 + 3);
      for (const [id, key] of keys) expect(Number.isSafeInteger(key), id).toBe(id !== "msg_tomb");

      // Newest first by (created_at DESC, id DESC), in one page and across
      // pages that end inside a shared block.
      const expected = [
        "msg_e_far", "msg_e_after", "msg_e_last", "msg_e_last_prev",
        "msg_e_epoch_next", "msg_e_epoch_b", "msg_e_epoch_a", "msg_live", "msg_e_before",
      ];
      const parsed = parseSearchQuery("checklist");
      if (!parsed.ok) throw new Error(parsed.message);
      for (const limit of [50, 1, 2, 3]) {
        const ids: string[] = [];
        let before: SearchCursor | null = null;
        for (let page = 0; page < 20; page += 1) {
          const result = searchMessages(
            sql,
            { actingUserId: "usr_a", parsed: parsed.value, before, limit },
            { maxAttempts: 1_000, windowSeconds: 60 },
            Date.parse(nowIso),
          );
          if (result.status !== "ok") throw new Error(result.status);
          ids.push(...result.results.map((item) => item.messageId));
          if (result.nextCursor === null) break;
          before = parseSearchCursor(result.nextCursor);
        }
        expect(ids, `limit ${limit}`).toEqual(expected);
      }
      expect(countUnsearchableMessages(sql)).toBe(0);
      db.close();
    });

    it("sends but does not index a Message whose block is full or whose created_at SQLite cannot read", () => {
      const db = v17();
      // 1,024 Messages already share one millisecond before the migration;
      // the 1,025th gets no key instead of failing the migration.
      const insert = db.prepare(`INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
                                 VALUES (?, 'cnv_General', 'usr_b', ?, 'burst rollout', ?, '2030-01-01T00:00:00.000Z')`);
      for (let i = 0; i < 1025; i += 1) {
        const id = `msg_burst_${String(i).padStart(4, "0")}`;
        insert.run(id, 100 + i, `cid_${id}`);
      }
      migrate(db);
      const sql = wrap(db);
      // The rebuild reaches them in ID descending order, so the first by ID is left out.
      expect(db.prepare("SELECT search_key FROM messages WHERE id = 'msg_burst_0000'").get()).toEqual({ search_key: null });
      expect(countUnsearchableMessages(sql)).toBe(1);

      // After the migration, the same holds for a send into the full block
      // and for a created_at SQLite cannot read: the send succeeds unindexed.
      const late: Array<readonly [string, string]> = [["msg_burst_late", "2030-01-01T00:00:00.000Z"], ["msg_garbled", "not a time"]];
      for (const [id, createdAt] of late) {
        db.exec(`INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
                 VALUES ('${id}', 'cnv_General', 'usr_b', ${id.length + 2000}, 'burst rollout', 'cid_${id}', '${createdAt}')`);
        expect(() => indexMessageForSearch(sql, { messageId: id, conversationId: "cnv_General", body: "burst rollout", hasAttachments: false })).not.toThrow();
      }
      expect(countUnsearchableMessages(sql)).toBe(3);
      // Edits and Tombstones of an unindexed Message touch no index entry;
      // a Tombstone takes it off the list of unindexed Messages.
      expect(
        db.prepare("SELECT message_id FROM search_unindexed_messages ORDER BY message_id").all().map((row) => row.message_id),
      ).toEqual(["msg_burst_0000", "msg_burst_late", "msg_garbled"]);
      updateMessageSearchIndex(sql, { messageId: "msg_garbled", conversationId: "cnv_General", body: "still garbled" });
      expect(countUnsearchableMessages(sql)).toBe(3);
      db.prepare("UPDATE messages SET body = '', deleted_at = ? WHERE id = 'msg_burst_late'").run(nowIso);
      removeMessageFromSearchIndex(sql, "msg_burst_late");
      expect(countUnsearchableMessages(sql)).toBe(2);
      expect(db.prepare("SELECT count(*) AS n FROM message_search_index").get()).toEqual({ n: 6 + 1024 });

      const indexed = search(db, "usr_a", "burst");
      expect(indexed).toHaveLength(50);
      expect(indexed[0]).toBe("msg_burst_1024");
      db.close();
    });

    it("stops a rebuild unit at its Message, byte, or time budget, never before one Message", () => {
      const run = (budget: Partial<Parameters<typeof rebuildSearchIndexUnit>[1]>) => {
        const db = v17();
        for (const statement of migration18.statements) db.exec(statement);
        const sql = wrap(db);
        const first = rebuildSearchIndexUnit(sql, {
          maxMessages: Number.POSITIVE_INFINITY,
          maxBytes: Number.POSITIVE_INFINITY,
          maxMs: Number.POSITIVE_INFINITY,
          now: () => 0,
          ...budget,
        });
        const state = db.prepare("SELECT message_id, done, total FROM search_index_rebuild").get();
        db.close();
        return { first, state };
      };
      // Seven Messages, one a Tombstone, newest first: msg_dm, msg_tie_z,
      // msg_tie_a, msg_edited, msg_reply, msg_tomb, msg_live.
      expect(run({})).toEqual({
        first: { finished: true, done: 7, total: 7, walked: 7, bytes: expect.any(Number) },
        state: undefined,
      });
      expect(run({ maxMessages: 3 })).toMatchObject({
        first: { finished: false, done: 3, total: 7, walked: 3 },
        state: { message_id: "msg_tie_a", done: 3, total: 7 },
      });
      // A byte budget smaller than any body still indexes one Message.
      expect(run({ maxBytes: 1 })).toMatchObject({ first: { finished: false, walked: 1 }, state: { message_id: "msg_dm" } });
      // Each statement reads one step; the clock is checked between steps.
      let clock = 0;
      expect(run({ maxMs: 10, now: () => (clock += 20) })).toMatchObject({ first: { finished: true, walked: 7 } });
    });

    it("counts attached file names, which are indexed too, toward a rebuild unit's byte budget", () => {
      const db = v17();
      // Twenty Messages newer than the rest, each with a 4-byte body and ten
      // attached files named with 255 characters: 2,554 indexed bytes each.
      const insertMessage = db.prepare(`INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
                                        VALUES (?, 'cnv_General', 'usr_a', ?, 'file', ?, ?)`);
      const insertAttachment = db.prepare(`INSERT INTO attachments (
          id, uploader_id, object_key, filename, content_type, byte_size, status,
          conversation_id, message_id, position, created_at, expires_at, attached_at
        ) VALUES (?, 'usr_a', ?, ?, 'text/plain', 1, 'attached', 'cnv_General', ?, ?, '${nowIso}', '${nowIso}', '${nowIso}')`);
      for (let i = 0; i < 20; i += 1) {
        const id = `msg_files_${String(i).padStart(2, "0")}`;
        insertMessage.run(id, 100 + i, `cid_${id}`, `2027-01-01T00:00:${String(i).padStart(2, "0")}.000Z`);
        for (let position = 0; position < 10; position += 1) {
          const name = `${position}`.padEnd(255, "n");
          insertAttachment.run(`att_${id}_${position}`, `attachments/${id}/${position}`, name, id, position);
        }
      }
      for (const statement of migration18.statements) db.exec(statement);
      const perMessage = 4 + 10 * 255;
      const unit = rebuildSearchIndexUnit(wrap(db), {
        maxMessages: Number.POSITIVE_INFINITY,
        maxBytes: 5 * perMessage,
        maxMs: Number.POSITIVE_INFINITY,
        now: () => 0,
      });
      expect(unit).toEqual({ finished: false, done: 5, total: 27, walked: 5, bytes: 5 * perMessage });
      db.close();
    });

    it("names a schema 18 database written by an unreleased form of Migration 18", () => {
      const db = new DatabaseSync(":memory:");
      for (const migration of MIGRATIONS) for (const statement of migration.statements) db.exec(statement);
      const sql = wrap(db);
      expect(() => assertMigration18Schema(sql)).not.toThrow();
      db.exec("DROP TABLE search_unindexed_messages");
      expect(() => assertMigration18Schema(sql)).toThrow(SchemaMismatchError);
      expect(() => assertMigration18Schema(sql)).toThrow(/unreleased form of Migration 18.*reset the development database/);
      db.close();
    });
  });

  it("ends sessions 90 days after sign-in and leaves shorter ones alone (Migration 30)", () => {
    const db = openMigrated(29);
    db.exec(`
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
      VALUES ('usr_a', 'ada@example.test', 'ada', 'Ada', 'hash', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at) VALUES
        ('ses_old', 'usr_a', 'h1', '2026-01-01T00:00:00.123Z', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z'),
        ('ses_new', 'usr_a', 'h2', '2026-11-20T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z');
    `);
    const migration = MIGRATIONS.find((entry) => entry.name === "session_devices_and_maximum_age")!;
    for (const statement of migration.statements) db.exec(statement);
    const rows = db.prepare("SELECT id, expires_at, browser, system FROM sessions ORDER BY id").all();
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { id: "ses_new", expires_at: "2026-12-31T00:00:00.000Z", browser: null, system: null },
      { id: "ses_old", expires_at: "2026-04-01T00:00:00.123Z", browser: null, system: null },
    ]);
    db.close();
  });

  it("lets the sessions from before keep a Device copy (Migration 31)", () => {
    const db = openMigrated(30);
    db.exec(`
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
      VALUES ('usr_a', 'ada@example.test', 'ada', 'Ada', 'hash', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at)
      VALUES ('ses_a', 'usr_a', 'h1', '2026-11-20T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z');
    `);
    const migration = MIGRATIONS.find((entry) => entry.name === "session_device_copy_choice")!;
    for (const statement of migration.statements) db.exec(statement);
    expect({ ...db.prepare("SELECT keeps_device_copy FROM sessions").get() }).toEqual({ keeps_device_copy: 1 });
    expect(() => db.exec("UPDATE sessions SET keeps_device_copy = 2")).toThrow();
    db.close();
  });
});
