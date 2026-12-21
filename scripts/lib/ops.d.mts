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

export function cleanupStaleArtifacts(input: { backupDir: string; logger?: BackupDirLogger }): void;
export const PREVIOUS_CONFIG_DIR_PREFIX: ".restore-previous-config-";
export const PREVIOUS_CONFIG_DIR_STALE_MS: number;
export function reportPreviousConfigDirs(input: { backupDir: string; logger: BackupDirLogger }): void;
export function removeStalePreviousConfigDirs(input: {
  backupDir: string;
  logger: BackupDirLogger;
  nowMs?: number;
  maxAgeMs?: number;
}): void;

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

export function poll<T>(check: () => T | undefined, description: string, timeoutMs?: number, intervalMs?: number): Promise<T>;

export interface OperationLock {
  readonly path: string;
  readonly held: boolean;
  release(): void;
}

/** The lock holder's purpose for a restore drill starts with this. */
export const DRILL_PURPOSE_PREFIX: string;
export const DRILL_YIELD_FILE: string;
export const DRILL_YIELD_WAIT_MS: number;

export class LockHeldError extends Error {
  readonly holder: { purpose: string; pid: number; startedAt?: string } | null;
  readonly holderAlive: boolean;
}

export function drillYieldRequested(backupDir: string, now?: number): boolean;

/** What /proc says about a pid now: boot id, pid namespace, start time (clock ticks since boot), and state letter. */
export interface ProcessIdentity {
  bootId: string | null;
  pidNamespace: string | null;
  processStart: string | null;
  state: string | null;
}

/** Whether a lock's holder runs ("running"), is proven gone ("gone"), or cannot be told (null). */
export function judgeHolder(
  holder: { bootId?: unknown; pidNamespace?: unknown; processStart?: unknown },
  here: ProcessIdentity,
  alive: () => boolean,
): "running" | "gone" | null;

/** Removes a proven-dead drill's lock if it is still that very file; false while another run is taking it over. */
export function takeOverDeadDrillLock(
  lockPath: string,
  holder: { pid: number; startedAt?: string; text: string; ino: number },
  logger?: { warn(message: string): void },
): boolean;

export function acquireLock(options: {
  backupDir: string;
  purpose: string;
  logger?: { info(message: string): void; warn(message: string): void; error(message: string): void };
  drillWaitMs?: number;
}): OperationLock;

export class StopRequested extends Error {}

export function verifySnapshotIntegrity(options: {
  snapshot: { kind: string; id: string; dir: string; manifest: unknown; dataDir: string; configDir: string };
  shouldStop?: () => boolean;
}): Promise<{ ok: boolean; problems: string[] }>;

export type DataMount = { type: "volume"; name: string } | { type: "bind"; hostPath: string };

export type RestoreState = "idle" | "leftover" | "split" | "partial" | "swapped" | "undoing" | "legacy" | "unknown";

/** The data volume's restore states: whether one waits for the operator, whether a backup commits, what each side holds. */
export const RESTORE_STATES: Readonly<Record<RestoreState, { pending: boolean; backup: "commit" | "refuse"; data: string; copy: string | null; stopped?: string }>>;

/** The restore state of /data, and the free bytes and block size of the file system that holds it. */
export function inspectRestoreState(options: { dataMount: DataMount; helperImage: string }): { state: RestoreState; free: number; unit: number; phase: string | null; phaseMtimeMs: number };

/** The room a snapshot's data needs beside the current data in the file system that holds /data. */
export function restoreSpaceNeeded(options: { totalBytes: number; fileCount: number; unit: number }): number;

export const RESTORE_SPACE_MARGIN_UNITS: number;

/** The restore state a copy of /data shows, read from the copy. */
export function restoreStateOfCopy(dataDir: string): RestoreState;

/** What an interrupted restore left, what each side holds, and the way forward. */
export function restoreStateMessage(state: RestoreState, dataMount: DataMount, options?: { emptyCopy?: boolean }): string;
export function stoppedWorkerdFailure(state: RestoreState, dataMount: DataMount, exitCode: number): { code: "safety_copy_pending" | "stop_failed"; message: string };

export interface DataManifest {
  topLevel: string[];
  files: { path: string; size: number; sha256: string }[];
  fileCount: number;
  totalBytes: number;
  walFiles: number;
  shmFiles: number;
}
/** Hashes and records every file in a copied data directory. */
export function collectDataManifest(dataDir: string): DataManifest;
/** Throws unless the copied data looks like a quiesced data directory of this Worker layout. */
export function assertDataSnapshotValid(input: { dataManifest: DataManifest; workerLayout: { name: string; durableObjectClass: string; sqliteDir: string; r2Dir: string; r2Binding: string } }): { sqliteFiles: number; r2Files: number };

/** Removes the restore's names from a copy of /data; says whether a snapshot of it may be committed and what waits for the operator. */
export function readyCopiedDataForSnapshot(dataDir: string, dataMount: DataMount): { state: RestoreState; commit: boolean; pending: string | null };

/** Removes each empty -wal beside its database, and its -shm, from a stopped workerd's copied SQLite directory; returns the paths removed. */
export function dropEmptyWalFiles(dataDir: string, sqliteDir: string): string[];
