// Minimal type declarations for scripts/lib/ops.mjs helpers tested by unit tests.

export interface OpsTargetConfig {
  repoRoot: string;
  composeFile: string;
  envFile: string;
}

export interface SnapshotConfigEntry {
  name: string;
  scope: string;
  originalPath: string;
}

export function resolveConfigRestoreTarget(
  entry: SnapshotConfigEntry,
  config: OpsTargetConfig,
): string;

export function composeArgs(
  config: Pick<OpsTargetConfig, "composeFile" | "envFile">,
  projectName: string | null | undefined,
  args: string[],
): string[];

export interface BackupDirLogger {
  info(message: string): void;
  warn(message: string): void;
}

export function tightenBackupDirPermissions(backupDir: string, logger: BackupDirLogger): void;
