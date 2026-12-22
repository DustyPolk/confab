import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { MIGRATIONS, planMigrations } from "../../src/worker/migrations";

const NOW = "2026-12-20T12:00:00.000Z";

describe("Migration 27: backup status", () => {
  it("upgrades a schema 26 database, with its Projects, Tasks, Whiteboards, and push devices as they were", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    for (const { version, statements } of MIGRATIONS) {
      if (version <= 26) {
        statements.forEach((statement) => db.exec(statement));
      }
    }
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp_test', 'Migration Workspace', '${NOW}', '${NOW}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}');
      INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES ('cnv_general', 'channel', 0, '${NOW}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES ('cnv_general', 'general', 'public', 1, '${NOW}');
      INSERT INTO projects (id, conversation_id, name, created_by, created_at, version) VALUES ('prj_1', 'cnv_general', 'Launch', 'usr_ada', '${NOW}', 3);
      INSERT INTO tasks (id, project_id, title, description, status, priority, assignee_id, due_date, position, created_by, created_at, updated_at, completed_at, version) VALUES
        ('tsk_1', 'prj_1', 'Write the notes', 'All of them', 'todo', 'high', 'usr_ada', '2026-12-31', 1024, 'usr_ada', '${NOW}', '${NOW}', NULL, 1),
        ('tsk_2', 'prj_1', 'Ship', '', 'done', 'none', NULL, NULL, 1536.5, 'usr_ada', '${NOW}', '${NOW}', '${NOW}', 2);
      INSERT INTO whiteboards (id, conversation_id, name, created_by, created_at, updated_at, version, element_count, size) VALUES ('wbd_1', 'cnv_general', 'Plan', 'usr_ada', '${NOW}', '${NOW}', 2, 1, 12);
      INSERT INTO whiteboard_elements (whiteboard_id, element_id, version, version_nonce, deleted_at, revision, size, json) VALUES ('wbd_1', 'el_1', 1, 7, NULL, 2, 12, '{"id":"el_1"}');
      INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_used_at) VALUES ('ses_1', 'usr_ada', 'hash', '${NOW}', '${NOW}', '${NOW}');
      INSERT INTO push_server_key (id, public_key, private_key, created_at) VALUES (1, 'public', 'private', '${NOW}');
      INSERT INTO push_subscriptions (session_id, endpoint, p256dh, auth, created_at) VALUES ('ses_1', 'https://push.example.test/1', 'p256dh', 'auth', '${NOW}');
    `);
    const read = () => ({
      schema: db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name <> 'backup_status' ORDER BY name").all(),
      projects: db.prepare("SELECT * FROM projects").all(),
      tasks: db.prepare("SELECT * FROM tasks ORDER BY id").all(),
      whiteboards: db.prepare("SELECT * FROM whiteboards").all(),
      elements: db.prepare("SELECT * FROM whiteboard_elements").all(),
      pushKey: db.prepare("SELECT * FROM push_server_key").all(),
      pushDevices: db.prepare("SELECT * FROM push_subscriptions").all(),
    });
    const before = read();
    expect(before.projects).toHaveLength(1);
    expect(before.tasks).toHaveLength(2);
    expect(before.elements).toHaveLength(1);
    expect(before.pushKey).toHaveLength(1);
    expect(before.pushDevices).toHaveLength(1);

    const pending = planMigrations(26);
    expect(pending[0]).toMatchObject({ version: 27, name: "backup_status" });
    pending[0]!.statements.forEach((statement) => db.exec(statement));

    expect(read()).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS count FROM backup_status").get()).toEqual({ count: 0 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });
});
