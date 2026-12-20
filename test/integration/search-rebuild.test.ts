import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { SearchResponse } from "../../src/shared/api";
import { startApp, type HttpClient } from "../harness";
import { setupMentionAdmin } from "./mention-fixtures";
import {
  readRebuildState,
  seedUnindexedMessages,
  workspaceSqlitePath,
} from "./workspace-db";

/**
 * Migration 18's search index rebuild inside workerd: it runs after startup,
 * commits each unit on its own, survives SIGKILL, and retries a failed unit
 * with backoff while the Workspace keeps serving.
 */

const MESSAGES = 3_000;
const UNIT_MESSAGES = 10;
const ENV = {
  SEARCH_RATE_LIMIT_MAX: "100000",
  TRUST_PROXY_CLIENT_IP: "true",
  SEARCH_INDEX_REBUILD_UNIT_MESSAGES: String(UNIT_MESSAGES),
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function searchStatus(client: HttpClient, q: string): Promise<number> {
  const response = await client.get(
    `/api/search?${new URLSearchParams({ q, limit: "50" }).toString()}`,
  );
  if (response.status === 503)
    expect(response.bodyText).toContain("search_rebuilding");
  return response.status;
}

async function waitForSearch(client: HttpClient): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if ((await searchStatus(client, "rebuilt")) === 200) return;
    await sleep(50);
  }
  throw new Error("Search never finished rebuilding");
}

/** Every page of a Search, newest first. */
async function searchAll(client: HttpClient, q: string): Promise<string[]> {
  const ids: string[] = [];
  let before: string | null = null;
  for (let page = 0; page < 1_000; page += 1) {
    const params = new URLSearchParams({ q, limit: "50" });
    if (before !== null) params.set("before", before);
    const response = await client.get(`/api/search?${params.toString()}`);
    expect(response.status, response.bodyText).toBe(200);
    const body = response.json<SearchResponse>();
    ids.push(...body.results.map((item) => item.messageId));
    if (body.nextCursor === null) return ids;
    before = body.nextCursor;
  }
  throw new Error("too many pages");
}

/**
 * Polls the rebuild's committed `done` on one read-only connection, without
 * yielding, until it has changed `count` times, and returns each change. A
 * unit takes milliseconds, so the poll sees every commit.
 */
function watchCommittedUnits(file: string, count: number): number[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const read = db.prepare("SELECT done FROM search_index_rebuild");
    const steps: number[] = [];
    let last: number | null = null;
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline) {
      const row = read.get() as { done: number } | undefined;
      if (row === undefined) throw new Error("the rebuild finished while watched");
      if (last !== null && row.done !== last) steps.push(row.done - last);
      last = row.done;
      if (steps.length === count) return steps;
    }
    throw new Error(`the rebuild stalled at ${last}`);
  } finally {
    db.close();
  }
}

