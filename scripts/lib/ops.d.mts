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

export const EMAIL_OVERRIDE_FILE_NAME: "compose.email.yaml";

type ComposeTarget = Pick<OpsTargetConfig, "composeFile" | "envFile">;

export function composeProjectDir(config: ComposeTarget): string;

export function assertComposeProjectLayout(config: ComposeTarget): void;

export function dotEnvMissing(config: ComposeTarget): boolean;

export function renderedHasEmailRoute(rendered: unknown): boolean;

export function emailRouteWarning(config: ComposeTarget, rendered: unknown): string | null;

export function composeCommandLine(
  config: ComposeTarget,
  projectName: string | null | undefined,
  args: string[],
  extraEnv?: Record<string, string>,
): string;

export interface ComposeRunOptions {
  allowFailure?: boolean;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
}

export interface ComposeRunResult {
  status: number;
  /** Empty when the command failed. */
  stdout: string;
  /** Never Compose's own stderr: a notice that names the command to run by hand, or "". */
  stderr: string;
}

export function runCompose(
  config: ComposeTarget,
  projectName: string | null | undefined,
  args: string[],
  options?: ComposeRunOptions,
): ComposeRunResult;

export function renderCompose(
  config: ComposeTarget,
  options?: { projectName?: string | null; env?: Record<string, string> },
): {
  rendered: Record<string, unknown>;
  projectName: string;
  rawText: string;
  /** Empty, or the count of Compose's warning lines and a read-only command that shows them. */
  notice: string;
};

export function composeArgs(
  config: ComposeTarget,
  projectName: string | null | undefined,
  args: string[],
): string[];

export interface BackupDirLogger {
  info(message: string): void;
  warn(message: string): void;
}

export function tightenBackupDirPermissions(backupDir: string, logger: BackupDirLogger): void;

/** The real path of `target`; for a missing path, its deepest existing ancestor resolved and the rest appended. */
export function realOrResolved(target: string): string;

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
  allowFailure?: boolean;
}

/** Runs a command synchronously; a command a signal ended fails with 128 plus the signal number. */
export function run(command: string, args: string[], options?: RunOptions): { status: number; stdout: string; stderr: string; error?: Error };
