// Type declarations for scripts/lib/restic.mjs (the shell around restic).
import type { spawn } from "node:child_process";

import type { DestinationAttempt, FailureCode } from "./backup-status.mjs";
import type { Destination } from "./destination-config.mjs";
import type { ResticCommand, ResticRunResult } from "./restic-commands.mjs";

export const PROBE_TIMEOUT_MS: number;

export function loadSecrets(
  destination: Destination,
  options?: { uid?: number },
): { credentials: Record<string, string> | null; problems: string[] };
export function ensureCacheDir(backupDir: string, destination: Destination): string;

export interface ResticRunOptions {
  destination: Destination;
  resticArgs: readonly string[];
  image: string;
  cacheDir: string;
  snapshotDir?: string | null;
  restoreDir?: string | null;
  maxLineBytes?: number;
  credentials: Record<string, string> | null;
  timeoutMs: number;
  signal?: AbortSignal | null;
  onLine: (line: string) => unknown;
}
export type ResticRunner = (options: ResticRunOptions) => Promise<ResticRunResult>;
export function runRestic(
  options: ResticRunOptions & {
    spawnProcess?: typeof spawn;
    removeContainerNamed?: (name: string) => void;
    stopGraceMs?: number;
  },
): Promise<ResticRunResult>;

export interface ResticSession {
  destination: Destination;
  run<T>(
    command: ResticCommand<T>,
    options: { mount?: boolean; mountRestore?: boolean; timeoutMs: number; signal?: AbortSignal | null },
  ): Promise<{ result: ResticRunResult; value: T | null }>;
}
export function openResticSession(options: {
  destination: Destination;
  image: string;
  backupDir: string;
  credentials: Record<string, string> | null;
  snapshotDir?: string | null;
  restoreDir?: string | null;
  run?: ResticRunner;
}): ResticSession;

export type StepResult<T> =
  | { ok: true; value: T }
  | { ok: false; failureCode: FailureCode; exitCode: number | null; stoppedBy: ResticRunResult["stoppedBy"] };
export function runStep<T>(
  session: ResticSession,
  command: ResticCommand<T>,
  options: { mount?: boolean; mountRestore?: boolean; timeoutMs: number; signal?: AbortSignal | null },
): Promise<StepResult<T>>;

/** Runs one step of a destination's work inside what is left of its budget; see makeStepRunner in restic.mjs. */
export type StepRunner = <T>(
  command: ResticCommand<T>,
  options?: { mount?: boolean; mountRestore?: boolean; limitMs?: number },
) => Promise<StepResult<T>> | StepResult<never>;
export function makeStepRunner(options: {
  session: ResticSession;
  signal?: AbortSignal | null;
  budgetMs: number;
  now?: () => number;
}): StepRunner;

export interface UploadManifest {
  id: string;
  schemaVersion: number;
  createdAt: string;
  data: { files: { path: string; size: number }[] };
  config: { files: { storage: string; size: number }[]; renderedCompose: { storage: string; size: number } };
}
export function uploadToDestination(options: {
  session: ResticSession;
  manifest: UploadManifest;
  manifestSize: number;
  projectName: string;
  mode: "quiesced" | "online";
  weekday: number;
  signal?: AbortSignal | null;
  probeTimeoutMs?: number;
  logger: Logger;
  now?: () => number;
}): Promise<DestinationAttempt>;

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** The longest ensureResticImage may take: the inspect, then a pull. */
export const IMAGE_CHECK_LIMIT_MS: number;

export function ensureResticImage(options: {
  image: string;
  signal?: AbortSignal | null;
  logger: Logger;
  timeoutMs?: number;
  spawnProcess?: typeof spawn;
}): Promise<boolean>;
export function secretFileProblem(file: string, uid: number): string | null;
