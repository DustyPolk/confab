/**
 * The host's latest backup status: one row, replaced by each post. The record
 * is a BackupStatus the Worker parsed before it got here
 * (src/shared/backup-status.ts).
 */
import type { BackupStatus } from "../../shared/backup-status";
import { parseStatusValue } from "../../shared/backup-status";
import type { BackupReport } from "../../shared/api";
import { isActiveAdmin } from "./auth";
import { backupStatusRateLimitBucket, consumeRateLimit } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

export interface ThrottleBackupStatusInput {
  maxAttempts: number;
  windowSeconds: number;
}

/** Counts one authenticated post. The caller has checked the token: an unauthenticated request never gets here. */
export function throttleBackupStatusPost(sql: DomainSqlStorage, input: ThrottleBackupStatusInput, nowMs: number): boolean {
  return consumeRateLimit(sql, { bucket: backupStatusRateLimitBucket(), ...input }, nowMs).allowed;
}

export function storeBackupStatus(sql: DomainSqlStorage, status: BackupStatus, nowMs: number): void {
  sql.exec(
    `INSERT INTO backup_status (singleton, received_at, record) VALUES (1, ?, ?)
       ON CONFLICT (singleton) DO UPDATE SET received_at = excluded.received_at, record = excluded.record`,
    new Date(nowMs).toISOString(),
    JSON.stringify(status),
  );
}

export type GetBackupReportResult = { status: "ok"; report: BackupReport | null } | { status: "forbidden" };

/**
 * The last posted status, for an active Admin. A record this version cannot
 * read (an older or newer shape) reads as none, until the next post.
 */
export function getBackupReport(sql: DomainSqlStorage, input: { actingUserId: string }): GetBackupReportResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const row = sql.exec<{ received_at: string; record: string }>("SELECT received_at, record FROM backup_status WHERE singleton = 1").toArray()[0];
  const status = row === undefined ? null : parseStatusValue(JSON.parse(row.record));
  return { status: "ok", report: row === undefined || status === null ? null : { receivedAt: row.received_at, status } };
}
