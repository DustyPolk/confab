// Type declarations for scripts/lib/status-post.mjs (the backup status post).
import type { BackupStatus } from "./backup-status.mjs";
import type { ensureResticImage, Logger } from "./restic.mjs";

export const STATUS_POST_SCRIPT: string;
export const STATUS_POST_RUN_TIMEOUT_MS: number;
export const STATUS_POST_LIMIT_MS: number;
export function statusPostRunLimitMs(env: Record<string, string | undefined>): number;
export function statusPostTokenFile(env: Record<string, string | undefined>): string | null;
export function statusPostDockerArgs(options: {
  name: string;
  network: string;
  image: string;
  tokenFile: string;
  user: string;
  script?: string;
}): string[];
export function postBackupStatus(options: {
  env: Record<string, string | undefined>;
  status: BackupStatus;
  /** The destination a restore drill ran for; null or absent for a backup run. */
  drill?: string | null;
  project: () => { rendered: unknown; projectName: string };
  image: string;
  signal: AbortSignal | null;
  logger: Logger;
  spawnProcess?: unknown;
  ensureImage?: typeof ensureResticImage;
  removeContainerNamed?: (name: string) => unknown;
}): Promise<"off" | "posted" | "failed">;
