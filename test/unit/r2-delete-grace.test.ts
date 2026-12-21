import { describe, expect, it } from "vitest";

import { computeNextMaintenanceAlarmAt } from "../../src/worker/do-effects";
import { R2_DELETE_GRACE_SECONDS } from "../../src/worker/config";
import {
  CLEANUP_QUEUE_BATCH_LIMIT,
  CLEANUP_RETRY_MAX_MS,
  cleanupRetryDelayMs,
  drainCleanupQueueBatch,
  nextCleanupDueAtMs,
} from "../../src/worker/domain/local-r2";
import { deleteQueuedObjectKeys } from "../../src/worker/storage/attachments";
import { domainSql } from "./support/migrated-sqlite";
import { insertAttachment, NOW, openStorageWorkspace, queueObject } from "./support/storage-workspace";
import { asFilesBucket } from "./support/files-bucket";

const GRACE_MS = R2_DELETE_GRACE_SECONDS * 1000;
const RETRY_BASE_MS = 60_000;

/** An R2 bucket stand-in that records deletes and fails the keys `failing` names. */
function fakeBucket(failing: ReadonlySet<string> = new Set()) {
  const deleted: string[] = [];
  return {
    deleted,
    bucket: {
      async delete(key: string) {
        if (failing.has(key)) {
          throw new Error("simulated R2 failure");
        }
        deleted.push(key);
      },
    },
  };
}

function setup() {
  const db = openStorageWorkspace();
  const sql = domainSql(db);
  const drain = (
    table: "attachment_cleanup" | "avatar_cleanup",
    nowMs: number,
    failing: ReadonlySet<string> = new Set(),
    limit?: number,
  ) => {
    const fake = fakeBucket(failing);
    return {
      fake,
      result: drainCleanupQueueBatch({
        table,
        transactionSync: (work) => work(sql),
        deleteObjectKeys: (keys) => deleteQueuedObjectKeys(asFilesBucket(fake.bucket), keys),
        nowMs,
        graceSeconds: R2_DELETE_GRACE_SECONDS,
        retryBaseMs: RETRY_BASE_MS,
        ...(limit === undefined ? {} : { limit }),
      }),
    };
  };
  const queued = (table: "attachment_cleanup" | "avatar_cleanup") =>
    db.prepare(`SELECT object_key, failures, retry_at FROM ${table} ORDER BY object_key`).all() as Array<{
      object_key: string;
      failures: number;
      retry_at: string | null;
    }>;
  return { db, sql, drain, queued };
}

