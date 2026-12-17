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
  config: Pick<OpsTargetConfig, "composeFile">,
  projectName: string | null | undefined,
  args: string[],
): string[];
