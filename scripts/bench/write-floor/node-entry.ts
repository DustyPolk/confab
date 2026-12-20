/**
 * node:sqlite host for the write-floor benchmark, bundled per checkout and run
 * by `write-floor.mjs` in a fresh process per run. Opens a private copy of the
 * seeded database file, applies the checkout's pending migrations, then times
 * each operation of `workload.ts` (domain transaction plus Realtime Hub
 * publish) in process. Prints one JSON line.
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { MIGRATIONS } from "../../../src/worker/migrations";
import * as hub from "../../../src/worker/realtime/hub";
import { createWorkload, OPERATIONS, type Manifest } from "./workload";

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index]!.replace(/^--/, ""), process.argv[index + 1] ?? "");
}
const warmup = Number(args.get("warmup") ?? 2);
const timed = Number(args.get("timed") ?? 8);

const db = new DatabaseSync(args.get("db")!);
db.exec("PRAGMA foreign_keys = ON");
const manifest = JSON.parse(
  (db.prepare("SELECT value FROM _bench_meta WHERE key = 'manifest'").get() as { value: string }).value,
) as Manifest;
const pending = MIGRATIONS.filter((migration) => migration.version > manifest.schemaVersion);
db.exec("BEGIN");
for (const migration of pending) {
  for (const statement of migration.statements) {
    db.exec(statement);
  }
}
db.exec("COMMIT");

const prepared = new Map<string, StatementSync>();
const workload = createWorkload(
  {
    exec(query, bindings) {
      let statement = prepared.get(query);
      if (statement === undefined) {
        statement = db.prepare(query);
        prepared.set(query, statement);
      }
      return { rows: statement.all(...(bindings as SQLInputValue[])) as Record<string, never>[], rowsRead: null };
    },
  },
  (work) => {
    db.exec("BEGIN");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  manifest,
  hub,
);

const samples: Record<string, Array<{ ms: number; statements: number; frames: number; digest: string }>> = {};
for (let index = 0; index < warmup + timed; index += 1) {
  for (const operation of OPERATIONS) {
    const started = performance.now();
    const result = workload.run(operation, index);
    const ms = performance.now() - started;
    if (index >= warmup) {
      (samples[operation] ??= []).push({ ms, statements: result.statements, frames: result.frames, digest: result.digest });
    }
  }
}
process.stdout.write(`${JSON.stringify({ size: manifest.size, migrationsApplied: pending.map((migration) => migration.version), samples })}\n`);
