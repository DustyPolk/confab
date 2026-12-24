/**
 * Shared local-R2 Workspace storage quota accounting and bounded cleanup-queue
 * SQL helpers for Attachments, User Avatars, and Custom emoji (ADR-0005).
 *
 * Both `attachments` and `avatars` store their bytes in the same local R2
 * volume (`FILES`), so Workspace storage capacity sums live + pending
 * Attachments, active User Avatars, and in-flight pending Avatar reservations
 * together, and both cleanup queues (`attachment_cleanup`, `avatar_cleanup`)
 * drain oldest-first in bounded 100-row batches with batched `IN (...)`
 * deletion so large backlogs never stall the single Workspace Durable Object.
 *
 * The cleanup queues are the only way an R2 object is deleted. A queued key is
 * deleted once it has waited the R2 delete grace (`backup_contract`), so a
 * database snapshot never references an object deleted shortly after it.
 * The storage quota counts every byte the Workspace still holds on disk:
 * referenced objects and objects waiting out the grace in a queue.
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

/** The local-R2 bytes a Workspace holds on disk. */
export interface WorkspaceStorage {
  /**
   * Bytes of objects the database references: live and pending Attachments,
   * their previews, active User Avatars (`users.avatar_byte_size`), Custom emoji, pictures of
   * Link previews, and in-flight
   * `pending_avatars` reservations.
   */
  readonly referencedBytes: number;
  /**
   * Bytes of objects waiting out the R2 delete grace in `attachment_cleanup`
   * and `avatar_cleanup`, from the running totals in `r2_queued_bytes`.
   */
  readonly queuedBytes: number;
}

/** Measures the local-R2 bytes the Workspace holds, referenced and queued for deletion. */
export function measureWorkspaceStorage(sql: DomainSqlStorage): WorkspaceStorage {
  const row = sql
    .exec<{ referenced_bytes: number; queued_bytes: number }>(
      `SELECT
         (SELECT COALESCE(SUM(byte_size + COALESCE(preview_byte_size, 0)), 0) FROM attachments)
         + (SELECT COALESCE(SUM(avatar_byte_size), 0) FROM users WHERE avatar_byte_size IS NOT NULL)
         + (SELECT COALESCE(SUM(byte_size), 0) FROM custom_emoji)
         + (SELECT COALESCE(SUM(byte_size), 0) FROM link_previews)
         + (SELECT COALESCE(SUM(byte_size), 0) FROM pending_avatars) AS referenced_bytes,
         (SELECT COALESCE(SUM(bytes), 0) FROM r2_queued_bytes) AS queued_bytes`,
    )
    .one();
  return { referencedBytes: Number(row.referenced_bytes), queuedBytes: Number(row.queued_bytes) };
}

