// Type declarations for scripts/lib/backup-status.mjs (pure status.json logic).

export type FailureCode =
  | "config_invalid" | "stop_failed" | "copy_failed" | "commit_failed" | "safety_copy_pending" | "repository_unreachable"
  | "auth_failed" | "wrong_password" | "repository_locked" | "upload_failed" | "verify_failed"
  | "retention_failed" | "download_failed" | "budget_exceeded" | "image_unavailable" | "interrupted"
  | "snapshot_not_found" | "manifest_invalid" | "not_enough_space" | "listing_mismatch" | "staging_invalid" | "snapshot_invalid"
  | "online_impossible" | "online_budget_exceeded" | "reference_missing" | "online_check_failed"
  | "unknown";
export type OnlineFailureCode = "online_impossible" | "online_budget_exceeded" | "reference_missing" | "online_check_failed";
export const ONLINE_FAILURE_CODES: readonly OnlineFailureCode[];

export const STATUS_FILE_NAME: string;
export const FAILURE_HINTS: Readonly<Record<FailureCode, string>>;

export class BackupFailure extends Error {
  constructor(failureCode: FailureCode, message: string, options?: { cause?: unknown });
  readonly failureCode: FailureCode;
  /** The online failure status.json records as local.onlineFallback. */
  onlineFallback: OnlineFailureCode | null;
}

interface TargetStatusBase {
  lastAttemptAt: string;
  lastSuccessAt: string | null;
  snapshotId: string | null;
  bytes: number | null;
  durationMs: number | null;
}
export type TargetStatus = TargetStatusBase &
  ({ lastOutcome: "ok"; failureCode: null } | { lastOutcome: "failed"; failureCode: FailureCode });

export interface BackupStatus {
  schemaVersion: 1;
  updatedAt: string;
  local: TargetStatus & {
    mode: "online" | "quiesced" | null;
    outageMs: number | null;
    /** Why this run did not capture online, or null. Absent in a file an older version wrote. */
    onlineFallback?: OnlineFailureCode | null;
  };
  destinations: Record<string, TargetStatus & { resticSnapshot: string | null; lastVerifiedAt: string | null }>;
  /** The last restore drill per destination; absent until a drill has run. */
  drills?: Record<string, DrillStatus>;
}

export type DrillStatus = {
  lastRunAt: string;
  lastPassedAt: string | null;
  lastPassedSnapshotId: string | null;
} & ({ lastOutcome: "ok"; failureCode: null } | { lastOutcome: "failed"; failureCode: FailureCode });

/**
 * This run's local snapshot. A failed attempt carries `committed` when the
 * nightly was committed before a later local step (promotion, pruning)
 * failed; status.json then names that snapshot.
 */
export type LocalAttempt =
  | { outcome: "ok"; snapshotId: string; bytes: number; durationMs: number; mode: "online" | "quiesced"; outageMs: number; onlineFallback?: OnlineFailureCode | null }
  | { outcome: "failed"; failureCode: FailureCode; durationMs: number | null; committed?: { snapshotId: string; bytes: number }; onlineFallback?: OnlineFailureCode | null };

/**
 * One destination's attempt this run. `verifiedAt` is when the data
 * read-back (restic check) passed: null when it did not run (VERIFY_PERCENT
 * 0) or did not pass; a later retention failure keeps it.
 */
export type DestinationAttempt =
  | {
      id: string;
      outcome: "ok";
      snapshotId: string;
      bytes: number | null;
      durationMs: number;
      resticSnapshot: string;
      verifiedAt: string | null;
    }
  | { id: string; outcome: "failed"; failureCode: FailureCode; snapshotId: string; durationMs: number; verifiedAt: string | null };

export function parseStatus(text: string): BackupStatus | null;
export function buildStatus(input: {
  previous: BackupStatus | null;
  now: string;
  local: LocalAttempt;
  attempts: readonly DestinationAttempt[];
  configuredIds: readonly string[];
}): BackupStatus;
export function recordDrillRun(input: {
  previous: BackupStatus | null;
  now: string;
  id: string;
  outcome: "ok" | "failed";
  failureCode?: string | null;
  snapshotId?: string | null;
}): BackupStatus | null;
export function pingUrlFor(base: string, outcome: "ok" | "failed"): string;

export function localFailureCode(error: unknown, options: { committed: boolean }): FailureCode;
