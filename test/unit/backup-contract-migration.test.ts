import { describe, expect, it } from "vitest";

import { MIGRATIONS } from "../../src/worker/migrations";
import { domainSql, openMigrated } from "./support/migrated-sqlite";
import { drainCleanupQueueBatch, nextCleanupDueAtMs } from "../../src/worker/domain/local-r2";
import { R2_DELETE_GRACE_SECONDS } from "../../src/worker/config";
import { NOW, NOW_ISO } from "./support/storage-workspace";

const VERSION = 23;

/**
 * Runs the real migrations up to Migration 22, fills the database the way a
 * deployment from before the delete grace holds it, then runs Migration 23.
 */
function upgraded() {
  const db = openMigrated(VERSION - 1);
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_1', 'Migration Workspace', '${NOW_ISO}', '${NOW_ISO}');
    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
    VALUES ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW_ISO}', '${NOW_ISO}');
    INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES ('cnv_general', 'channel', 1, '${NOW_ISO}');
    INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
    VALUES ('msg_1', 'cnv_general', 'usr_ada', 1, 'hello', 'cmid_1', '${NOW_ISO}');
    INSERT INTO attachments (
      id, uploader_id, object_key, filename, content_type, byte_size, status,
      conversation_id, message_id, position, created_at, expires_at, attached_at
    ) VALUES
      ('att_live', 'usr_ada', 'obj_live', 'a.bin', 'application/octet-stream', 5, 'attached', 'cnv_general', 'msg_1', 0, '${NOW_ISO}', '${NOW_ISO}', '${NOW_ISO}'),
      ('att_wait', 'usr_ada', 'obj_wait', 'b.bin', 'application/octet-stream', 7, 'pending', NULL, NULL, NULL, '${NOW_ISO}', '${NOW_ISO}', NULL);
    INSERT INTO attachment_cleanup (object_key, attachment_id, reason, queued_at) VALUES
      ('obj_old', 'att_old', 'message_deleted', '${new Date(NOW - 7 * 3_600_000).toISOString()}'),
      ('obj_recent', 'att_recent', 'message_deleted', '${new Date(NOW - 60_000).toISOString()}');
    INSERT INTO avatar_cleanup (object_key, avatar_id, reason, queued_at)
    VALUES ('avtobj_old', 'avt_old', 'replaced', '${new Date(NOW - 8 * 3_600_000).toISOString()}');
  `);
  const migration = MIGRATIONS.find((candidate) => candidate.version === VERSION);
  if (migration === undefined) {
    throw new Error(`Migration ${VERSION} is missing.`);
  }
  for (const statement of migration.statements) {
    db.exec(statement);
  }
  return db;
}

describe("Migration 23: backup contract and R2 delete grace", () => {
  it("keeps every queued deletion and starts it without failures or a retry time", () => {
    const db = upgraded();
    expect(
      db.prepare("SELECT object_key, queued_at, failures, retry_at FROM attachment_cleanup ORDER BY object_key").all(),
    ).toEqual([
      { object_key: "obj_old", queued_at: new Date(NOW - 7 * 3_600_000).toISOString(), failures: 0, retry_at: null },
      { object_key: "obj_recent", queued_at: new Date(NOW - 60_000).toISOString(), failures: 0, retry_at: null },
    ]);
    expect(db.prepare("SELECT object_key, failures, retry_at FROM avatar_cleanup").all()).toEqual([
      { object_key: "avtobj_old", failures: 0, retry_at: null },
    ]);
  });

  it("exposes the contract and the references of rows that existed before it", () => {
    const db = upgraded();
    expect(db.prepare("SELECT version, r2_delete_grace_seconds FROM backup_contract").all()).toEqual([
      { version: 1, r2_delete_grace_seconds: 21_600 },
    ]);
    expect(db.prepare("SELECT object_key, kind, required FROM r2_object_references ORDER BY object_key").all()).toEqual([
      { object_key: "obj_live", kind: "attachment", required: 1 },
      { object_key: "obj_wait", kind: "attachment", required: 0 },
    ]);
  });

  it("reads an attached row from before it as stored, and a pending one as not, so that one cannot be claimed", () => {
    const db = upgraded();
    expect(db.prepare("SELECT id, status, stored FROM attachments ORDER BY id").all()).toEqual([
      { id: "att_live", status: "attached", stored: 1 },
      { id: "att_wait", status: "pending", stored: 0 },
    ]);
  });

  it("records 0 bytes for rows queued before it, and counts the bytes of rows queued after it until they are deleted", () => {
    const db = upgraded();
    const totals = () => db.prepare("SELECT queue, bytes FROM r2_queued_bytes ORDER BY queue").all();
    expect(db.prepare("SELECT byte_size FROM attachment_cleanup UNION ALL SELECT byte_size FROM avatar_cleanup").all()).toEqual([
      { byte_size: 0 },
      { byte_size: 0 },
      { byte_size: 0 },
    ]);
    expect(totals()).toEqual([
      { queue: "attachment_cleanup", bytes: 0 },
      { queue: "avatar_cleanup", bytes: 0 },
    ]);
    db.exec(`
      INSERT INTO attachment_cleanup (object_key, attachment_id, reason, queued_at, byte_size)
      VALUES ('obj_new', 'att_new', 'expired', '${NOW_ISO}', 300);
      INSERT INTO avatar_cleanup (object_key, avatar_id, reason, queued_at, byte_size)
      VALUES ('avtobj_new', 'avt_new', 'removed', '${NOW_ISO}', 40);
    `);
    expect(totals()).toEqual([
      { queue: "attachment_cleanup", bytes: 300 },
      { queue: "avatar_cleanup", bytes: 40 },
    ]);
    db.exec("DELETE FROM attachment_cleanup WHERE object_key IN ('obj_new', 'obj_old'); DELETE FROM avatar_cleanup;");
    expect(totals()).toEqual([
      { queue: "attachment_cleanup", bytes: 0 },
      { queue: "avatar_cleanup", bytes: 0 },
    ]);
  });

  it("measures the grace of an upgraded queue from when each row was queued", async () => {
    const db = upgraded();
    const sql = domainSql(db);
    // Past the grace: obj_old (7 h ago). Inside it: obj_recent (1 min ago), due in 5 h 59 min.
    expect(nextCleanupDueAtMs(sql, R2_DELETE_GRACE_SECONDS)).toBe(NOW - 8 * 3_600_000 + 6 * 3_600_000);
    const deleted: string[] = [];
    const drained = await drainCleanupQueueBatch({
      table: "attachment_cleanup",
      transactionSync: (work) => work(sql),
      deleteObjectKeys: async (keys) => {
        deleted.push(...keys);
        return { deletedKeys: [...keys], failedKeys: [] };
      },
      nowMs: NOW,
      graceSeconds: R2_DELETE_GRACE_SECONDS,
      retryBaseMs: 60_000,
    });
    expect(drained.deletedKeys).toEqual(["obj_old"]);
    expect(deleted).toEqual(["obj_old"]);
    expect(db.prepare("SELECT object_key FROM attachment_cleanup").all()).toEqual([{ object_key: "obj_recent" }]);
  });

  it("rewrites no table: views, two small tables, triggers, columns with constant defaults, and an update of pending rows only", () => {
    const migration = MIGRATIONS.find((candidate) => candidate.version === VERSION)!;
    const kinds = migration.statements.map((statement) => {
      const text = statement.replace(/\s+/g, " ").trim();
      const match = /^(CREATE TABLE (?:r2_delete_grace|r2_queued_bytes)|INSERT INTO (?:r2_delete_grace|r2_queued_bytes)|CREATE VIEW (?:backup_contract|r2_object_references)|ALTER TABLE (?:attachment|avatar)_cleanup ADD COLUMN \w+ [A-Z]+(?: NOT NULL DEFAULT 0)?|ALTER TABLE attachments ADD COLUMN stored INTEGER NOT NULL DEFAULT 1|UPDATE attachments SET stored = 0 WHERE status = 'pending'|CREATE INDEX (?:attachment|avatar)_cleanup_retry_idx ON (?:attachment|avatar)_cleanup|CREATE TRIGGER (?:attachment|avatar)_cleanup_bytes_(?:queued|released) AFTER (?:INSERT|DELETE) ON (?:attachment|avatar)_cleanup|CREATE TRIGGER attachments_claim_requires_stored BEFORE UPDATE OF status ON attachments)(?:\b|$)/.exec(text);
      return match === null ? `UNEXPECTED: ${text.slice(0, 60)}` : "ok";
    });
    expect(kinds.filter((kind) => kind !== "ok")).toEqual([]);
  });
});
