/**
 * The host's latest backup status: one row, replaced by each backup run's post
 * and added to by a drill's. A post is parsed before it gets here
 * (src/shared/backup-status.ts).
 */
import { newestEntries, parseStatusValue, type BackupStatus, type BackupStatusPost } from "../../shared/backup-status";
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

function storedReport(sql: DomainSqlStorage): BackupReport | null {
  const row = sql.exec<{ received_at: string; record: string }>("SELECT received_at, record FROM backup_status WHERE singleton = 1").toArray()[0];
  const status = row === undefined ? null : parseStatusValue(JSON.parse(row.record));
  return row === undefined || status === null ? null : { receivedAt: row.received_at, status };
}

/**
 * The record after a post. A backup run's replaces it, whatever its times say:
 * the host's clock may have been set back. A drill speaks for a run only when
 * that run is later than the stored one, whose own post was then lost, and not
 * later than now, which only a clock since set back explains. Otherwise the
 * stored run stays and the post adds its own drill.
 */
function nextStatus(stored: BackupStatus | null, { drill, status }: BackupStatusPost, nowMs: number): BackupStatus {
  if (drill === null || stored === null) {
    return status;
  }
  const runAt = Date.parse(status.updatedAt);
  if (runAt > Date.parse(stored.updatedAt) && runAt <= nowMs) {
    return status;
  }
  return { ...stored, drills: newestEntries("drills", { ...stored.drills, [drill]: status.drills![drill]! }, "lastRunAt") };
}

export function storeBackupStatus(sql: DomainSqlStorage, post: BackupStatusPost, nowMs: number): void {
  sql.exec(
    `INSERT INTO backup_status (singleton, received_at, record) VALUES (1, ?, ?)
       ON CONFLICT (singleton) DO UPDATE SET received_at = excluded.received_at, record = excluded.record`,
    new Date(nowMs).toISOString(),
    JSON.stringify(nextStatus(storedReport(sql)?.status ?? null, post, nowMs)),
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
  return { status: "ok", report: storedReport(sql) };
}