describe("the R2 delete grace", () => {
  it.each(["attachment_cleanup", "avatar_cleanup"] as const)(
    "keeps an object in %s until its row is queued the grace ago, and deletes it from then on",
    async (table) => {
      const { db, drain, queued } = setup();
      queueObject(db, table, "obj_a", NOW);

      const inside = drain(table, NOW + GRACE_MS - 1);
      expect(await inside.result).toMatchObject({ listedCount: 0, deletedKeys: [] });
      expect(inside.fake.deleted).toEqual([]);
      expect(queued(table).map((row) => row.object_key)).toEqual(["obj_a"]);

      const past = drain(table, NOW + GRACE_MS);
      expect(await past.result).toMatchObject({ listedCount: 1, deletedKeys: ["obj_a"] });
      expect(past.fake.deleted).toEqual(["obj_a"]);
      expect(queued(table)).toEqual([]);
    },
  );

  it("deletes only the rows past the grace when old and new rows are queued together", async () => {
    const { db, drain, queued } = setup();
    queueObject(db, "attachment_cleanup", "obj_old", NOW);
    queueObject(db, "attachment_cleanup", "obj_new", NOW + 3_600_000);

    const sweep = drain("attachment_cleanup", NOW + GRACE_MS + 60_000);
    await sweep.result;

    expect(sweep.fake.deleted).toEqual(["obj_old"]);
    expect(queued("attachment_cleanup").map((row) => row.object_key)).toEqual(["obj_new"]);
  });

  type Db = ReturnType<typeof setup>["db"];
  it.each<["attachment_cleanup" | "avatar_cleanup", string, (db: Db) => unknown]>([
    ["attachment_cleanup", "an Attachment", (db) => insertAttachment(db, "att_back", "obj_back", "attached")],
    ["attachment_cleanup", "a pending Attachment", (db) => insertAttachment(db, "att_back", "obj_back", "pending")],
    [
      "avatar_cleanup",
      "an Avatar",
      (db) =>
        db
          .prepare(
            `UPDATE users SET avatar_id = 'avt_back', avatar_object_key = 'obj_back', avatar_content_type = 'image/png',
                              avatar_byte_size = 10, avatar_updated_at = ?, updated_at = ? WHERE id = 'usr_bob'`,
          )
          .run(new Date(NOW).toISOString(), new Date(NOW).toISOString()),
    ],
    [
      "avatar_cleanup",
      "a pending Avatar",
      (db) =>
        db
          .prepare(
            `INSERT INTO pending_avatars (avatar_id, user_id, object_key, content_type, byte_size, created_at, expires_at)
             VALUES ('avt_back', 'usr_bob', 'obj_back', 'image/png', 10, ?, ?)`,
          )
          .run(new Date(NOW).toISOString(), new Date(NOW).toISOString()),
    ],
  ])("does not delete an object in %s that %s references again, and drops its row", async (table, _what, reference) => {
    const { db, drain, queued } = setup();
    queueObject(db, table, "obj_back", NOW);
    queueObject(db, table, "obj_gone", NOW);
    reference(db);

    const sweep = drain(table, NOW + GRACE_MS + 1);
    const result = await sweep.result;

    expect(sweep.fake.deleted).toEqual(["obj_gone"]);
    expect(result.rereferencedKeys).toEqual(["obj_back"]);
    expect(queued(table)).toEqual([]);
  });

  it("works off a backlog in bounded batches", async () => {
    const { db, drain, queued } = setup();
    for (let index = 0; index < 250; index += 1) {
      queueObject(db, "attachment_cleanup", `obj_${String(index).padStart(3, "0")}`, NOW);
    }
    const now = NOW + GRACE_MS;

    const sizes: number[] = [];
    for (let sweep = 0; sweep < 3; sweep += 1) {
      const swept = drain("attachment_cleanup", now);
      const result = await swept.result;
      sizes.push(swept.fake.deleted.length);
      expect(result.hitBatchLimit).toBe(sweep < 2);
    }
    expect(sizes).toEqual([CLEANUP_QUEUE_BATCH_LIMIT, CLEANUP_QUEUE_BATCH_LIMIT, 50]);
    expect(queued("attachment_cleanup")).toEqual([]);
  });

  it("retries a failing delete later and keeps it from holding up the rows behind it", async () => {
    const { db, drain, queued } = setup();
    // The 100 oldest rows always fail; 30 newer rows would sit behind them in a plain oldest-first queue.
    const failing = new Set<string>();
    for (let index = 0; index < 100; index += 1) {
      const key = `obj_bad_${String(index).padStart(3, "0")}`;
      failing.add(key);
      queueObject(db, "attachment_cleanup", key, NOW);
    }
    for (let index = 0; index < 30; index += 1) {
      queueObject(db, "attachment_cleanup", `obj_ok_${String(index).padStart(3, "0")}`, NOW + 1_000);
    }
    const now = NOW + GRACE_MS + 1_000;

    const first = drain("attachment_cleanup", now, failing);
    const firstResult = await first.result;
    expect(firstResult.failedKeys).toHaveLength(100);
    expect(firstResult.hitBatchLimit).toBe(true);
    expect(queued("attachment_cleanup").filter((row) => row.failures === 1)).toHaveLength(100);

    // The next sweep, a moment later, skips the failing rows and deletes the 30 behind them.
    const second = drain("attachment_cleanup", now + 1_000, failing);
    const secondResult = await second.result;
    expect(second.fake.deleted).toHaveLength(30);
    expect(secondResult.failedKeys).toEqual([]);

    // Once the delay passes the failing rows are tried again, and give up for longer when they fail again.
    const third = drain("attachment_cleanup", now + RETRY_BASE_MS, failing);
    expect((await third.result).failedKeys).toHaveLength(100);
    expect(queued("attachment_cleanup").every((row) => row.failures === 2)).toBe(true);
    const retryAt = Date.parse(queued("attachment_cleanup")[0]!.retry_at!);
    expect(retryAt).toBe(now + RETRY_BASE_MS + 2 * RETRY_BASE_MS);

    // When R2 recovers they are deleted.
    const fourth = drain("attachment_cleanup", retryAt);
    await fourth.result;
    expect(fourth.fake.deleted).toHaveLength(100);
    expect(queued("attachment_cleanup")).toEqual([]);
  });

  it("doubles the retry delay up to an hour", () => {
    expect([1, 2, 3, 4].map((failures) => cleanupRetryDelayMs(failures, 60_000))).toEqual([60_000, 120_000, 240_000, 480_000]);
    expect(cleanupRetryDelayMs(30, 60_000)).toBe(CLEANUP_RETRY_MAX_MS);
    expect(cleanupRetryDelayMs(5000, 60_000)).toBe(CLEANUP_RETRY_MAX_MS);
  });
});

