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
});