/** Sums every local-R2 byte the Workspace holds on disk, referenced or waiting to be deleted. */
export function measureWorkspaceStorageBytes(sql: DomainSqlStorage): number {
  const storage = measureWorkspaceStorage(sql);
  return storage.referencedBytes + storage.queuedBytes;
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
 * `avatar_cleanup`, whether or not they are due. For inspection; the sweep
 * reads only due rows (`drainCleanupQueueBatch`).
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

/** The longest delay before a failed delete is tried again. */
export const CLEANUP_RETRY_MAX_MS = 60 * 60 * 1000;

/** The delay before the next try of a key that has now failed `failures` times (1 or more): `baseMs`, doubling, up to an hour. */
export function cleanupRetryDelayMs(failures: number, baseMs: number): number {
  return Math.min(baseMs * 2 ** (failures - 1), Math.max(CLEANUP_RETRY_MAX_MS, baseMs));
}

type DueCleanupRow = { object_key: string; failures: number };

/**
 * Lists up to `limit` queue rows whose grace has passed (`queued_at` at or
 * before `cutoffIso`) and whose retry delay, if a delete failed, has passed,
 * oldest first.
 */
function listDueCleanupRows(
  sql: DomainSqlStorage,
  table: CleanupQueueTable,
  due: { readonly cutoffIso: string; readonly nowIso: string },
  limit: number,
): DueCleanupRow[] {
  return sql
    .exec<DueCleanupRow>(
      `SELECT object_key, failures
         FROM ${table}
        WHERE queued_at <= ? AND (retry_at IS NULL OR retry_at <= ?)
        ORDER BY queued_at ASC, object_key ASC
        LIMIT ?`,
      due.cutoffIso,
      due.nowIso,
      limit,
    )
    .toArray();
}

/** Which of `objectKeys` the database still references (the `r2_object_references` view). */
function referencedObjectKeys(sql: DomainSqlStorage, objectKeys: readonly string[]): Set<string> {
  return new Set(
    queryInBatches<{ object_key: string }, string>(sql, objectKeys, (placeholders, batch) => ({
      query: `SELECT object_key FROM r2_object_references WHERE object_key IN (${placeholders})`,
      params: batch,
    })).map((row) => row.object_key),
  );
}

/**
 * When the next queued delete in either queue comes due, as epoch ms, or null
 * with both queues empty. A row that never failed is due `graceSeconds` after
 * it was queued; one that failed is due at its retry time.
 */
export function nextCleanupDueAtMs(sql: DomainSqlStorage, graceSeconds: number): number | null {
  let next: number | null = null;
  for (const table of ["attachment_cleanup", "avatar_cleanup"] as const) {
    const fresh = sql
      .exec<{ at: string | null }>(`SELECT MIN(queued_at) AS at FROM ${table} WHERE retry_at IS NULL`)
      .one().at;
    const retry = sql
      .exec<{ at: string | null }>(`SELECT MIN(retry_at) AS at FROM ${table} WHERE retry_at IS NOT NULL`)
      .one().at;
    for (const candidate of [
      fresh === null ? null : Date.parse(fresh) + graceSeconds * 1000,
      retry === null ? null : Date.parse(retry),
    ]) {
      if (candidate !== null && (next === null || candidate < next)) {
        next = candidate;
      }
    }
  }
  return next;
}

export interface DrainCleanupQueueBatchResult {
  readonly listedCount: number;
  readonly deletedKeys: string[];
  readonly failedKeys: string[];
  /** Keys that were due but are referenced again; their rows were dropped and the objects kept. */
  readonly rereferencedKeys: string[];
  /** True when the SQL batch hit `limit` so the maintenance alarm must stay armed. */
  readonly hitBatchLimit: boolean;
}

/**
 * Drains up to `limit` (default 100) oldest-first due rows from one local-R2
 * cleanup queue. A row is due once it has waited `graceSeconds` and, after a
 * failed delete, its retry delay. Inside a synchronous SQLite transaction it
 * reads the due keys and drops the rows of keys the database references again
 * (their objects stay). It deletes the rest in R2 outside the transaction,
 * removes only succeeded rows via batched `IN (...)` queries, and gives each
 * failed row a growing delay so it cannot hold up the rows behind it. Reports
 * whether the batch limit was reached.
 */
export async function drainCleanupQueueBatch(input: {
  readonly table: CleanupQueueTable;
  readonly transactionSync: <T>(work: (sql: DomainSqlStorage) => T) => T;
  readonly deleteObjectKeys: (
    objectKeys: readonly string[],
  ) => Promise<{ deletedKeys: string[]; failedKeys: string[] }>;
  readonly nowMs: number;
  readonly graceSeconds: number;
  /** The delay before a key that failed once is tried again; it doubles with each failure. */
  readonly retryBaseMs: number;
  readonly limit?: number;
}): Promise<DrainCleanupQueueBatchResult> {
  const limit = input.limit ?? CLEANUP_QUEUE_BATCH_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(`Cleanup queue batch limit must be a positive integer; received ${String(limit)}.`);
  }
  const due = {
    cutoffIso: new Date(input.nowMs - input.graceSeconds * 1000).toISOString(),
    nowIso: new Date(input.nowMs).toISOString(),
  };
  const listed = input.transactionSync((sql) => {
    const rows = listDueCleanupRows(sql, input.table, due, limit);
    const referenced = referencedObjectKeys(sql, rows.map((row) => row.object_key));
    removeCleanupQueueRows(sql, input.table, [...referenced]);
    return {
      rows: rows.filter((row) => !referenced.has(row.object_key)),
      rereferencedKeys: [...referenced],
      count: rows.length,
    };
  });
  if (listed.count === 0) {
    return { listedCount: 0, deletedKeys: [], failedKeys: [], rereferencedKeys: [], hitBatchLimit: false };
  }
  const hitBatchLimit = listed.count >= limit;
  const objectKeys = listed.rows.map((row) => row.object_key);
  const outcome =
    objectKeys.length === 0 ? { deletedKeys: [], failedKeys: [] } : await input.deleteObjectKeys(objectKeys);
  if (outcome.deletedKeys.length > 0 || outcome.failedKeys.length > 0) {
    const failures = new Map(listed.rows.map((row) => [row.object_key, row.failures]));
    input.transactionSync((sql) => {
      removeCleanupQueueRows(sql, input.table, outcome.deletedKeys);
      for (const objectKey of outcome.failedKeys) {
        const failed = (failures.get(objectKey) ?? 0) + 1;
        sql.exec(
          `UPDATE ${input.table} SET failures = ?, retry_at = ? WHERE object_key = ?`,
          failed,
          new Date(input.nowMs + cleanupRetryDelayMs(failed, input.retryBaseMs)).toISOString(),
          objectKey,
        );
      }
    });
  }
  return {
    listedCount: listed.count,
    deletedKeys: outcome.deletedKeys,
    failedKeys: outcome.failedKeys,
    rereferencedKeys: listed.rereferencedKeys,
    hitBatchLimit,
  };
}
