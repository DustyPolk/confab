/** What Migration 39 holds for the Message of a Task whichever code writes. */
import type { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import { MIGRATIONS } from "../../src/worker/migrations";
import { openMigrated } from "./support/migrated-sqlite";

const NOW = "2026-12-23T12:00:00.000Z";
let db: DatabaseSync;

function addTask(id: string, messageId?: string): void {
  const link = messageId === undefined ? ["", ""] : [", message_id", `, '${messageId}'`];
  db.exec(`INSERT INTO tasks (id, project_id, title, status, priority, position, created_by,
      created_at, updated_at, version${link[0]})
    VALUES ('${id}', 'prj_1', 'Task', 'todo', 'none', 1, 'usr_ada', '${NOW}', '${NOW}', 1${link[1]})`);
}
const linkOf = (id: string) =>
  db.prepare("SELECT message_id FROM tasks WHERE id = ?").get(id)?.message_id;

/** A database from before, with a Task in `#general` and Messages there and in `#other`. */
beforeEach(() => {
  db = openMigrated(38);
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_test', 'Tasks', '${NOW}', '${NOW}');
    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
    VALUES ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}');
    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
    VALUES ('usr_ada', 'wsp_test', 'admin', 'active', '${NOW}', '${NOW}');
    INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
      ('cnv_general', 'channel', 2, '${NOW}'), ('cnv_other', 'channel', 1, '${NOW}');
    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
      ('cnv_general', 'general', 'public', 1, '${NOW}'), ('cnv_other', 'other', 'public', 0, '${NOW}');
    INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at, deleted_at)
    VALUES ('msg_here', 'cnv_general', 'usr_ada', 1, 'Here', 'c1', '${NOW}', NULL),
      ('msg_gone', 'cnv_general', 'usr_ada', 2, '', 'c2', '${NOW}', '${NOW}'),
      ('msg_other', 'cnv_other', 'usr_ada', 1, 'Other', 'c3', '${NOW}', NULL);
    INSERT INTO projects (id, conversation_id, name, created_by, created_at, version)
    VALUES ('prj_1', 'cnv_general', 'Launch', 'usr_ada', '${NOW}', 1);
  `);
  addTask("tsk_old");
  for (const statement of MIGRATIONS[38]!.statements) {
    db.exec(statement);
  }
});

describe("the Message of a Task", () => {
  it("is missing for Tasks from before", () => {
    expect(linkOf("tsk_old")).toBeNull();
  });

  it("is a live Message in the Project's own Channel", () => {
    addTask("tsk_new", "msg_here");
    expect(linkOf("tsk_new")).toBe("msg_here");
    for (const messageId of ["msg_other", "msg_gone", "msg_missing"]) {
      expect(() => addTask("tsk_bad", messageId)).toThrow("a live Message in its own Channel");
    }
  });

  it("never changes, and outlives the Message", () => {
    addTask("tsk_new", "msg_here");
    for (const value of ["NULL", "'msg_other'"]) {
      expect(() =>
        db.exec(`UPDATE tasks SET message_id = ${value} WHERE id = 'tsk_new'`),
      ).toThrow("the Message of a Task cannot change");
    }
    expect(() =>
      db.exec("UPDATE tasks SET message_id = 'msg_here' WHERE id = 'tsk_old'"),
    ).toThrow("the Message of a Task cannot change");
    db.exec(`UPDATE messages SET deleted_at = '${NOW}', body = '' WHERE id = 'msg_here'`);
    db.exec("UPDATE tasks SET title = 'Still here' WHERE id = 'tsk_new'");
    expect(linkOf("tsk_new")).toBe("msg_here");
    db.exec("DELETE FROM tasks WHERE id = 'tsk_new'");
    expect(db.prepare("SELECT 1 FROM messages WHERE id = 'msg_here'").get()).toBeDefined();
  });
});
