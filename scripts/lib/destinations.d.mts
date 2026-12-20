// Type declarations for scripts/lib/destinations.mjs (pure backup-destination logic).

export const MAX_DESTINATIONS: number;
export const DESTINATION_ID_PATTERN: RegExp;
export const RESTIC_SNAPSHOT_MOUNT: string;
export const RESTIC_REPOSITORY_MOUNT: string;
export const RESTIC_PASSWORD_MOUNT: string;
export const RESTIC_CACHE_MOUNT: string;
export const STATUS_FILE_NAME: string;
export const RESTIC_CACHE_DIR_NAME: string;
export const DEFAULT_KEEP: Readonly<{ daily: number; weekly: number; monthly: number }>;
export const DEFAULT_PRUNE_WEEKDAY: number;
export const DEFAULT_VERIFY_PERCENT: number;
export const CREDENTIAL_KEYS: readonly string[];
export const FORBIDDEN_LOCAL_ROOTS: readonly string[];
export const FAILURE_CODES: readonly FailureCode[];

export type FailureCode =
  | "config_invalid" | "stop_failed" | "copy_failed" | "online_impossible" | "online_budget_exceeded"
  | "reference_missing" | "commit_failed" | "repository_unreachable" | "auth_failed"
  | "wrong_password" | "repository_locked" | "upload_failed" | "verify_failed" | "retention_failed"
  | "unknown";
export type Outcome = "ok" | "failed";

export type RepositorySpec =
  | { kind: "remote"; scheme: "s3" | "b2" | "azure" | "gs" | "rest"; value: string }
  | { kind: "local"; path: string };

export interface Destination {
  id: string;
  repository: RepositorySpec;
  passwordFile: string;
  credentialsFile: string | null;
  options: readonly { key: string; value: string }[];
  keep: { daily: number; weekly: number; monthly: number };
  pruneWeekday: number;
  verifyPercent: number;
}

export function parseRepository(
  raw: unknown,
  options?: { forbiddenRoots?: readonly string[] },
): { spec: RepositorySpec; problem?: undefined } | { problem: string; spec?: undefined };

export function parseDestinations(
  env: Record<string, string | undefined>,
  options?: { forbiddenRoots?: readonly string[]; defaultResticImage?: string },
): { destinations: Destination[]; problems: string[]; resticImage: string | null; pingUrl: string | null };

export function checkSecretFileStats(
  stats: { isFile: boolean; isSymbolicLink: boolean; mode: number; uid: number },
  options: { uid: number },
): string | null;

export function parseCredentials(text: string): { entries: [string, string][]; problems: string[] };

export function resticHost(projectName: string): string;
export function resticTime(createdAt: string): string;
export function repositoryArgument(destination: Destination): string;

export interface BackupIdentity {
  projectName: string;
  snapshotId: string;
  schemaVersion: number;
  mode: "quiesced" | "online";
  createdAt: string;
}
export const resticCommands: Readonly<{
  init(destination: Destination): string[];
  probe(destination: Destination): string[];
  backup(destination: Destination, identity: BackupIdentity): string[];
  snapshots(destination: Destination): string[];
  list(destination: Destination, options: { resticSnapshot: string }): string[];
  check(destination: Destination): string[];
  forget(destination: Destination, options: { projectName: string; prune: boolean }): string[];
}>;

export function shouldPrune(destination: Destination, weekday: number): boolean;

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

export interface ResticResult {
  exitCode: number | null;
  timedOut: boolean;
  failureHint: "auth" | "network" | null;
  snapshotId: string | null;
  dataAdded: number | null;
  files: { path: string; size: number }[] | null;
  snapshotTags: string[][] | null;
}
export type ResticStage = "probe" | "init" | "backup" | "verify" | "retention";

export const FAILURE_HINTS: Readonly<Record<FailureCode, string>>;
export function classifyFailureText(text: string): "auth" | "network" | null;
export function parseResticStdout(stdout: string): Pick<ResticResult, "snapshotId" | "dataAdded" | "files">;
export function failureCodeForRestic(result: ResticResult, stage: ResticStage): FailureCode;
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

export interface TargetStatus {
  lastAttemptAt: string;
  lastOutcome: Outcome;
  failureCode: FailureCode | null;
  lastSuccessAt: string | null;
  snapshotId: string | null;
  bytes: number | null;
  durationMs: number | null;
}
export interface BackupStatus {
  schemaVersion: 1;
  updatedAt: string;
  local: TargetStatus & { mode: "online" | "quiesced" | null; outageMs: number | null };
  destinations: Record<string, TargetStatus & { resticSnapshot: string | null; lastVerifiedAt: string | null }>;
}
export interface TargetAttempt {
  outcome: Outcome;
  failureCode?: FailureCode | null;
  snapshotId?: string | null;
  bytes?: number | null;
  durationMs?: number | null;
}
export function parseStatus(text: string): BackupStatus | null;
export function buildStatus(input: {
  previous: BackupStatus | null;
  now: string;
  local: TargetAttempt & { mode?: "online" | "quiesced" | null; outageMs?: number | null };
  attempts: (TargetAttempt & { id: string; resticSnapshot?: string | null; verifiedAt?: string | null })[];
  configuredIds: readonly string[];
}): BackupStatus;
export function pingUrlFor(base: string, outcome: Outcome): string;
