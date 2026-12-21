import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  listAttachmentCleanupRows,
  removeAttachmentCleanupRows,
} from "../../src/worker/domain/attachments";
import {
  listAvatarCleanupRows,
  removeAvatarCleanupRows,
} from "../../src/worker/domain/avatars";
import {
  CLEANUP_QUEUE_BATCH_LIMIT,
  drainCleanupQueueBatch,
} from "../../src/worker/domain/local-r2";
import { computeNextMaintenanceAlarmAt } from "../../src/worker/do-effects";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";
import {
  deleteQueuedObjectKeys,
  type AttachmentR2Bucket,
} from "../../src/worker/storage/attachments";
import { asFilesBucket } from "./support/files-bucket";

function createCleanupSqlite(): {
  db: DatabaseSync;
  sql: DomainSqlStorage;
  deleteCalls: Array<{ query: string; paramCount: number }>;
} {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const deleteCalls: Array<{ query: string; paramCount: number }> = [];
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      if (/^\s*DELETE\b/i.test(query)) {
        deleteCalls.push({ query, paramCount: bindings.length });
      }
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      const isQuery = /^\s*SELECT\b/i.test(query);
      if (isQuery) {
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
  return { db, sql, deleteCalls };
}

describe("queued local-R2 object deletion", () => {
  it("deletes every queued object key and reports the keys that succeeded", async () => {
    const attempts: string[] = [];
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        attempts.push(key);
      },
    };

    const result = await deleteQueuedObjectKeys(asFilesBucket(bucket), ["obj_a", "avtobj_b"]);

    expect(result).toEqual({ deletedKeys: ["obj_a", "avtobj_b"], failedKeys: [] });
    expect(attempts).toEqual(["obj_a", "avtobj_b"]);
  });

  it("retains a failed key for the next alarm sweep and retries until it succeeds", async () => {
    const queue = ["obj_a", "obj_b", "obj_c"];
    const attempts: string[] = [];
    let failFirstAttemptAtB = true;
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        attempts.push(key);
        if (key === "obj_b" && failFirstAttemptAtB) {
          failFirstAttemptAtB = false;
          throw new Error("simulated R2 delete failure");
        }
      },
    };

    // First sweep: obj_b fails, but the other objects are still deleted and the
    // sweep does not throw, so the DO keeps serving requests and schedules a retry.
    const first = await deleteQueuedObjectKeys(asFilesBucket(bucket), queue);
    expect(first).toEqual({ deletedKeys: ["obj_a", "obj_c"], failedKeys: ["obj_b"] });

    // The caller removes only successfully deleted rows; the failed key stays in
    // the cleanup queue for the next sweep.
    const remainingKeys = queue.filter((key) => first.failedKeys.includes(key));
    expect(remainingKeys).toEqual(["obj_b"]);

    // Next alarm sweep retries only the remaining key and clears the queue row.
    const second = await deleteQueuedObjectKeys(asFilesBucket(bucket), remainingKeys);
    expect(second).toEqual({ deletedKeys: ["obj_b"], failedKeys: [] });
    expect(attempts).toEqual(["obj_a", "obj_b", "obj_c", "obj_b"]);
    expect(remainingKeys.filter((key) => !second.deletedKeys.includes(key))).toEqual([]);
  });

  it("keeps retrying across multiple sweeps when an object remains undeletable", async () => {
    let failuresRemaining = 2;
    const attempts: string[] = [];
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        attempts.push(key);
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw new Error("still unavailable");
        }
      },
    };

    let queue = ["obj_stuck"];
    for (let sweep = 0; sweep < 3; sweep += 1) {
      const result = await deleteQueuedObjectKeys(asFilesBucket(bucket), queue);
      if (sweep < 2) {
        expect(result).toEqual({ deletedKeys: [], failedKeys: ["obj_stuck"] });
        queue = queue.filter((key) => result.failedKeys.includes(key));
      } else {
        expect(result).toEqual({ deletedKeys: ["obj_stuck"], failedKeys: [] });
        queue = queue.filter((key) => !result.deletedKeys.includes(key));
      }
    }
    expect(attempts).toEqual(["obj_stuck", "obj_stuck", "obj_stuck"]);
    expect(queue).toEqual([]);
  });

  it("treats non-Error rejections as failures without aborting the sweep", async () => {
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        if (key === "obj_bad") {
          throw "not an Error";
        }
      },
    };

    const result = await deleteQueuedObjectKeys(asFilesBucket(bucket), ["obj_bad", "obj_good"]);
    expect(result).toEqual({ deletedKeys: ["obj_good"], failedKeys: ["obj_bad"] });
  });

  it("handles an empty queue without touching the object store", async () => {
    let called = false;
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete() {
        called = true;
      },
    };
    expect(await deleteQueuedObjectKeys(asFilesBucket(bucket), [])).toEqual({
      deletedKeys: [],
      failedKeys: [],
    });
    expect(called).toBe(false);
  });
});