async function withDataDir(
  run: (dataDir: string) => Promise<void>,
): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "confab-search-rebuild-"));
  try {
    await run(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe("Search index rebuild in workerd", () => {
  it(
    "serves at once, commits each unit, keeps committed units across SIGKILL, and resumes",
    () =>
      withDataDir(async (dataDir) => {
        let app = await startApp({ dataDir, env: ENV });
        const admin = await setupMentionAdmin(app, "Rebuild", "rebuild-admin");
        const port = app.port;
        await app.stop();
        const file = await workspaceSqlitePath(dataDir);
        const seeded = seedUnindexedMessages(
          file,
          admin.user.id,
          MESSAGES,
          (i) => `rebuilt message ${i}`,
        );

        app = await startApp({ dataDir, env: ENV, port });
        const client = app.client({ jar: admin.client.jar });
        // Startup does not wait for the rebuild: the Workspace answers while
        // Search reports that its index is rebuilding.
        expect((await client.get("/api/auth/me")).status).toBe(200);
        expect(await searchStatus(client, "rebuilt")).toBe(503);

        // Watch the committed progress from a separate connection: each change
        // is exactly one unit, so no two units commit together. Then kill
        // workerd mid-rebuild.
        expect(watchCommittedUnits(file, 20)).toEqual(Array(20).fill(UNIT_MESSAGES));
        const observed = readRebuildState(file);
        app.process.kill("SIGKILL");
        await app.exited;
        const killed = readRebuildState(file);
        // Progress committed before the kill is still there, a whole number of
        // units, and exactly the newest Messages down to the cursor.
        expect(killed.rebuilding).toBe(true);
        expect(killed.indexed).toBeGreaterThanOrEqual(observed.indexed);
        expect(killed.indexed).toBeLessThan(MESSAGES);
        expect(killed.indexed % UNIT_MESSAGES).toBe(0);
        expect(killed.done).toBe(killed.indexed);
        expect(killed.cursor).toBe(seeded.ids[MESSAGES - killed.indexed]);
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          expect(
            db
              .prepare(
                "SELECT count(*) AS n FROM messages WHERE search_key IS NOT NULL AND id < ?",
              )
              .get(killed.cursor),
          ).toEqual({ n: 0 });
        } finally {
          db.close();
        }

        app = await startApp({ dataDir, env: ENV, port });
        try {
          const resumed = app.client({ jar: admin.client.jar });
          await waitForSearch(resumed);
          await app.waitForLog(
            `"msg":"search index rebuild finished","done":${MESSAGES},"total":${MESSAGES}`,
            {
              timeoutMs: 5_000,
            },
          );
          expect(app.logs.stdout.text).toMatch(
            /"msg":"search index rebuild progress","done":\d+,"total":3000/,
          );
          expect(readRebuildState(file)).toMatchObject({
            rebuilding: false,
            indexed: MESSAGES,
          });
          const newestFirst = [...seeded.ids].reverse();
          expect(await searchAll(resumed, "rebuilt")).toEqual(newestFirst);
          expect(await searchAll(resumed, "in:#general")).toEqual(
            expect.arrayContaining(newestFirst),
          );
        } finally {
          await app.stop();
        }
      }),
    120_000,
  );

  it(
    "retries a failed unit with backoff, naming where it stopped, while the Workspace serves",
    () =>
      withDataDir(async (dataDir) => {
        let app = await startApp({ dataDir, env: ENV });
        const admin = await setupMentionAdmin(
          app,
          "Rebuild Failure",
          "rebuild-failure",
        );
        const port = app.port;
        await app.stop();
        const file = await workspaceSqlitePath(dataDir);
        const seeded = seedUnindexedMessages(
          file,
          admin.user.id,
          200,
          (i) => `rebuilt message ${i}`,
        );
        // Indexing the 100th Message fails, so the unit holding it rolls back.
        const poisoned = seeded.ids[99]!;
        const db = new DatabaseSync(file);
        db.exec(`CREATE TRIGGER test_rebuild_poison BEFORE UPDATE OF search_key ON messages
             WHEN NEW.id = '${poisoned}' BEGIN SELECT RAISE(ABORT, 'poisoned'); END`);
        db.close();

        app = await startApp({ dataDir, env: ENV, port });
        try {
          const client = app.client({ jar: admin.client.jar });
          const failure = (attempt: number, retryInMs: number) =>
            `"msg":"search index rebuild failed","errorName":"Error","attempt":${attempt},"retryInMs":${retryInMs},` +
            `"afterMessageId":"${seeded.ids[100]}","nextMessageId":"${poisoned}"`;
          await app.waitForLog(failure(1, 1_000), { timeoutMs: 10_000 });
          expect((await client.get("/api/auth/me")).status).toBe(200);
          expect(await searchStatus(client, "rebuilt")).toBe(503);
          await app.waitForLog(failure(2, 2_000), { timeoutMs: 10_000 });
          expect(app.logs.stdout.text).not.toContain('"attempt":3');
          expect(readRebuildState(file)).toMatchObject({
            rebuilding: true,
            cursor: seeded.ids[100],
            indexed: 100,
          });
        } finally {
          await app.stop();
        }

        const repair = new DatabaseSync(file);
        repair.exec("DROP TRIGGER test_rebuild_poison");
        repair.close();
        app = await startApp({ dataDir, env: ENV, port });
        try {
          await waitForSearch(app.client({ jar: admin.client.jar }));
          expect(readRebuildState(file)).toMatchObject({
            rebuilding: false,
            indexed: 200,
          });
        } finally {
          await app.stop();
        }
      }),
    120_000,
  );

  it(
    "keeps rebuilding at unit cadence while every maintenance sweep fails, and still backs off a failed unit",
    () =>
      withDataDir(async (dataDir) => {
        let app = await startApp({ dataDir, env: ENV });
        const admin = await setupMentionAdmin(app, "Sweep Failure", "sweep-failure");
        const port = app.port;
        await app.stop();
        const file = await workspaceSqlitePath(dataDir);
        const seeded = seedUnindexedMessages(
          file,
          admin.user.id,
          2_000,
          (i) => `rebuilt message ${i}`,
        );
        // Every sweep fails pruning an expired session; indexing the 1,000th
        // Message fails too, after 100 units.
        const poisoned = seeded.ids[999]!;
        const db = new DatabaseSync(file);
        db.exec(`INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at)
             VALUES ('ses_expired', '${admin.user.id}', 'expired-hash', '2000-01-01T00:00:00.000Z',
                     '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z')`);
        db.exec(`CREATE TRIGGER test_sweep_poison BEFORE DELETE ON sessions
             BEGIN SELECT RAISE(ABORT, 'poisoned sweep'); END`);
        db.exec(`CREATE TRIGGER test_rebuild_poison BEFORE UPDATE OF search_key ON messages
             WHEN NEW.id = '${poisoned}' BEGIN SELECT RAISE(ABORT, 'poisoned'); END`);
        db.close();
        const sweepFailures = (text: string) =>
          text.split('"msg":"attachment maintenance failed"').length - 1;
        const failure = (attempt: number) =>
          `"msg":"search index rebuild failed","errorName":"Error","attempt":${attempt}`;

        // No requests from here on: only alarms move the rebuild. A sweep
        // interval is 60 s, so 100 units at one per sweep would take 100 minutes.
        app = await startApp({ dataDir, env: ENV, port });
        try {
          await app.waitForLog(failure(1), { timeoutMs: 20_000 });
          await app.waitForLog(failure(2), { timeoutMs: 10_000 });
          // The failed unit's one-second backoff still spaces the alarms: one
          // failed sweep between the attempts, not one per millisecond.
          const text = app.logs.stdout.text;
          const between = text.slice(text.indexOf(failure(1)), text.indexOf(failure(2)));
          expect(sweepFailures(between)).toBeLessThanOrEqual(2);
          expect(readRebuildState(file)).toMatchObject({ rebuilding: true, indexed: 1_000 });
        } finally {
          await app.stop();
        }

        const repair = new DatabaseSync(file);
        repair.exec("DROP TRIGGER test_rebuild_poison");
        repair.close();
        app = await startApp({ dataDir, env: ENV, port });
        try {
          await app.waitForLog('"msg":"search index rebuild finished","done":2000', {
            timeoutMs: 20_000,
          });
          expect(sweepFailures(app.logs.stdout.text)).toBeGreaterThan(50);
          // The log line is written inside the alarm, before its writes commit,
          // so another process may read the file a moment too early.
          await expect
            .poll(() => readRebuildState(file), { timeout: 10_000 })
            .toMatchObject({ rebuilding: false, indexed: 2_000 });
        } finally {
          await app.stop();
        }
      }),
    120_000,
  );
});
