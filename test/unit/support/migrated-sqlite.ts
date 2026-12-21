import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type { DomainSqlStorage, DomainSqlValue } from "../../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../../src/worker/migrations";

/** An in-memory database with the real application migrations up to `version` (default: all) applied. */
export function openMigrated(version: number = MIGRATIONS.length): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    if (migration.version > version) {
      break;
    }
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  return db;
}

/** The Durable Object's `sql.exec` surface over a `node:sqlite` database. */
export function domainSql(db: DatabaseSync): DomainSqlStorage {
  return {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = statement.all(...params) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) {
              throw new Error(`Expected 1 row, got ${rows.length}`);
            }
            return rows[0]!;
          },
        };
      }
      statement.run(...params);
      return {
        toArray: () => [] as T[],
        one: () => {
          throw new Error("No rows returned");
        },
      };
    },
  };
}
