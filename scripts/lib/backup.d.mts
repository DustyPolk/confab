// Type declarations for scripts/lib/backup.mjs, used by the TypeScript unit
// tests. The runtime implementation is plain ESM so the host-side scripts run
// directly with Node without a build step.

export type BackupKind = "nightly" | "weekly";
export type AllowedConfigFileName =
  | "compose"
  | "env"
  | "caddyfile"
  | "dockerfile"
  | "wrangler"
  | "package"
  | "lockfile"
  | "buildScript";

export const SNAPSHOT_SCHEMA_VERSION: 2;
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[];
export const KNOWN_CONTRACT_VERSIONS: readonly number[];
export const DEFAULT_RETENTION: Readonly<{ nightly: number; weekly: number }>;
export const DEFAULT_WEEKLY_PROMOTION_WEEKDAY: number;
export const DEFAULT_BACKUP_DIR: string;
export const SNAPSHOT_KINDS: readonly BackupKind[];
export const MANIFEST_FILE_NAME: string;
export const DATA_DIR_NAME: string;
export const CONFIG_DIR_NAME: string;
export const RENDERED_COMPOSE_STORAGE: string;
export const BACKUP_LOCK_FILE: string;
export const STAGING_PREFIX: string;
export const RESTORE_SAFETY_DIR_NAME: string;
export const RESTORE_DONE_DIR_NAME: string;
export const RESTORE_PHASE_FILE_NAME: string;
export const RESTORE_RESERVED_NAMES: readonly string[];
export const WORKERD_VERSION_LABEL: string;
export const PINNED_IMAGES: Readonly<{
  app: string;
  workerdVersion: string;
  workerd: string;
  caddyVersion: string;
  caddy: string;
  nodeBuild: string;
  resticVersion: string;
  restic: string;
}>;
export interface ConfigFileDescriptor {
  readonly name: AllowedConfigFileName;
  readonly scope: "operator" | "repo";
  readonly canonicalPath: string | null;
  readonly maxMode: number;
}
export const CONFIG_FILE_DESCRIPTORS: Readonly<Record<AllowedConfigFileName, ConfigFileDescriptor>>;
export const ALLOWED_CONFIG_FILE_NAMES: readonly AllowedConfigFileName[];
export const EXTERNAL_CONFIG_FILE_NAMES: readonly ("compose" | "env")[];
export const CONFIG_FILE_MAX_MODES: Readonly<Record<AllowedConfigFileName, number>>;
export const SHA256_HEX_PATTERN: RegExp;
export const WORKER_NAME_PATTERN: RegExp;
export const COMPOSE_PROJECT_NAME_PATTERN: RegExp;
export const ISO_TIMESTAMP_PATTERN: RegExp;
export const DATE_PATTERN: RegExp;
export const ISO_WEEK_PATTERN: RegExp;
export const NIGHTLY_ID_PATTERN: RegExp;
export const WEEKLY_ID_PATTERN: RegExp;

export interface ParsedBackupDate {
  date: string;
  year: number;
  month: number;
  day: number;
}

export interface IsoWeek {
  year: number;
  week: number;
  id: string;
}

export interface SnapshotIdInfo {
  kind: BackupKind;
  id: string;
  /** Present for nightly snapshots. */
  date?: string;
  /** ISO week id (YYYY-Www): the date's week for nightly, the snapshot week for weekly. */
  week: string;
}

export interface BackupPlan {
  date: string;
  weekday: number;
  week: string;
  nightlyId: string;
  weeklyId: string | null;
  promoted: boolean;
}

export interface PlanBackupInput {
  backupDate?: string;
  now?: Date;
  promotionWeekday?: number | string;
}

export interface RetentionPlan {
  /** Kept nightly ids, newest first. */
  keepNightly: string[];
  /** Pruned nightly ids, oldest first. */
  pruneNightly: string[];
  /** Kept weekly ids, newest first. */
  keepWeekly: string[];
  /** Pruned weekly ids, oldest first. */
  pruneWeekly: string[];
}

export interface PlanRetentionInput {
  nightly?: Array<string | { id: string }>;
  weekly?: Array<string | { id: string }>;
  keepNightly?: number;
  keepWeekly?: number;
  protect?: string[];
}

export interface WorkerStateLayout {
  name: string;
  durableObjectClass: string;
  storage: "sqlite";
  sqliteDir: string;
  r2Binding: string;
  r2Bucket: string;
  r2Dir: string;
  assetsDir: string | null;
}

export interface ConfigFileModeValidationResult {
  ok: boolean;
  mode: number | null;
  problems: string[];
}

export interface ManifestValidationResult {
  ok: boolean;
  problems: string[];
}

export interface ManifestExpectation {
  kind?: BackupKind;
  id?: string;
}

export type BackupManifest = Record<string, unknown>;

export function formatBackupDate(year: number, month: number, day: number): string;
export function isValidBackupDate(value: unknown): value is string;
export function parseBackupDate(value: string, label?: string): ParsedBackupDate;
export function backupDateFromDate(now?: Date): string;
export function weekdayOfDate(date: string): number;
export function weekdayName(weekday: number): string;
export function parsePromotionWeekday(value?: number | string | null): number;
export function isoWeeksInYear(year: number): number;
export function isValidIsoWeek(year: number, week: number): boolean;
export function isoWeekOfDate(date: string): IsoWeek;
export function isoWeekIdFor(year: number, week: number): string;
export function nightlySnapshotId(date: string): string;
export function weeklySnapshotId(isoWeek: string | { year: number; week: number; id?: string }): string;
export function weeklySnapshotIdForDate(date: string): string;
export function parseSnapshotId(value: unknown): SnapshotIdInfo | null;
export function snapshotKindDirectory(kind: BackupKind): BackupKind;
export function snapshotRelativePath(kind: BackupKind, id: string): string;
export function shouldPromoteToWeekly(date: string, promotionWeekday?: number | string): boolean;
export function planBackup(input?: PlanBackupInput): BackupPlan;
export function planRetention(input?: PlanRetentionInput): RetentionPlan;
export function isSafeSnapshotRelativePath(value: unknown): value is string;
export function isValidComposeProjectName(value: unknown): value is string;
export function isSha256Hex(value: unknown): value is string;
export function parseJsonc(text: string): unknown;
export function extractWorkerStateLayout(wranglerConfig: unknown): WorkerStateLayout;
export function getConfigFileDescriptor(name: unknown): ConfigFileDescriptor | null;
export function validateConfigFileMode(
  name: string,
  modeString: unknown,
): ConfigFileModeValidationResult;
export function clampConfigFileMode(name: string, rawMode: number): number;
/** `character` as a JavaScript escape: `\u200d`, or `\u{1f469}` past the Basic Multilingual Plane. */
export function escapeCharacter(character: string): string;
/** `text` with every control, format, bidi or other hidden character written as its escape. */
export function printable(text: unknown): string;

/** What validateManifest would refuse in a version 2 `capture`. */
export function captureProblems(capture: unknown): string[];

export function validateManifest(
  manifest: unknown,
  expected?: ManifestExpectation,
): ManifestValidationResult;
export function promoteManifestToWeekly(
  nightlyManifest: BackupManifest,
  options?: { promotedAt?: string },
): BackupManifest;