describe("bounded batch cleanup-queue SQL draining", () => {
  const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
  // Every row seeded below was queued more than the grace ago.
  const DUE_LONG_AGO = { nowMs: T0 + 24 * 3_600_000, graceSeconds: 6 * 3_600, retryBaseMs: 60_000 };

  it("caps both attachment_cleanup and avatar_cleanup reads at LIMIT 100 oldest-first and deletes via batched IN (...) queries", () => {
    expect(CLEANUP_QUEUE_BATCH_LIMIT).toBe(100);
    const { db, sql, deleteCalls } = createCleanupSqlite();

    // Seed 125 Attachment cleanup rows and 125 Avatar cleanup rows in reverse
    // chronological order so ORDER BY queued_at ASC, object_key ASC is proven.
    for (let index = 124; index >= 0; index -= 1) {
      const padded = String(index).padStart(3, "0");
      const queuedAt = new Date(T0 + index * 1_000).toISOString();
      db.prepare(
        `INSERT INTO attachment_cleanup (object_key, attachment_id, reason, queued_at)
         VALUES (?, ?, 'expired', ?)`,
      ).run(`obj_${padded}`, `att_${padded}`, queuedAt);
      db.prepare(
        `INSERT INTO avatar_cleanup (object_key, avatar_id, reason, queued_at)
         VALUES (?, ?, 'replaced', ?)`,
      ).run(`avtobj_${padded}`, `avt_${padded}`, queuedAt);
    }

    // Attachment cleanup: first sweep reads strictly 100 oldest rows.
    const firstAttBatch = listAttachmentCleanupRows(sql);
    expect(firstAttBatch).toHaveLength(100);
    expect(firstAttBatch[0]?.object_key).toBe("obj_000");
    expect(firstAttBatch[99]?.object_key).toBe("obj_099");

    deleteCalls.length = 0;
    removeAttachmentCleanupRows(
      sql,
      firstAttBatch.map((row) => row.object_key),
    );
    // 100 keys deleted in 2 batched IN (...) statements of 50 params each, never 100 single-row deletes.
    expect(deleteCalls).toHaveLength(2);
    expect(deleteCalls.map((call) => call.paramCount)).toEqual([50, 50]);
    expect(deleteCalls.every((call) => /\bIN\s*\(/i.test(call.query))).toBe(true);

    const secondAttBatch = listAttachmentCleanupRows(sql);
    expect(secondAttBatch).toHaveLength(25);
    expect(secondAttBatch[0]?.object_key).toBe("obj_100");
    expect(secondAttBatch[24]?.object_key).toBe("obj_124");
    removeAttachmentCleanupRows(
      sql,
      secondAttBatch.map((row) => row.object_key),
    );
    expect(listAttachmentCleanupRows(sql)).toEqual([]);

    // Avatar cleanup: identical bounded oldest-first + batched IN (...) behavior.
    const firstAvtBatch = listAvatarCleanupRows(sql);
    expect(firstAvtBatch).toHaveLength(100);
    expect(firstAvtBatch[0]?.object_key).toBe("avtobj_000");
    expect(firstAvtBatch[99]?.object_key).toBe("avtobj_099");

    deleteCalls.length = 0;
    removeAvatarCleanupRows(
      sql,
      firstAvtBatch.map((row) => row.object_key),
    );
    expect(deleteCalls).toHaveLength(2);
    expect(deleteCalls.map((call) => call.paramCount)).toEqual([50, 50]);
    expect(deleteCalls.every((call) => /\bIN\s*\(/i.test(call.query))).toBe(true);

    const secondAvtBatch = listAvatarCleanupRows(sql);
    expect(secondAvtBatch).toHaveLength(25);
    expect(secondAvtBatch[0]?.object_key).toBe("avtobj_100");
    expect(secondAvtBatch[24]?.object_key).toBe("avtobj_124");
    removeAvatarCleanupRows(
      sql,
      secondAvtBatch.map((row) => row.object_key),
    );
    expect(listAvatarCleanupRows(sql)).toEqual([]);
  });

  it("reports hitBatchLimit=true whenever a sweep reaches LIMIT 100 so the maintenance alarm stays armed", async () => {
    const { db, sql } = createCleanupSqlite();
    const transactionSync = <T,>(work: (txSql: DomainSqlStorage) => T): T => work(sql);
    const deleted: string[] = [];
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        deleted.push(key);
      },
    };

    // Seed exactly 100 attachment_cleanup rows so deleting them empties the table
    // while still hitting the batch limit.
    for (let index = 0; index < CLEANUP_QUEUE_BATCH_LIMIT; index += 1) {
      const padded = String(index).padStart(3, "0");
      db.prepare(
        `INSERT INTO attachment_cleanup (object_key, attachment_id, reason, queued_at)
         VALUES (?, ?, 'expired', ?)`,
      ).run(`obj_exact_${padded}`, `att_exact_${padded}`, new Date(T0 + index * 1_000).toISOString());
    }

    const first = await drainCleanupQueueBatch({
      table: "attachment_cleanup",
      transactionSync,
      deleteObjectKeys: (keys) => deleteQueuedObjectKeys(asFilesBucket(bucket), keys),
      ...DUE_LONG_AGO,
    });
    expect(first.listedCount).toBe(100);
    expect(first.deletedKeys).toHaveLength(100);
    expect(first.failedKeys).toEqual([]);
    expect(first.hitBatchLimit).toBe(true);
    expect(deleted).toHaveLength(100);

    // Even though the queue is now empty, hitBatchLimit keeps the maintenance alarm armed.
    expect(
      computeNextMaintenanceAlarmAt({
        nowMs: T0,
        sweepSeconds: 60,
        hasCadenceWork: first.hitBatchLimit,
        nextSessionExpiryMs: null,
      }),
    ).toBe(T0 + 60_000);

    // Next sweep sees an empty queue -> hitBatchLimit=false -> alarm can disarm.
    const second = await drainCleanupQueueBatch({
      table: "attachment_cleanup",
      transactionSync,
      deleteObjectKeys: (keys) => deleteQueuedObjectKeys(asFilesBucket(bucket), keys),
      ...DUE_LONG_AGO,
    });
    expect(second).toEqual({
      listedCount: 0,
      deletedKeys: [],
      failedKeys: [],
      rereferencedKeys: [],
      hitBatchLimit: false,
    });
    expect(
      computeNextMaintenanceAlarmAt({
        nowMs: T0 + 60_000,
        sweepSeconds: 60,
        hasCadenceWork: second.hitBatchLimit,
        nextSessionExpiryMs: null,
      }),
    ).toBeNull();
  });
});
