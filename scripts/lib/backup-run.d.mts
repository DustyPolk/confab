// Type declarations for scripts/lib/backup-run.mjs (lock, uploads, status, ping).
import type { BackupStatus, DestinationAttempt, LocalAttempt, OnDropped, RunProblemCode } from "./backup-status.mjs";
import type { DestinationSettings, RejectedDestination } from "./destination-config.mjs";
import type { OnlineSettings } from "./online-snapshot.mjs";
import type { Logger, ResticRunner, UploadManifest, ensureResticImage } from "./restic.mjs";

type EnsureImage = typeof ensureResticImage;

export interface BackupLock {
  path: string;
  readonly held: boolean;
  release(): void;
}

export interface LoadedSettings extends DestinationSettings {
  credentials: Map<string, Record<string, string> | null>;
}

export interface CommittedSnapshot {
  dir: string;
  manifest: UploadManifest;
  mode: "quiesced" | "online";
}

export const STOP_SIGNALS: readonly ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

export function signalExitCode(signal: string): number;

export function withStopSignals<T>(
  options: { logger: Logger; notice?: string },
  body: (held: { signal: AbortSignal }) => Promise<T>,
): Promise<{ value: T; interruptedBy: string | null }>;

export function withBackupLock<T>(
  options: { backupDir: string; purpose: string; logger: Logger },
  body: (held: { lock: BackupLock; signal: AbortSignal }) => Promise<T>,
): Promise<{ value: T; interruptedBy: string | null }>;

export interface WorkerdLocation {
  container: { id: string; info: unknown; state: { running: boolean; exitCode: number | null } };
  dataMount: { hostPath: string };
}

export function findWorkerd(projectName: string): WorkerdLocation;

export function locateWorkerd(config: { composeFile: string; envFile: string }): WorkerdLocation & {
  rendered: Record<string, unknown>;
  projectName: string;
};

/** Where the live data volume is, on a host that may have no stack yet. */
export function locateDataRoots(
  config: { projectOverride: string | null; composeFile: string },
  fakes?: {
    findContainer?: (projectName: string, service: string) => { info: unknown } | null;
    dockerRoot?: () => string | null;
  },
): { dataMount: { hostPath: string } | null; extraRoots: string[] };

export function loadDestinationSettings(options: {
  config: { backupDir: string; repoRoot: string };
  /** The live workerd container's /data mount; null on a host with no stack, with the data volume's storage in `extraRoots`. */
  dataMount: { hostPath: string } | null;
  extraRoots?: readonly string[];
  env?: Record<string, string | undefined>;
  withSecrets?: boolean;
  /** Read only this destination's settings, as a restore or a drill does. */
  only?: string | null;
}):
  | { ok: true; settings: LoadedSettings; rejected: RejectedDestination[]; namedIds: string[] }
  | { ok: false; problems: string[]; namedIds: string[] };

export function planDestinations(
  loaded: ReturnType<typeof loadDestinationSettings>,
  options: { snapshotId: string; previousIds: readonly string[] },
): { settings: LoadedSettings; refused: DestinationAttempt[]; configuredIds: string[]; problems: string[]; unusable: boolean };

export const PING_TIMEOUT_MS: number;
export const RUNNING_WAIT_MS: number;

export function restartWaitMs(config: { healthUrl: string | null; healthTimeoutMs: number }): number;

export function localPhaseLimitMs(options: {
  config: { healthUrl: string | null; healthTimeoutMs: number; copyTimeoutMs: number };
  graceSeconds: number;
  settings: OnlineSettings;
  env: Record<string, string | undefined>;
}): number;

export function systemdTimeouts(options?: { env?: Record<string, string | undefined> }): { startMs: number | null; stopMs: number | null } | null;

export function uploadAll(options: {
  settings: LoadedSettings;
  backupDir: string;
  snapshot: CommittedSnapshot;
  projectName: string;
  weekday: number;
  signal: AbortSignal;
  logger: Logger;
  run?: ResticRunner;
  ensureImage?: EnsureImage;
}): Promise<DestinationAttempt[]>;

export function warnDropped(logger: Pick<Logger, "warn">): OnDropped;

export function previouslyConfiguredIds(backupDir: string): string[];

export function recordDrill(options: {
  lock: BackupLock;
  backupDir: string;
  id: string;
  outcome: "ok" | "failed";
  failureCode?: string | null;
  snapshotId?: string | null;
  logger: Logger;
}): { recorded: boolean; refused: boolean; lastUploaded: string | null; status: BackupStatus | null };

/** What one run records in status.json. */
export interface RunFacts {
  configuredIds: readonly string[];
  local: LocalAttempt;
  attempts: readonly DestinationAttempt[];
  problems?: readonly RunProblemCode[];
}

export function recordStatus(options: RunFacts & { lock: BackupLock; backupDir: string; logger: Logger }): BackupStatus | null;

export function reportRun<T>(
  options: {
    lock: BackupLock;
    backupDir: string;
    logger: Logger;
    unrecorded: (error: unknown) => RunFacts;
    post: (status: BackupStatus) => Promise<unknown>;
  },
  body: (run: { record: (facts: RunFacts) => void }) => Promise<T>,
): Promise<T>;

export function uploadAndRecord(options: {
  lock: BackupLock;
  signal: AbortSignal;
  settings: LoadedSettings;
  refused?: readonly DestinationAttempt[];
  configuredIds?: readonly string[];
  backupDir: string;
  snapshot: CommittedSnapshot;
  local: LocalAttempt;
  problems?: readonly RunProblemCode[];
  projectName: string;
  weekday: number;
  logger: Logger;
  run?: ResticRunner;
  ensureImage?: EnsureImage;
  record?: (facts: RunFacts) => void;
}): Promise<DestinationAttempt[]>;

export function sendPing(url: string, outcome: "ok" | "failed", logger: Logger): Promise<void>;
