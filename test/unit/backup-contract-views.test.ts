import { describe, expect, it } from "vitest";

import { R2_DELETE_GRACE_SECONDS } from "../../src/worker/config";
import { openMigrated } from "./support/migrated-sqlite";
import { insertAttachment, NOW_ISO, openStorageWorkspace } from "./support/storage-workspace";

/**
 * The views are the whole interface between the app's schema and the backup
 * scripts, which read them from a snapshot of the database. A column that
 * holds an R2 object key and is missing from `r2_object_references` makes a
 * backup leave that object out.
 */
describe("backup_contract", () => {
  it("reports contract version 3 and the delete grace the Worker uses", () => {
    const db = openMigrated();
    expect(db.prepare("SELECT version, r2_delete_grace_seconds FROM backup_contract").all()).toEqual([
      { version: 4, r2_delete_grace_seconds: R2_DELETE_GRACE_SECONDS },
    ]);
  });

  it("follows the grace the Worker records at startup", () => {
    const db = openMigrated();
    db.prepare("UPDATE r2_delete_grace SET seconds = ?").run(5);
    expect(db.prepare("SELECT r2_delete_grace_seconds AS s FROM backup_contract").get()).toEqual({ s: 5 });
  });

  it("cannot hold two grace rows or a grace of zero", () => {
    const db = openMigrated();
    expect(() => db.prepare("INSERT INTO r2_delete_grace (singleton, seconds) VALUES (2, 10)").run()).toThrow();
    expect(() => db.prepare("UPDATE r2_delete_grace SET seconds = 0").run()).toThrow();
  });
});

describe("r2_object_references", () => {
  /** Every column in the schema whose name ends in `object_key`, as `table.column`. */
  function objectKeyColumns(db: ReturnType<typeof openMigrated>): string[] {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    return tables.flatMap(({ name }) =>
      (db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>)
        .filter((column) => column.name.endsWith("object_key"))
        .map((column) => `${name}.${column.name}`),
    );
  }

  it("covers every column of the schema that holds an R2 object key", () => {
    const db = openMigrated();
    // The cleanup queues hold keys of objects that no row references any more, so they are not references.
    const queues = ["attachment_cleanup.object_key", "avatar_cleanup.object_key"];
    const referencing = objectKeyColumns(db).filter((column) => !queues.includes(column));
    expect(
      referencing,
      "A column that holds an R2 object key is not in this list. Add it to the r2_object_references view in a new migration, to the seeding below, and to this list; a backup copies only the objects the view names.",
    ).toEqual([
      "attachments.object_key",
      "attachments.preview_object_key",
      "custom_emoji.object_key",
      "link_previews.object_key",
      "pending_avatars.object_key",
      "users.avatar_object_key",
    ]);
  });

  it("lists the key of every row that references an object, and whether a snapshot must hold the object", () => {
    const db = openStorageWorkspace();
    insertAttachment(db, "att_live", "obj_attached", "attached");
    insertAttachment(db, "att_wait", "obj_pending", "pending");
    insertAttachment(db, "att_streaming", "obj_streaming", "pending", { stored: false });
    db.prepare(
      `UPDATE attachments SET preview_object_key = 'obj_preview', preview_content_type = 'image/webp',
                              preview_byte_size = 10, preview_width = 2, preview_height = 1 WHERE id = 'att_wait'`,
    ).run();
    db.prepare(
      `UPDATE users SET avatar_id = 'avt_1', avatar_object_key = 'obj_avatar', avatar_content_type = 'image/png',
                        avatar_byte_size = 10, avatar_updated_at = ?, updated_at = ? WHERE id = 'usr_bob'`,
    ).run(NOW_ISO, NOW_ISO);
    db.prepare(
      `INSERT INTO pending_avatars (avatar_id, user_id, object_key, content_type, byte_size, created_at, expires_at)
       VALUES ('avt_2', 'usr_alice', 'obj_pending_avatar', 'image/png', 10, ?, ?)`,
    ).run(NOW_ISO, NOW_ISO);
    db.prepare(
      `INSERT INTO custom_emoji (id, name, object_key, content_type, byte_size, added_by, created_at)
       VALUES ('emj_1', 'parrot', 'obj_emoji', 'image/gif', 10, 'usr_alice', ?)`,
    ).run(NOW_ISO);
    db.prepare(
      `INSERT INTO link_previews (id, message_id, url, title, object_key, content_type, byte_size, width, height, removed, created_at)
       VALUES ('lnk_1', 'msg_1', 'https://example.com/', 'Example', 'obj_link_preview', 'image/png', 10, 2, 1, 0, ?)`,
    ).run(NOW_ISO);

    expect(db.prepare("SELECT object_key, kind, required FROM r2_object_references ORDER BY object_key").all()).toEqual([
      { object_key: "obj_attached", kind: "attachment", required: 1 },
      { object_key: "obj_avatar", kind: "avatar", required: 1 },
      { object_key: "obj_emoji", kind: "custom_emoji", required: 1 },
      { object_key: "obj_link_preview", kind: "link_preview", required: 1 },
      // A pending Attachment whose bytes landed exists, and the grace keeps it after its row goes.
      { object_key: "obj_pending", kind: "attachment", required: 1 },
      { object_key: "obj_pending_avatar", kind: "pending_avatar", required: 0 },
      { object_key: "obj_preview", kind: "attachment_preview", required: 1 },
      // An upload still streaming may have written nothing.
      { object_key: "obj_streaming", kind: "attachment", required: 0 },
    ]);
  });

  it("marks an Attachment required once its bytes are recorded as stored, and never attaches one that is not", () => {
    const db = openStorageWorkspace();
    insertAttachment(db, "att_streaming", "obj_streaming", "pending", { stored: false });
    const required = () => db.prepare("SELECT required FROM r2_object_references").get();
    expect(required()).toEqual({ required: 0 });
    expect(() =>
      db
        .prepare(
          "UPDATE attachments SET status = 'attached', conversation_id = 'cnv_general', message_id = 'msg_1', position = 0, attached_at = ? WHERE id = 'att_streaming'",
        )
        .run(NOW_ISO),
    ).toThrow(/only once its bytes are stored/);
    db.prepare("UPDATE attachments SET stored = 1 WHERE id = 'att_streaming'").run();
    expect(required()).toEqual({ required: 1 });
  });

  it("lists nothing for a Member without an Avatar and drops a key once nothing references it", () => {
    const db = openStorageWorkspace();
    expect(db.prepare("SELECT count(*) AS n FROM r2_object_references").get()).toEqual({ n: 0 });
    insertAttachment(db, "att_live", "obj_attached", "attached");
    db.prepare("DELETE FROM attachments WHERE id = 'att_live'").run();
    expect(db.prepare("SELECT count(*) AS n FROM r2_object_references").get()).toEqual({ n: 0 });
  });
});
