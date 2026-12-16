import { DurableObject } from "cloudflare:workers";

import type { Env } from "./env";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, planMigrations } from "./migrations";

export interface WorkspaceHealth {
  /** The Workspace DO answered an RPC call. */
  workspace: boolean;
  /** The DO's SQLite store is readable and migrated to this build's schema. */
  storage: boolean;
}

const CREATE_SCHEMA_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;

/**
 * The single Workspace Durable Object: the transaction boundary and single
 * writer for all Workspace state, including SQLite schema migrations.
 */
export class Workspace extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.migrate();
  }

  /**
   * Applies pending application migrations inside one SQLite transaction.
   * Idempotent: already-applied migrations are skipped, so it is safe to call
   * again when a DO instance handles a request.
   */
  private migrate(): void {
    const sql = this.ctx.storage.sql;
    const appliedAt = new Date().toISOString();

    this.ctx.storage.transactionSync(() => {
      sql.exec(CREATE_SCHEMA_MIGRATIONS_TABLE);
      const row = sql
        .exec<{ version: number }>("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
        .one();
      const appliedVersion = Number(row.version);
      for (const migration of planMigrations(appliedVersion, MIGRATIONS)) {
        for (const statement of migration.statements) {
          sql.exec(statement);
        }
        sql.exec(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
          migration.version,
          migration.name,
          appliedAt,
        );
      }
    });
  }

  /** Health RPC used by GET /api/health; never returns sensitive details. */
  async health(): Promise<WorkspaceHealth> {
    this.migrate();
    const sql = this.ctx.storage.sql;
    const probe = sql.exec<{ ok: number }>("SELECT 1 AS ok").one();
    const versionRow = sql
      .exec<{ version: number }>("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
      .one();
    return {
      workspace: true,
      storage: Number(probe.ok) === 1 && Number(versionRow.version) === LATEST_SCHEMA_VERSION,
    };
  }
}
