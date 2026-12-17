/**
 * Shared SQLite `IN (...)` batching helper for the Workspace Durable Object.
 *
 * The Durable Object SQLite binding caps bound parameters per statement at 100.
 * Chunking `IN (...)` lists into 50-item batches leaves generous headroom for
 * fixed parameters before or after the list while keeping page hydration to a
 * small constant number of queries.
 */
import type { DomainSqlStorage, DomainSqlValue } from "./sql-storage";

export const SQL_IN_BATCH_SIZE = 50;

/**
 * Executes a SQLite query across deduplicated chunks of `values`, passing the
 * generated `?, ?, ...` placeholder string and current chunk to `buildQuery`,
 * and returns all matched rows concatenated in batch order.
 */
export function queryInBatches<TRow extends Record<string, DomainSqlValue>, TValue>(
  sql: DomainSqlStorage,
  values: readonly TValue[],
  buildQuery: (
    placeholders: string,
    batch: readonly TValue[],
  ) => { query: string; params: readonly unknown[] },
  batchSize: number = SQL_IN_BATCH_SIZE,
): TRow[] {
  const uniqueValues = [...new Set(values)];
  if (uniqueValues.length === 0) {
    return [];
  }
  const results: TRow[] = [];
  for (let start = 0; start < uniqueValues.length; start += batchSize) {
    const batch = uniqueValues.slice(start, start + batchSize);
    const placeholders = batch.map(() => "?").join(", ");
    const { query, params } = buildQuery(placeholders, batch);
    results.push(...sql.exec<TRow>(query, ...params).toArray());
  }
  return results;
}
