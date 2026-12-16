/**
 * Application-owned SQLite schema migrations for the Workspace Durable Object.
 *
 * workerd never migrates stored Durable Object state, so the application owns
 * every schema change. Migrations are an ordered, contiguous list starting at
 * version 1; the runner in `workspace.ts` applies the pending ones inside a
 * synchronous SQLite transaction and records them in `schema_migrations`.
 */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export class MigrationPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationPlanError";
  }
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "baseline",
    statements: [
      `CREATE TABLE app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    ],
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

function validateMigrations(migrations: readonly Migration[]): void {
  for (let index = 0; index < migrations.length; index += 1) {
    const migration = migrations[index];
    if (migration === undefined) {
      continue;
    }
    const expectedVersion = index + 1;
    if (migration.version !== expectedVersion) {
      throw new MigrationPlanError(
        `Migration at index ${index} has version ${migration.version}; expected ${expectedVersion} (versions must be contiguous from 1).`,
      );
    }
    if (migration.name.trim().length === 0) {
      throw new MigrationPlanError(`Migration version ${migration.version} must have a name.`);
    }
    if (
      migration.statements.length === 0 ||
      migration.statements.some((statement) => statement.trim().length === 0)
    ) {
      throw new MigrationPlanError(
        `Migration version ${migration.version} (${migration.name}) must contain at least one non-empty SQL statement.`,
      );
    }
  }
}

/**
 * Returns the migrations that still need to run for a database whose highest
 * applied migration is `appliedVersion`.
 *
 * Refuses to run if the stored schema is newer than this build knows about:
 * downgrading an application against newer data is not safe.
 */
export function planMigrations(
  appliedVersion: number,
  migrations: readonly Migration[] = MIGRATIONS,
): Migration[] {
  validateMigrations(migrations);

  if (!Number.isInteger(appliedVersion) || appliedVersion < 0) {
    throw new MigrationPlanError(
      `Applied schema version must be a non-negative integer; received ${String(appliedVersion)}.`,
    );
  }

  const latestVersion = migrations.length;
  if (appliedVersion > latestVersion) {
    throw new MigrationPlanError(
      `Database schema version ${appliedVersion} is newer than the newest migration ${latestVersion} in this build; refusing to run an older application against newer data.`,
    );
  }

  return migrations.filter((migration) => migration.version > appliedVersion);
}
