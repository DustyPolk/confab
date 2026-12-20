import { rebuildSearchIndexUnit } from "../../src/worker/domain/search-index";
import type { DomainSqlStorage } from "../../src/worker/domain/sql-storage";

/**
 * Runs one search index rebuild unit bounded only by Message count, the way a
 * maintenance alarm runs one bounded by time and bytes as well, and returns
 * whether the rebuild is finished.
 */
export function rebuildMessages(sql: DomainSqlStorage, maxMessages: number): boolean {
  return rebuildSearchIndexUnit(sql, {
    maxMessages,
    maxBytes: Number.POSITIVE_INFINITY,
    maxMs: Number.POSITIVE_INFINITY,
    now: () => 0,
  }).finished;
}
