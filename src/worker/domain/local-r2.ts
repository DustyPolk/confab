/**
 * Shared local-R2 Workspace storage quota accounting and bounded cleanup-queue
 * SQL helpers for Attachments and User Avatars (ADR-0005).
 *
 * Both `attachments` and `avatars` store their bytes in the same local R2
 * volume (`FILES`), so Workspace storage capacity sums live + pending
 * Attachments, active User Avatars, and in-flight pending Avatar reservations
 * together, and both cleanup queues (`attachment_cleanup`, `avatar_cleanup`)
 * drain oldest-first in bounded 100-row batches with batched `IN (...)`
 * deletion so large backlogs never stall the single Workspace Durable Object.
 */
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

/** Maximum queued R2 object keys drained per cleanup queue in one maintenance sweep. */
export const CLEANUP_QUEUE_BATCH_LIMIT = 100;

export type CleanupQueueTable = "attachment_cleanup" | "avatar_cleanup";

export type CleanupQueueRowMap = {
  attachment_cleanup: {
    object_key: string;
    attachment_id: string;
    reason: string;
    queued_at: string;
  };
  avatar_cleanup: {
    object_key: string;
    avatar_id: string;
    reason: string;
    queued_at: string;
  };
};

/**
 * Sums all local-R2 bytes currently accounted for by the Workspace:
 * live + pending Attachments, active User Avatars (`users.avatar_byte_size`),
 * and in-flight `pending_avatars` reservations.
 */
export function measureWorkspaceStorageBytes(sql: DomainSqlStorage): number {
  const row = sql
    .exec<{ total_bytes: number }>(
      `SELECT
         (SELECT COALESCE(SUM(byte_size), 0) FROM attachments)
         + (SELECT COALESCE(SUM(avatar_byte_size), 0) FROM users WHERE avatar_byte_size IS NOT NULL)
         + (SELECT COALESCE(SUM(byte_size), 0) FROM pending_avatars) AS total_bytes`,
    )
    .one();
  return Number(row.total_bytes);
}

/**
 * Whether adding `additionalBytes` stays within the Workspace's unified
 * local-R2 byte quota (`maxWorkspaceBytes`).
 */
export function hasWorkspaceStorageCapacity(
  sql: DomainSqlStorage,
  additionalBytes: number,
  maxWorkspaceBytes: number,
): boolean {
  return measureWorkspaceStorageBytes(sql) + additionalBytes <= maxWorkspaceBytes;
}

/**
 * Lists up to `limit` queued local-R2 cleanup rows oldest-first
 * (`queued_at ASC, object_key ASC`) from either `attachment_cleanup` or
 * `avatar_cleanup`.
 */
export function listCleanupQueueRows<TTable extends CleanupQueueTable>(
  sql: DomainSqlStorage,
  table: TTable,
  limit: number = CLEANUP_QUEUE_BATCH_LIMIT,
): CleanupQueueRowMap[TTable][] {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(`Cleanup queue batch limit must be a positive integer; received ${String(limit)}.`);
  }
  switch (table) {
    case "attachment_cleanup":
      return sql
        .exec<CleanupQueueRowMap[TTable]>(
          `SELECT object_key, attachment_id, reason, queued_at
             FROM attachment_cleanup
            ORDER BY queued_at ASC, object_key ASC
            LIMIT ?`,
          limit,
        )
        .toArray();
    case "avatar_cleanup":
      return sql
        .exec<CleanupQueueRowMap[TTable]>(
          `SELECT object_key, avatar_id, reason, queued_at
             FROM avatar_cleanup
            ORDER BY queued_at ASC, object_key ASC
            LIMIT ?`,
          limit,
        )
        .toArray();
    default: {
      const _exhaustive: never = table;
      return _exhaustive;
    }
  }
}

/**
 * Deletes processed object keys from either `attachment_cleanup` or
 * `avatar_cleanup` in bounded `IN (...)` chunks via `queryInBatches`.
 */
export function removeCleanupQueueRows(
  sql: DomainSqlStorage,
  table: CleanupQueueTable,
  objectKeys: readonly string[],
): void {
  if (objectKeys.length === 0) {
    return;
  }
  switch (table) {
    case "attachment_cleanup":
      queryInBatches<Record<string, never>, string>(sql, objectKeys, (placeholders, batch) => ({
        query: `DELETE FROM attachment_cleanup WHERE object_key IN (${placeholders})`,
        params: batch,
      }));
      return;
    case "avatar_cleanup":
      queryInBatches<Record<string, never>, string>(sql, objectKeys, (placeholders, batch) => ({
        query: `DELETE FROM avatar_cleanup WHERE object_key IN (${placeholders})`,
        params: batch,
      }));
      return;
    default: {
      const _exhaustive: never = table;
      return _exhaustive;
    }
  }
}

export interface DrainCleanupQueueBatchResult {
  readonly listedCount: number;
  readonly deletedKeys: string[];
  readonly failedKeys: string[];
  /** True when the SQL batch hit `limit` so the maintenance alarm must stay armed. */
  readonly hitBatchLimit: boolean;
}

/**
 * Drains up to `limit` (default 100) oldest-first rows from one local-R2
 * cleanup queue: reads keys inside a synchronous SQLite transaction, deletes
 * objects in R2 outside the transaction, removes only succeeded queue rows via
 * batched `IN (...)` queries, and reports whether the batch limit was reached.
 */
export async function drainCleanupQueueBatch(input: {
  readonly table: CleanupQueueTable;
  readonly transactionSync: <T>(work: (sql: DomainSqlStorage) => T) => T;
  readonly deleteObjectKeys: (
    objectKeys: readonly string[],
  ) => Promise<{ deletedKeys: string[]; failedKeys: string[] }>;
  readonly limit?: number;
}): Promise<DrainCleanupQueueBatchResult> {
  const limit = input.limit ?? CLEANUP_QUEUE_BATCH_LIMIT;
  const objectKeys = input.transactionSync((sql) =>
    listCleanupQueueRows(sql, input.table, limit).map((row) => row.object_key),
  );
  if (objectKeys.length === 0) {
    return { listedCount: 0, deletedKeys: [], failedKeys: [], hitBatchLimit: false };
  }
  const hitBatchLimit = objectKeys.length >= limit;
  const outcome = await input.deleteObjectKeys(objectKeys);
  if (outcome.deletedKeys.length > 0) {
    input.transactionSync((sql) =>
      removeCleanupQueueRows(sql, input.table, outcome.deletedKeys),
    );
  }
  return {
    listedCount: objectKeys.length,
    deletedKeys: outcome.deletedKeys,
    failedKeys: outcome.failedKeys,
    hitBatchLimit,
  };
}
