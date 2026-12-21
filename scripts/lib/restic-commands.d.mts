// Type declarations for scripts/lib/restic-commands.mjs (pure restic commands).
import type { FailureCode } from "./backup-status.mjs";
import type { Destination } from "./destination-config.mjs";

export const RESTIC_EXIT: Readonly<{ ok: 0; repositoryMissing: 10; locked: 11; wrongPassword: 12 }>;

export type ResticStage = "probe" | "backup" | "verify" | "retention" | "setup";

/** Reads one run's stdout a line at a time; `value()` is null when the output lacks what the command reports. */
export interface OutputReader<T> {
  line(text: string): void;
  value(): T | null;
}

export interface ResticCommand<T> {
  stage: ResticStage;
  args: string[];
  reader: () => OutputReader<T>;
}

export interface BackupIdentity {
  projectName: string;
  snapshotId: string;
  schemaVersion: number;
  mode: "quiesced" | "online";
  createdAt: string;
}

export interface UploadedSnapshot {
  resticSnapshot: string;
  bytes: number | null;
}

export const resticCommands: Readonly<{
  init(destination: Destination): ResticCommand<true>;
  probe(destination: Destination): ResticCommand<true>;
  backup(destination: Destination, identity: BackupIdentity): ResticCommand<UploadedSnapshot>;
  snapshots(destination: Destination): ResticCommand<{ tags: string[]; hostname: string | null }[]>;
  list(destination: Destination, options: { resticSnapshot: string }): ResticCommand<{ path: string; size: number }[]>;
  check(destination: Destination): ResticCommand<true>;
  forget(destination: Destination, options: { projectName: string; weekday: number }): ResticCommand<true>;
}>;

export function resticTime(createdAt: string): string;
export function resticGlobalArgs(destination: Destination): string[];

export function buildDockerRunArgs(
  destination: Destination,
  options: {
    image: string;
    name: string;
    uid: number;
    gid: number;
    resticArgs: readonly string[];
    cacheDir: string;
    snapshotDir?: string | null;
    credentialKeys?: readonly string[];
  },
): string[];

/** What the shell reports about one restic run. stdout and stderr text never leave the shell. */
export interface ResticRunResult {
  exitCode: number | null;
  /** Why the shell stopped the run: its time limit, or the run's abort signal. */
  stoppedBy: "timeout" | "signal" | null;
  failureHint: "auth" | "network" | null;
}

export function classifyFailureText(text: string): "auth" | "network" | null;
export function failureCodeForRestic(result: ResticRunResult, stage: ResticStage): FailureCode;
export function compareSnapshotListing(
  expected: readonly { path: string; size: number }[],
  listed: readonly { path: string; size: number }[],
): { ok: boolean; problems: string[] };
export function expectedSnapshotFiles(
  manifest: {
    data: { files: { path: string; size: number }[] };
    config: { files: { storage: string; size: number }[]; renderedCompose: { storage: string; size: number } };
  },
  manifestSize: number,
): { path: string; size: number }[];

export function resticHost(projectName: string): string;
