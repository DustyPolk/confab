// Type declarations for scripts/lib/restic.mjs (the shell around restic).
import type { Destination, FailureCode, ResticResult } from "./destinations.mjs";

export const PROBE_TIMEOUT_MS: number;
export function loadSecrets(
  destination: Destination,
  options?: { uid?: number },
): { credentials: Record<string, string> | null; problems: string[] };
export function ensureCacheDir(backupDir: string, destination: Destination): string;
export function runRestic(options: {
  destination: Destination;
  resticArgs: readonly string[];
  image: string;
  cacheDir: string;
  snapshotDir?: string | null;
  credentials: Record<string, string> | null;
  timeoutMs: number;
}): ResticResult;

export interface DestinationAttempt {
  id: string;
  outcome: "ok" | "failed";
  failureCode: FailureCode | null;
  snapshotId: string;
  bytes: number | null;
  durationMs: number;
  resticSnapshot: string | null;
  verifiedAt: string | null;
}
export function uploadToDestination(options: {
  destination: Destination;
  credentials: Record<string, string> | null;
  image: string;
  backupDir: string;
  snapshotDir: string;
  manifest: {
    id: string;
    schemaVersion: number;
    createdAt: string;
    data: { files: { path: string; size: number }[] };
    config: { files: { storage: string; size: number }[]; renderedCompose: { storage: string; size: number } };
  };
  manifestSize: number;
  projectName: string;
  weekday: number;
  timeoutMs: number;
  probeTimeoutMs?: number;
  logger: { info(message: string): void; warn(message: string): void; error(message: string): void };
}): DestinationAttempt;
