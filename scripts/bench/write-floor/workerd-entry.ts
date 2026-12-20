/**
 * workerd host for the write-floor benchmark. A bench-only Durable Object runs
 * each operation of `workload.ts` against real `ctx.storage.sql` (workerd's
 * SQLite, the production engine), one operation per request, and reports the
 * statement count and the rows read workerd's cursors count. workerd freezes
 * clocks during synchronous execution, so the runner times each request from
 * outside; `/noop` measures the request floor.
 */
import { DurableObject } from "cloudflare:workers";

import { MIGRATIONS } from "../../../src/worker/migrations";
import * as hub from "../../../src/worker/realtime/hub";
import { createWorkload, OPERATIONS, type Manifest, type OperationName } from "./workload";

type Workload = ReturnType<typeof createWorkload>;

export class WriteFloorBench extends DurableObject {
  private workload: Workload | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    switch (url.pathname) {
      case "/touch":
        sql.exec("CREATE TABLE IF NOT EXISTS _bench_touch (x INTEGER)");
        return Response.json({ ok: true });
      case "/setup": {
        const manifest = JSON.parse(
          String(sql.exec<{ value: string }>("SELECT value FROM _bench_meta WHERE key = 'manifest'").one().value),
        ) as Manifest;
        const pending = MIGRATIONS.filter((migration) => migration.version > manifest.schemaVersion);
        this.ctx.storage.transactionSync(() => {
          for (const migration of pending) {
            for (const statement of migration.statements) {
              sql.exec(statement);
            }
          }
        });
        this.workload = createWorkload(
          {
            exec(query, bindings) {
              const cursor = sql.exec(query, ...bindings);
              const rows = cursor.toArray() as Record<string, ArrayBuffer | string | number | null>[];
              return { rows, rowsRead: cursor.rowsRead };
            },
          },
          (work) => this.ctx.storage.transactionSync(work),
          manifest,
          hub,
        );
        return Response.json({ size: manifest.size, migrationsApplied: pending.map((migration) => migration.version) });
      }
      case "/op": {
        const name = url.searchParams.get("name") as OperationName;
        if (this.workload === null || !OPERATIONS.includes(name)) {
          return new Response("not set up or unknown operation", { status: 400 });
        }
        try {
          return Response.json(this.workload.run(name, Number(url.searchParams.get("i"))));
        } catch (error) {
          return new Response(String((error as Error).stack ?? error), { status: 500 });
        }
      }
      case "/noop":
        return Response.json({});
      case "/profile":
        return Response.json(this.workload?.profile() ?? []);
      case "/plan": {
        const { query, bindings } = (await request.json()) as { query: string; bindings: unknown[] };
        try {
          return Response.json(sql.exec(`EXPLAIN QUERY PLAN ${query}`, ...bindings).toArray().map((row) => row.detail));
        } catch (error) {
          return Response.json([`EXPLAIN unavailable: ${String(error)}`]);
        }
      }
      default:
        return new Response("not found", { status: 404 });
    }
  }
}

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    const exports = (ctx as unknown as { exports: { WriteFloorBench: DurableObjectNamespace } }).exports;
    return exports.WriteFloorBench.getByName("bench").fetch(request);
  },
};
