// Type declarations for scripts/lib/backup-run.mjs (lock, uploads, status, ping).
import type { DestinationAttempt, LocalAttempt } from "./backup-status.mjs";
import type { DestinationSettings } from "./destination-config.mjs";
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

export function signalExitCode(signal: string): number;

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

export function loadDestinationSettings(options: {
  config: { backupDir: string; repoRoot: string };
  dataMount: { hostPath: string };
  env?: Record<string, string | undefined>;
  withSecrets?: boolean;
}): { ok: true; settings: LoadedSettings } | { ok: false; problems: string[] };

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

export function previouslyConfiguredIds(backupDir: string): string[];

export function recordStatus(options: {
  lock: BackupLock;
  backupDir: string;
  configuredIds: readonly string[];
  local: LocalAttempt;
  attempts: readonly DestinationAttempt[];
  logger: Logger;
}): void;

export function uploadAndRecord(options: {
  lock: BackupLock;
  signal: AbortSignal;
  settings: LoadedSettings;
  backupDir: string;
  snapshot: CommittedSnapshot;
  local: LocalAttempt;
  projectName: string;
  weekday: number;
  logger: Logger;
  run?: ResticRunner;
  ensureImage?: EnsureImage;
}): Promise<DestinationAttempt[]>;

export function sendPing(url: string, outcome: "ok" | "failed", logger: Logger): Promise<void>;
