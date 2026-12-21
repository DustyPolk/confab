// Type declarations for scripts/lib/restic-commands.mjs (pure restic commands).
import type { FailureCode } from "./backup-status.mjs";
import type { Destination } from "./destination-config.mjs";

export const RESTIC_EXIT: Readonly<{ ok: 0; repositoryMissing: 10; locked: 11; wrongPassword: 12 }>;

export type ResticStage = "probe" | "backup" | "verify" | "retention" | "setup" | "fetch";

/**
 * Reads one run's stdout a line at a time; `value()` is null when the output
 * lacks what the command reports. A `line` that returns `false` asks the
 * runner to stop the run (the output is over its limit).
 */
export interface OutputReader<T> {
  line(text: string): void | boolean;
  value(): T | null;
}

export interface ResticCommand<T> {
  stage: ResticStage;
  args: string[];
  reader: () => OutputReader<T>;
  /** The longest line the runner passes on whole; longer ones arrive cut. Default 1 MiB. */
  maxLineBytes?: number;
}

export const MANIFEST_DUMP_LIMIT_BYTES: number;

/** One entry of `restic snapshots --json`, reduced to what the scripts read. Id and time are null unless well formed. */
export interface ResticSnapshotEntry {
  id: string | null;
  time: string | null;
  tags: string[];
  hostname: string | null;
}

/** What `ls --json` reports: the files, how many entries were neither files nor directories, and whether the files were cut at the reader's limit. */
export interface SnapshotListing {
  files: { path: string; size: number }[];
  special: number;
  truncated: boolean;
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
  snapshots(destination: Destination): ResticCommand<ResticSnapshotEntry[]>;
  list(destination: Destination, options: { resticSnapshot: string; maxEntries?: number }): ResticCommand<SnapshotListing>;
  catalog(destination: Destination, options?: { snapshotId?: string | null }): ResticCommand<ResticSnapshotEntry[]>;
  dumpManifest(destination: Destination, options: { resticSnapshot: string }): ResticCommand<string>;
  restore(destination: Destination, options: { resticSnapshot: string }): ResticCommand<true>;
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
    restoreDir?: string | null;
    credentialKeys?: readonly string[];
  },
): string[];

/** What the shell reports about one restic run. stdout and stderr text never leave the shell. */
export interface ResticRunResult {
  exitCode: number | null;
  /** Why the shell stopped the run: its time limit, or the run's abort signal. */
  stoppedBy: "timeout" | "signal" | "output_limit" | null;
  failureHint: "auth" | "network" | null;
}

export function classifyFailureText(text: string): "auth" | "network" | null;
export function failureCodeForRestic(result: ResticRunResult, stage: ResticStage): FailureCode;
export function compareSnapshotListing(
  expected: readonly { path: string; size: number }[],
  listing: SnapshotListing,
): { ok: boolean; problems: string[] };
export function expectedSnapshotFiles(
  manifest: {
    data: { files: { path: string; size: number }[] };
    config: { files: { storage: string; size: number }[]; renderedCompose: { storage: string; size: number } };
  },
  manifestSize: number,
): { path: string; size: number }[];

export function resticHost(projectName: string): string;
