import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import { MAX_NOTE_SIZE } from "../../src/shared/notes";
import { channelNotesPath, parseAppRoute } from "../../src/shared/routes";
import {
  MAX_STORED_UPDATES,
  createNote,
  deleteNote,
  getNote,
  isYjsUpdate,
  saveNote,
} from "../../src/worker/domain/notes";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { planMigrations } from "../../src/worker/migrations";
import { openMigrated } from "./support/migrated-sqlite";

const LIMIT = { maxAttempts: 10_000, windowSeconds: 60 };
const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const NOTE = { actingUserId: "usr_ada", noteId: "not_1" };

function setup(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const db = openMigrated();
  const t0 = new Date(NOW).toISOString();
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_1', 'Notes', '${t0}', '${t0}');
    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
    VALUES ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${t0}', '${t0}');
    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
    VALUES ('usr_ada', 'wsp_1', 'member', 'active', '${t0}', '${t0}');
    INSERT INTO conversations (id, kind, last_sequence, created_at)
    VALUES ('cnv_general', 'channel', 0, '${t0}');
    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
    VALUES ('cnv_general', 'general', 'public', 1, '${t0}');
    INSERT INTO channel_members (conversation_id, user_id, joined_at)
    VALUES ('cnv_general', 'usr_ada', '${t0}');
  `);
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      const rows = /^\s*(SELECT|WITH)\b|RETURNING/i.test(query)
        ? (statement.all(...params) as T[])
        : (statement.run(...params), []);
      return { toArray: () => rows, one: () => rows[0]!, rowsWritten: 0 };
    },
  };
  createNote(sql, { ...NOTE, conversationId: "cnv_general", name: "Plan" }, LIMIT, NOW);
  return { db, sql };
}

/** A document whose every change is saved. */
function writer(sql: DomainSqlStorage) {
  const doc = new Y.Doc();
  let last = "ok";
  doc.on("update", (update: Uint8Array) => {
    last = saveNote(sql, { ...NOTE, update }, LIMIT, NOW).status;
  });
  return { text: doc.getText("text"), last: () => last };
}

function stored(db: DatabaseSync) {
  return db
    .prepare("SELECT COUNT(*) AS count, SUM(length(data)) AS size FROM note_updates")
    .get() as { count: number; size: number };
}

function readText(sql: DomainSqlStorage, since = 0): string {
  const result = getNote(sql, { ...NOTE, since });
  const doc = new Y.Doc();
  if (result.status === "ok") {
    result.updates.forEach((update) => Y.applyUpdate(doc, update));
  }
  return doc.getText("text").toString();
}

describe("Note storage", () => {
  it("merges many saves into one, without losing any", () => {
    const { db, sql } = setup();
    const { text } = writer(sql);
    let expected = "";
    for (let index = 0; index < MAX_STORED_UPDATES + 5; index += 1) {
      const word = `${index} `;
      text.insert(text.length, word);
      expected += word;
    }
    expect(stored(db).count).toBe(5);
    expect(readText(sql)).toBe(expected);

    // Whoever has read up to here gets the merged row and all that follows.
    const seen = MAX_STORED_UPDATES - 10;
    const result = getNote(sql, { ...NOTE, since: seen });
    expect(result.status === "ok" && result.updates).toHaveLength(5);
    expect(readText(sql, seen)).toBe(expected);
  });

  it("refuses text beyond the limit, and still takes deletions, which make room", () => {
    const { db, sql } = setup();
    const { text, last } = writer(sql);
    text.insert(0, "x".repeat(MAX_NOTE_SIZE - 1_000));
    expect(last()).toBe("ok");
    text.insert(0, "y".repeat(2_000));
    expect(last()).toBe("too_large");
    expect(readText(sql)).toHaveLength(MAX_NOTE_SIZE - 1_000);
    text.delete(0, text.length);
    // The refused text is unknown to the server, so this alone leaves a gap there.
    expect(last()).toBe("ok");

    const fresh = setup();
    const other = writer(fresh.sql);
    other.text.insert(0, "x".repeat(MAX_NOTE_SIZE - 100));
    for (let index = 0; index < 10; index += 1) {
      other.text.delete(0, 10_000);
      expect(other.last()).toBe("ok");
    }
    expect(stored(fresh.db).size).toBeLessThan(MAX_NOTE_SIZE - 50_000);
    expect(readText(fresh.sql)).toHaveLength(MAX_NOTE_SIZE - 100 - 100_000);
    expect(stored(db).size).toBeLessThanOrEqual(MAX_NOTE_SIZE);
  });

  it("limits how often a Note is merged, and still takes the changes later", () => {
    const { sql } = setup();
    const { text } = writer(sql);
    text.insert(0, "x".repeat(MAX_NOTE_SIZE - 100));
    const doc = new Y.Doc();
    doc.getText("text").insert(0, "y".repeat(200));
    const update = Y.encodeStateAsUpdate(doc);
    const limit = { maxAttempts: 30, windowSeconds: 60 };
    const save = (at: number) => saveNote(sql, { ...NOTE, noteId: "not_1", update }, limit, at).status;
    const later = NOW + 61_000;
    expect([1, 2, 3].map(() => save(later))).toEqual(Array(3).fill("too_large"));
    expect(save(later)).toBe("rate_limited");
    expect(save(later + 61_000)).toBe("too_large");
  });

  it("takes only updates that say something", () => {
    const doc = new Y.Doc();
    expect(isYjsUpdate(Y.encodeStateAsUpdate(doc))).toBe(false);
    doc.getText("text").insert(0, "a");
    expect(isYjsUpdate(Y.encodeStateAsUpdate(doc))).toBe(true);
    const before = Y.encodeStateVector(doc);
    doc.getText("text").delete(0, 1);
    expect(isYjsUpdate(Y.encodeStateAsUpdate(doc, before))).toBe(true);
    expect(isYjsUpdate(Y.encodeStateAsUpdate(doc).slice(0, 5))).toBe(false);
    expect(isYjsUpdate(new Uint8Array([200, 1, 2]))).toBe(false);
  });

  it("deletes the text with the Note", () => {
    const { db, sql } = setup();
    writer(sql).text.insert(0, "a");
    expect(deleteNote(sql, NOTE, LIMIT, NOW).status).toBe("ok");
    expect(stored(db).count).toBe(0);
  });
});

describe("Migration 29: notes", () => {
  it("adds two empty tables to a schema 28 database and changes nothing else", () => {
    const db = openMigrated(28);
    const schema = () =>
      db
        .prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name NOT LIKE 'note%' ORDER BY name")
        .all();
    const before = schema();
    const migration = planMigrations(28)[0]!;
    expect(migration).toMatchObject({ version: 29, name: "notes" });
    migration.statements.forEach((statement) => db.exec(statement));
    expect(schema()).toEqual(before);
    for (const table of ["notes", "note_updates"]) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
    }
  });
});

describe("Note paths", () => {
  it("round-trips the list and one Note", () => {
    expect(parseAppRoute(channelNotesPath("general"))).toEqual({
      kind: "channel_notes",
      slug: "general",
      noteId: null,
    });
    expect(parseAppRoute(channelNotesPath("ops", "not_1"))).toMatchObject({
      kind: "channel_notes",
      noteId: "not_1",
    });
  });
});
