// Type declarations for scripts/lib/backup-status.mjs (pure status.json logic).

import type { BackupStatus, FailureCode, OnDropped, OnlineFailureCode, RunProblemCode } from "../../src/shared/backup-status.ts";

export * from "../../src/shared/backup-status.ts";

export const STATUS_FILE_NAME: string;
export const FAILURE_HINTS: Readonly<Record<FailureCode, string>>;

export class BackupFailure extends Error {
  constructor(failureCode: FailureCode, message: string, options?: { cause?: unknown });
  readonly failureCode: FailureCode;
  /** The online failure status.json records as local.onlineFallback. */
  onlineFallback: OnlineFailureCode | null;
}

/**
 * This run's local snapshot. A failed attempt carries `committed` when the
 * nightly was committed before a later local step (promotion, pruning)
 * failed; status.json then names it as local.savedSnapshot.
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

export function buildStatus(input: {
  previous: BackupStatus | null;
  now: string;
  local: LocalAttempt;
  attempts: readonly DestinationAttempt[];
  configuredIds: readonly string[];
  problems?: readonly RunProblemCode[];
  onDropped?: OnDropped;
}): BackupStatus;
export function recordDrillRun(input: {
  previous: BackupStatus | null;
  now: string;
  id: string;
  outcome: "ok" | "failed";
  failureCode?: string | null;
  snapshotId?: string | null;
  onDropped?: OnDropped;
}): BackupStatus | null;
export const RUN_PROBLEM_HINTS: Readonly<Record<RunProblemCode, string>>;
export function formatStatus(status: BackupStatus, now: number): string;
export function pingUrlFor(base: string, outcome: "ok" | "failed"): string;

export function localFailureCode(error: unknown, options: { committed: boolean }): FailureCode;