describe("when the next queued delete is due", () => {
  it("is null with nothing queued, and the oldest row's queue time plus the grace otherwise", () => {
    const { db, sql } = setup();
    expect(nextCleanupDueAtMs(sql, R2_DELETE_GRACE_SECONDS)).toBeNull();
    queueObject(db, "avatar_cleanup", "avt_a", NOW + 10_000);
    queueObject(db, "attachment_cleanup", "obj_a", NOW + 5_000);
    queueObject(db, "attachment_cleanup", "obj_b", NOW + 20_000);
    expect(nextCleanupDueAtMs(sql, R2_DELETE_GRACE_SECONDS)).toBe(NOW + 5_000 + GRACE_MS);
  });

  it("uses a failed row's retry time instead of its queue time", async () => {
    const { db, sql, drain } = setup();
    queueObject(db, "attachment_cleanup", "obj_a", NOW);
    const now = NOW + GRACE_MS;
    await drain("attachment_cleanup", now, new Set(["obj_a"])).result;
    expect(nextCleanupDueAtMs(sql, R2_DELETE_GRACE_SECONDS)).toBe(now + RETRY_BASE_MS);
    queueObject(db, "avatar_cleanup", "avt_b", now + 1_000);
    expect(nextCleanupDueAtMs(sql, R2_DELETE_GRACE_SECONDS)).toBe(now + RETRY_BASE_MS);
  });
});

describe("the maintenance alarm for queued deletes", () => {
  const base = { nowMs: NOW, sweepSeconds: 60, hasCadenceWork: false, nextSessionExpiryMs: null };

  it("waits for the grace instead of waking every sweep while rows wait", () => {
    expect(computeNextMaintenanceAlarmAt({ ...base, cleanupDueAt: NOW + GRACE_MS })).toBe(NOW + GRACE_MS);
  });

  it("never runs sooner than the sweep cadence, so a due backlog is worked off at the cadence", () => {
    expect(computeNextMaintenanceAlarmAt({ ...base, cleanupDueAt: NOW - 1 })).toBe(NOW + 60_000);
    expect(computeNextMaintenanceAlarmAt({ ...base, cleanupDueAt: NOW + 10_000 })).toBe(NOW + 60_000);
  });

  it("is the earliest of the cleanup time and the other work, and null with nothing", () => {
    expect(computeNextMaintenanceAlarmAt({ ...base, hasCadenceWork: true, cleanupDueAt: NOW + GRACE_MS })).toBe(NOW + 60_000);
    expect(computeNextMaintenanceAlarmAt({ ...base, dueWorkAt: NOW + 1, cleanupDueAt: NOW + GRACE_MS })).toBe(NOW + 1);
    expect(computeNextMaintenanceAlarmAt({ ...base, cleanupDueAt: null })).toBeNull();
  });
});
