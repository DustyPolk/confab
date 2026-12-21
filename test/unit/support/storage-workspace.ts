import type { DatabaseSync } from "node:sqlite";

import { openMigrated } from "./migrated-sqlite";

export const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
export const NOW_ISO = new Date(NOW).toISOString();

/** A migrated database holding one Workspace, two Members, and #general with a Message `msg_1`. */
export function openStorageWorkspace(): DatabaseSync {
  const db = openMigrated();
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_1', 'Test Workspace', '${NOW_ISO}', '${NOW_ISO}');
    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'hash', '${NOW_ISO}', '${NOW_ISO}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW_ISO}', '${NOW_ISO}');
    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_alice', 'wsp_1', 'admin', 'active', '${NOW_ISO}', '${NOW_ISO}'),
      ('usr_bob', 'wsp_1', 'member', 'active', '${NOW_ISO}', '${NOW_ISO}');
    INSERT INTO conversations (id, kind, last_sequence, created_at)
    VALUES ('cnv_general', 'channel', 1, '${NOW_ISO}');
    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
    VALUES ('cnv_general', 'general', 'public', 1, '${NOW_ISO}');
    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_alice', '${NOW_ISO}'),
      ('cnv_general', 'usr_bob', '${NOW_ISO}');
    INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at)
    VALUES ('msg_1', 'cnv_general', 'usr_alice', 1, 'hello', 'cmid_1', '${NOW_ISO}');
  `);
  return db;
}

/**
 * Inserts an Attachment row that references `objectKey`, attached to `msg_1`
 * or still pending; a pending row's bytes have landed unless `stored` is false.
 */
export function insertAttachment(
  db: DatabaseSync,
  id: string,
  objectKey: string,
  status: "attached" | "pending",
  options: { stored?: boolean } = {},
): void {
  const attached = status === "attached";
  db.prepare(
    `INSERT INTO attachments (
       id, uploader_id, object_key, filename, content_type, byte_size, status, stored,
       conversation_id, message_id, position, created_at, expires_at, attached_at
     ) VALUES (?, 'usr_alice', ?, 'f.bin', 'application/octet-stream', 100, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    objectKey,
    status,
    options.stored === false ? 0 : 1,
    attached ? "cnv_general" : null,
    attached ? "msg_1" : null,
    attached ? 0 : null,
    NOW_ISO,
    NOW_ISO,
    attached ? NOW_ISO : null,
  );
}

/** Queues `objectKey` for deletion in `table` at `queuedAtMs`. */
export function queueObject(
  db: DatabaseSync,
  table: "attachment_cleanup" | "avatar_cleanup",
  objectKey: string,
  queuedAtMs: number,
): void {
  const idColumn = table === "attachment_cleanup" ? "attachment_id" : "avatar_id";
  const reason = table === "attachment_cleanup" ? "message_deleted" : "replaced";
  db.prepare(`INSERT INTO ${table} (object_key, ${idColumn}, reason, queued_at) VALUES (?, ?, ?, ?)`).run(
    objectKey,
    `id_${objectKey}`,
    reason,
    new Date(queuedAtMs).toISOString(),
  );
}
