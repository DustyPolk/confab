import { appendFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { SearchResponse } from "../../src/shared/api";
import { MIGRATIONS } from "../../src/worker/migrations";
import { addReaction, editMessage, deleteMessage, startApp, type HttpClient, type RunningApp } from "../harness";
import { setupMentionAdmin } from "./mention-fixtures";
import { readRebuildState, seedUnindexedMessages, workspaceSqlitePath } from "./workspace-db";

/**
 * End-to-end Search cost inside workerd, with workerd's own SQLite.
 *
 * Boots the app, completes setup, stops workerd, and seeds the Workspace
 * database file directly: MESSAGES Messages in #general, which the searcher
 * has joined, and MESSAGES more in a private Channel the searcher has not.
 * Restarts workerd on the same data and times Search requests, edits,
 * Tombstones, and a Reaction (a write that skips the index) over HTTP from
 * this process (median, minimum, and maximum of
 * RUNS requests after one warm-up). With schema 18 it then copies the data,
 * rewrites the copy to schema 17, and times a boot through the first request
 * and until Search answers, which waits for Migration 18's index rebuild,
 * against the same on the already migrated data.
 *
 * Opt-in because it seeds a large database:
 *   CONFAB_SEARCH_SCALE=1 CONFAB_SKIP_BUILD=1 npx vitest run test/integration/search-scale.test.ts
 * CONFAB_SEARCH_SCALE_MESSAGES  Messages per Channel (default 100000)
 * CONFAB_SEARCH_SCALE_RUNS      timed requests per measurement (default 7)
 * CONFAB_SEARCH_SCALE_OUT       optional path; one JSON line per measurement is appended
 */

const MESSAGES = Number(process.env.CONFAB_SEARCH_SCALE_MESSAGES ?? 100_000);
const RUNS = Number(process.env.CONFAB_SEARCH_SCALE_RUNS ?? 7);
const OUT = process.env.CONFAB_SEARCH_SCALE_OUT;
const T0 = Date.UTC(2026, 0, 1);
const ENV = {
  SEARCH_RATE_LIMIT_MAX: "100000",
  MESSAGE_EDIT_RATE_LIMIT_MAX: "100000",
  REACTION_TOGGLE_RATE_LIMIT_MAX: "100000",
  TRUST_PROXY_CLIENT_IP: "true",
};
const QUERIES = [
  "status",
  "roadmap quarterly",
  "st",
  '"status update"',
  "zebra",
  "classified",
  "classified briefing",
  "in:#general",
  "from:@scale-admin",
];

function report(record: Record<string, unknown>): void {
  console.log(`[search-scale] ${JSON.stringify(record)}`);
  if (OUT !== undefined) appendFileSync(OUT, `${JSON.stringify(record)}\n`);
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { runs: sorted.length, median: sorted[Math.floor(sorted.length / 2)]!, min: sorted[0]!, max: sorted[sorted.length - 1]! };
}

function messageId(kind: "g" | "h", index: number): string {
  return `msg_${kind}${String(index).padStart(8, "0")}`;
}

/** Seeds both Channels through the index's Message-ID-keyed write shape, which schema 17 and 18 share. */
function seed(file: string, authorId: string): number {
  const db = new DatabaseSync(file);
  try {
    const general = (db.prepare("SELECT conversation_id AS id FROM channels WHERE slug = 'general'").get() as { id: string }).id;
    const at = new Date(T0).toISOString();
    db.exec("BEGIN");
    db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES ('cnv_hidden', 'channel', 0, ?)").run(at);
    db.prepare("INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES ('cnv_hidden', 'hidden', 'private', 0, ?)").run(at);
    const insertMessage = db.prepare(
      `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    );
    const index = db.prepare("INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES (?, ?, ?, '')");
    const base = (db.prepare("SELECT last_sequence AS n FROM conversations WHERE id = ?").get(general) as { n: number }).n;
    for (let i = 1; i <= MESSAGES; i += 1) {
      const createdAt = new Date(T0 + i * 1_000).toISOString();
      const visible = `status update number ${i} about the quarterly roadmap${i % 1000 === 7 ? " zebra" : ""}`;
      insertMessage.run(messageId("g", i), general, authorId, base + i, visible, `cm_g${i}`, createdAt);
      index.run(messageId("g", i), general, visible);
      const hidden = `classified briefing number ${i}`;
      insertMessage.run(messageId("h", i), "cnv_hidden", authorId, i, hidden, `cm_h${i}`, createdAt);
      index.run(messageId("h", i), "cnv_hidden", hidden);
    }
    db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?").run(base + MESSAGES, general);
    db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = 'cnv_hidden'").run(MESSAGES);
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return (db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations").get() as { v: number }).v;
  } finally {
    db.close();
  }
}

/** Rewrites a schema 18 database to the schema 17 index, as a deployment upgrading to this build has it. */
function downgradeToSchema17(file: string): void {
  const migration16 = MIGRATIONS.find((candidate) => candidate.version === 16)!;
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN");
    for (const statement of [
      "DROP TABLE search_index_rebuild",
      "DROP TRIGGER messages_tombstone_unindexed",
      "DROP TABLE search_unindexed_messages",
      "DROP TRIGGER message_search_fts_insert",
      "DROP TRIGGER message_search_fts_delete",
      "DROP VIEW message_search_fts",
      "DROP TABLE message_search_index",
      "DROP TRIGGER messages_search_key_immutable",
      "DROP INDEX messages_search_key_idx",
      "ALTER TABLE messages DROP COLUMN search_key",
      migration16.statements[0]!,
      migration16.statements[1]!,
      "DELETE FROM schema_migrations WHERE version = 18",
    ]) {
      db.exec(statement);
    }
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

async function timeRequests(label: string, request: (run: number) => Promise<void>): Promise<void> {
  await request(-1);
  const samples: number[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const started = performance.now();
    await request(run);
    samples.push(performance.now() - started);
  }
  report({ kind: "workerd", op: label, messagesPerChannel: MESSAGES, ...stats(samples) });
}

async function search(client: HttpClient, q: string, before?: string): Promise<SearchResponse> {
  const params = new URLSearchParams({ q, limit: "50" });
  if (before !== undefined) params.set("before", before);
  const response = await client.get(`/api/search?${params.toString()}`);
  expect(response.status, response.bodyText).toBe(200);
  return response.json<SearchResponse>();
}

/**
 * Boots workerd on `dataDir` and times the first request, then polls Search
 * until it answers instead of reporting that its index is rebuilding.
 */
async function bootAndSearch(dataDir: string, client: HttpClient, port: number) {
  // Startup readiness already reaches the Durable Object, so time from spawn.
  const started = performance.now();
  const app = await startApp({ dataDir, env: ENV, port, startupTimeoutMs: 600_000 });
  try {
    const authed = app.client({ jar: client.jar });
    const response = await authed.get("/api/auth/me");
    const firstRequestMs = performance.now() - started;
    expect(response.status, response.bodyText).toBe(200);
    let rebuildingAnswers = 0;
    for (;;) {
      const searched = await authed.get("/api/search?q=status&limit=50");
      if (searched.status === 200) {
        expect(searched.json<SearchResponse>().results).toHaveLength(50);
        break;
      }
      expect(searched.status, searched.bodyText).toBe(503);
      expect(searched.bodyText).toContain("search_rebuilding");
      rebuildingAnswers += 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { firstRequestMs, searchableMs: performance.now() - started, rebuildingAnswers };
  } finally {
    await app.stop();
  }
}

describe.skipIf(process.env.CONFAB_SEARCH_SCALE !== "1")("Search cost inside workerd", () => {
  it(`times Search, edits, and Tombstones over HTTP with ${MESSAGES} Messages in each of two Channels`, async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-search-scale-"));
    try {
      let app: RunningApp = await startApp({ dataDir, env: ENV });
      const admin = await setupMentionAdmin(app, "Search Scale", "scale-admin");
      await app.stop();

      const file = await workspaceSqlitePath(dataDir);
      const seedStarted = performance.now();
      const schemaVersion = seed(file, admin.user.id);
      report({ kind: "workerd", op: "seed", messagesPerChannel: MESSAGES, schemaVersion, ms: Math.round(performance.now() - seedStarted) });

      const port = app.port;
      app = await startApp({ dataDir, env: ENV, port });
      try {
        const client = app.client({ jar: admin.client.jar });
        for (const q of QUERIES) {
          const zebras = Math.floor((MESSAGES - 7) / 1000) + 1;
          const expected = q.startsWith("classified") ? 0 : q === "zebra" ? Math.min(50, zebras) : 50;
          await timeRequests(`search ${q}`, async () => {
            expect((await search(client, q)).results).toHaveLength(expected);
          });
        }
        const middle = Math.floor(MESSAGES / 2);
        const deepCursor = `${new Date(T0 + middle * 1_000).toISOString()}|${messageId("g", middle)}`;
        await timeRequests("search status (deep cursor)", async () => {
          expect((await search(client, "status", deepCursor)).results).toHaveLength(50);
        });
        await timeRequests("edit", async (run) => {
          await editMessage(client, messageId("g", middle + 10 + run), { body: `edited status ${run}` });
        });
        await timeRequests("delete", async (run) => {
          await deleteMessage(client, messageId("g", middle + 100 + run));
        });
        // A write that never touches the Search index, to separate index work
        // from the cost of any write transaction in workerd.
        await timeRequests("reaction (control)", async (run) => {
          await addReaction(client, messageId("g", middle + 200 + run), "👍");
        });
      } finally {
        await app.stop();
      }

      if (schemaVersion >= 18) {
        const migrated = await mkdtemp(path.join(tmpdir(), "confab-search-scale-v17-"));
        try {
          await cp(dataDir, migrated, { recursive: true });
          const alreadyMigrated = await bootAndSearch(dataDir, admin.client, port);
          downgradeToSchema17(await workspaceSqlitePath(migrated));
          const withRebuild = await bootAndSearch(migrated, admin.client, port);
          report({ kind: "workerd", op: "boot to first request", messagesPerChannel: MESSAGES, alreadyMigrated, migration18: withRebuild });
          const db = new DatabaseSync(await workspaceSqlitePath(migrated), { readOnly: true });
          try {
            expect(db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: 18 });
          } finally {
            db.close();
          }
        } finally {
          await rm(migrated, { recursive: true, force: true });
        }
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 3_600_000);
});

/**
 * The second review's reproduction of a rebuild that could never commit:
 * REBUILD_MESSAGES Messages of REBUILD_LENGTH characters, unindexed, as
 * Migration 18 leaves them. Before each rebuild unit committed on its own,
 * the whole startup batch ran as one commit past workerd's storage timeout,
 * so the object was reset, nothing was kept, and startup retried forever.
 * Checks that startup does not wait for the rebuild, that SIGKILL keeps the
 * committed units, and how long requests wait while the rebuild runs.
 *   CONFAB_SEARCH_SCALE=1 CONFAB_SKIP_BUILD=1 npx vitest run test/integration/search-scale.test.ts -t rebuild
 * CONFAB_SEARCH_REBUILD_MESSAGES  Messages (default 60000)
 * CONFAB_SEARCH_REBUILD_LENGTH    characters per Message (default 10000)
 */
const REBUILD_MESSAGES = Number(process.env.CONFAB_SEARCH_REBUILD_MESSAGES ?? 60_000);
const REBUILD_LENGTH = Number(process.env.CONFAB_SEARCH_REBUILD_LENGTH ?? 10_000);

function longBody(index: number): string {
  let state = index;
  let body = `status ${index} `;
  while (body.length < REBUILD_LENGTH) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    body += `${(state % 50_000).toString(36)} `;
  }
  return body.slice(0, REBUILD_LENGTH);
}

describe.skipIf(process.env.CONFAB_SEARCH_SCALE !== "1")("Search index rebuild of long Messages inside workerd", () => {
  it(`rebuilds ${REBUILD_MESSAGES} Messages of ${REBUILD_LENGTH} characters without blocking startup or requests`, async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-search-rebuild-scale-"));
    try {
      let app: RunningApp = await startApp({ dataDir, env: ENV });
      const admin = await setupMentionAdmin(app, "Rebuild Scale", "rebuild-scale");
      const port = app.port;
      await app.stop();
      const file = await workspaceSqlitePath(dataDir);
      seedUnindexedMessages(file, admin.user.id, REBUILD_MESSAGES, longBody);

      let started = performance.now();
      app = await startApp({ dataDir, env: ENV, port });
      const readyMs = performance.now() - started;
      // Let the rebuild commit a few seconds of units, then kill workerd.
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      const beforeKill = readRebuildState(file);
      app.process.kill("SIGKILL");
      await app.exited;
      const killed = readRebuildState(file);
      report({ kind: "workerd", op: "rebuild SIGKILL", messages: REBUILD_MESSAGES, length: REBUILD_LENGTH, readyMs: Math.round(readyMs), beforeKill, killed });
      expect(killed.rebuilding).toBe(true);
      expect(killed.indexed).toBeGreaterThanOrEqual(beforeKill.indexed);
      expect(killed.indexed).toBeGreaterThan(0);

      started = performance.now();
      app = await startApp({ dataDir, env: ENV, port });
      try {
        const client = app.client({ jar: admin.client.jar });
        const firstRequestMs = performance.now() - started;
        const waits: number[] = [];
        for (let request = 1; ; request += 1) {
          const requestStarted = performance.now();
          expect((await client.get("/api/auth/me")).status).toBe(200);
          waits.push(performance.now() - requestStarted);
          if (request % 10 === 0) {
            const searched = await client.get("/api/search?q=status&limit=50");
            if (searched.status === 200) break;
            expect(searched.status, searched.bodyText).toBe(503);
          }
        }
        const searchableMs = performance.now() - started;
        const requests = stats(waits);
        report({ kind: "workerd", op: "rebuild requests", messages: REBUILD_MESSAGES, length: REBUILD_LENGTH, firstRequestMs: Math.round(firstRequestMs), searchableMs: Math.round(searchableMs), requests });
        expect(readyMs).toBeLessThan(5_000);
        expect(requests.max).toBeLessThan(1_000);
        expect(readRebuildState(file)).toMatchObject({ rebuilding: false, indexed: REBUILD_MESSAGES });
      } finally {
        await app.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 3_600_000);
});
