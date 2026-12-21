import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  MAX_WHITEBOARD_ELEMENTS,
  MAX_WHITEBOARD_SIZE,
  supersedes,
  whiteboardElementProblem,
} from "../../src/shared/whiteboards";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import {
  DELETED_ELEMENT_RETENTION_MS,
  createWhiteboard,
  getWhiteboard,
  saveElements,
  type StoredElement,
} from "../../src/worker/domain/whiteboards";
import { MIGRATIONS } from "../../src/worker/migrations";

const LIMIT = { maxAttempts: 1_000, windowSeconds: 60 };
const START = Date.parse("2026-12-21T12:00:00.000Z");
const BOARD = { actingUserId: "usr_ada", whiteboardId: "wbd_1" };

function setup(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const db = new DatabaseSync(":memory:");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const t0 = new Date(START).toISOString();
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_1', 'Whiteboards', '${t0}', '${t0}');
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
  createWhiteboard(sql, { ...BOARD, conversationId: "cnv_general", name: "Plan" }, LIMIT, START);
  return { db, sql };
}

function element(id: string, fields: Partial<StoredElement> = {}): StoredElement {
  return { id, version: 1, versionNonce: 5, isDeleted: false, json: `"${id}"`, ...fields };
}

function totals(db: DatabaseSync) {
  const saved = db.prepare("SELECT element_count, size FROM whiteboards").get();
  const real = db
    .prepare(
      `SELECT COUNT(*) FILTER (WHERE deleted_at IS NULL) AS element_count,
              COALESCE(SUM(size), 0) AS size
         FROM whiteboard_elements`,
    )
    .get();
  expect(saved).toEqual(real);
  return saved;
}

describe("Whiteboard elements", () => {
  it("settles two edits the same way in either order", () => {
    const low = { version: 3, versionNonce: 1 };
    const high = { version: 3, versionNonce: 2 };
    expect([supersedes(low, high), supersedes(high, low), supersedes(low, low)]).toEqual([
      true,
      false,
      false,
    ]);
    expect(supersedes({ version: 4, versionNonce: 9 }, low)).toBe(true);
  });

  it("accepts only links that are safe to open", () => {
    const shape = {
      id: "a", type: "text", x: 0, y: 0, width: 1, height: 1,
      version: 1, versionNonce: 0, isDeleted: false,
    };
    for (const link of [undefined, null, "", "https://example.test/a", "mailto:a@example.test"]) {
      expect(whiteboardElementProblem({ ...shape, link })).toBeNull();
    }
    for (const link of ["javascript:alert(1)", " JavaScript:alert(1)", "data:text/html,x", "/x", 1]) {
      expect(whiteboardElementProblem({ ...shape, link })).not.toBeNull();
    }
  });

  it("keeps its totals right and drops deletion markers after a day", () => {
    const { db, sql } = setup();
    saveElements(sql, { ...BOARD, elements: [element("a"), element("b")] }, LIMIT, START);
    saveElements(
      sql,
      { ...BOARD, elements: [element("a", { version: 2, isDeleted: true, json: '"gone😀"' })] },
      LIMIT,
      START,
    );
    expect(totals(db)).toEqual({ element_count: 1, size: 11 });
    const since = getWhiteboard(sql, { ...BOARD, since: 2 });
    expect(since).toMatchObject({ elements: ['"gone😀"'] });

    const later = START + DELETED_ELEMENT_RETENTION_MS + 1;
    saveElements(sql, { ...BOARD, elements: [element("c")] }, LIMIT, later);
    expect(totals(db)).toEqual({ element_count: 2, size: 6 });
    expect(getWhiteboard(sql, { ...BOARD, since: 0 })).toMatchObject({ elements: ['"b"', '"c"'] });
  });

  it("refuses to grow past its limits, stores nothing then, and still allows erasing", () => {
    const { db, sql } = setup();
    db.exec(`UPDATE whiteboards SET element_count = ${MAX_WHITEBOARD_ELEMENTS - 1}`);
    const save = (elements: StoredElement[]) =>
      saveElements(sql, { ...BOARD, elements }, LIMIT, START).status;
    expect(save([element("a"), element("b")])).toBe("too_many_elements");
    expect(getWhiteboard(sql, { ...BOARD, since: null })).toMatchObject({ elements: [] });
    expect(save([element("a")])).toBe("ok");

    db.exec(`UPDATE whiteboards SET element_count = 1, size = ${MAX_WHITEBOARD_SIZE}`);
    expect(save([element("b")])).toBe("too_large");
    expect(save([element("a", { version: 2, isDeleted: true, json: '"a, erased"' })])).toBe("ok");
  });
});
