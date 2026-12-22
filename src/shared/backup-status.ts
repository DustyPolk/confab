/**
 * The one definition of `status.json`, the record a backup run leaves and
 * posts to the Worker: its closed codes, its shape, and its parser. The host
 * scripts, the Worker, and the Admin page all read it from here, so their
 * tables cannot differ.
 *
 * The host scripts load this file with Node's type stripping, so it has no
 * imports and no TypeScript syntax that needs compiling.
 */

export const FAILURE_CODES = [
  "config_invalid",
  "stop_failed",
  "copy_failed",
  "commit_failed",
  "safety_copy_pending",
  "repository_unreachable",
  "auth_failed",
  "wrong_password",
  "repository_locked",
  "upload_failed",
  "verify_failed",
  "retention_failed",
  "download_failed",
  "budget_exceeded",
  "image_unavailable",
  "interrupted",
  "snapshot_not_found",
  "manifest_invalid",
  "not_enough_space",
  "listing_mismatch",
  "staging_invalid",
  "snapshot_invalid",
  "online_impossible",
  "online_budget_exceeded",
  "reference_missing",
  "online_check_failed",
  "unknown",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** The codes that say why an online snapshot was not taken. */
export const ONLINE_FAILURE_CODES = ["online_impossible", "online_budget_exceeded", "reference_missing", "online_check_failed"] as const satisfies readonly FailureCode[];
export type OnlineFailureCode = (typeof ONLINE_FAILURE_CODES)[number];

/** Problems that belong to a whole run, not to the snapshot or one destination. */
export const RUN_PROBLEM_CODES = ["ping_url_invalid", "settings_invalid"] as const;
export type RunProblemCode = (typeof RUN_PROBLEM_CODES)[number];

export const STATUS_SCHEMA_VERSION = 2;
export const DESTINATION_ID_PATTERN = /^[A-Z0-9]{1,16}$/;

/**
 * The most destinations, and the most drills, one status.json holds. A run
 * uploads to at most 8; the room above that is for the entries a run with
 * unusable settings keeps beside the IDs it could name.
 */
export const MAX_STATUS_DESTINATIONS = 16;

/**
 * The largest post the Worker accepts. The largest status the scripts can
 * write (MAX_STATUS_DESTINATIONS destinations and drills, every field at its
 * longest, indented as the file is) is about 12 KiB.
 */
export const STATUS_MAX_BYTES = 16 * 1024;

/** A last local success older than this is stale: a daily backup has missed a night. */
export const STALE_AFTER_MS = 36 * 60 * 60 * 1000;

/** A time further ahead of the reader's clock than this is a wrong clock, not a small difference between two. */
const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

/** Whether `iso` is too far ahead of `nowMs` to say how old it is. */
export function isAheadOfClock(iso: string, nowMs: number): boolean {
  return Date.parse(iso) - nowMs > CLOCK_TOLERANCE_MS;
}

export type Outcome =
  | { lastOutcome: "ok"; failureCode: null }
  | { lastOutcome: "failed"; failureCode: FailureCode };

/** `snapshotId` and `bytes` always belong to the success at `lastSuccessAt`. */
export type TargetStatus = Outcome & {
  lastAttemptAt: string;
  lastSuccessAt: string | null;
  snapshotId: string | null;
  bytes: number | null;
  durationMs: number | null;
};

/** A complete snapshot that a run saved before a later step of that run failed. */
export interface SavedSnapshot {
  savedAt: string;
  snapshotId: string;
  bytes: number;
}

export type LocalStatus = TargetStatus & {
  /** The newest snapshot, when the run that saved it then failed; null when the last success is the newest. */
  savedSnapshot: SavedSnapshot | null;
  mode: "online" | "quiesced" | null;
  outageMs: number | null;
  /** Why this run did not capture online, or null: it did, or online was not asked for. */
  onlineFallback: OnlineFailureCode | null;
};

export type DestinationStatus = TargetStatus & { resticSnapshot: string | null; lastVerifiedAt: string | null };

export type DrillStatus = Outcome & {
  lastRunAt: string;
  lastPassedAt: string | null;
  lastPassedSnapshotId: string | null;
};

export interface BackupStatus {
  schemaVersion: typeof STATUS_SCHEMA_VERSION;
  /** When the last backup run wrote the file. A drill does not move it. */
  updatedAt: string;
  run: { problems: RunProblemCode[] };
  local: LocalStatus;
  destinations: Record<string, DestinationStatus>;
  /** The last restore drill per destination; absent until a drill has run. */
  drills?: Record<string, DrillStatus>;
}

/**
 * Whether the latest backup run attempted this destination. Every entry a run
 * writes carries the run's own time, so an older one was kept from an earlier
 * run: the settings could not name the destination, or the local snapshot
 * failed before the uploads.
 */
export function attemptedInLatestRun(status: Pick<BackupStatus, "updatedAt">, target: Pick<TargetStatus, "lastAttemptAt">): boolean {
  return target.lastAttemptAt === status.updatedAt;
}

/** The snapshot the latest run saved before it failed, or null: it succeeded, or it failed before saving one. */
export function savedInLatestRun(local: LocalStatus): SavedSnapshot | null {
  return local.savedSnapshot !== null && local.savedSnapshot.savedAt === local.lastAttemptAt ? local.savedSnapshot : null;
}

type Check = (value: unknown) => boolean;

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SNAPSHOT_ID_PATTERN = /^(?:nightly-\d{4}-\d{2}-\d{2}|weekly-\d{4}-W\d{2})$/;
const RESTIC_ID_PATTERN = /^[0-9a-f]{8,64}$/;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const oneOf = (values: readonly unknown[]): Check => (value) => values.includes(value);
const matches = (pattern: RegExp): Check => (value) => typeof value === "string" && pattern.test(value);
const orNull = (check: Check): Check => (value) => value === null || check(value);
const timestamp: Check = (value) => typeof value === "string" && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
const count: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0;

/** An object with exactly the keys of `fields` (those in `optional` may be absent), each passing its check. */
function shape(fields: Record<string, Check>, optional: readonly string[] = []): Check {
  return (value) =>
    isObject(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    Object.entries(fields).every(([key, check]) => (Object.hasOwn(value, key) ? check(value[key]) : optional.includes(key)));
}

/** At most MAX_STATUS_DESTINATIONS entries keyed by destination ID. */
function byDestination(check: Check): Check {
  return (value) =>
    isObject(value) &&
    Object.keys(value).length <= MAX_STATUS_DESTINATIONS &&
    Object.entries(value).every(([id, entry]) => DESTINATION_ID_PATTERN.test(id) && check(entry));
}

const outcomeAgrees: Check = (value) => {
  const entry = value as { lastOutcome: unknown; failureCode: unknown };
  return (entry.lastOutcome === "ok") === (entry.failureCode === null);
};
const both = (first: Check, second: Check): Check => (value) => first(value) && second(value);

const OUTCOME = { lastOutcome: oneOf(["ok", "failed"]), failureCode: oneOf([null, ...FAILURE_CODES]) };
const TARGET = {
  ...OUTCOME,
  lastAttemptAt: timestamp,
  lastSuccessAt: orNull(timestamp),
  snapshotId: orNull(matches(SNAPSHOT_ID_PATTERN)),
  bytes: orNull(count),
  durationMs: orNull(count),
};

const SAVED = shape({ savedAt: timestamp, snapshotId: matches(SNAPSHOT_ID_PATTERN), bytes: count });
const LOCAL = both(
  shape({ ...TARGET, savedSnapshot: orNull(SAVED), mode: oneOf([null, "online", "quiesced"]), outageMs: orNull(count), onlineFallback: oneOf([null, ...ONLINE_FAILURE_CODES]) }),
  outcomeAgrees,
);
const DESTINATION = both(shape({ ...TARGET, resticSnapshot: orNull(matches(RESTIC_ID_PATTERN)), lastVerifiedAt: orNull(timestamp) }), outcomeAgrees);
const DRILL = both(
  shape({ ...OUTCOME, lastRunAt: timestamp, lastPassedAt: orNull(timestamp), lastPassedSnapshotId: orNull(matches(SNAPSHOT_ID_PATTERN)) }),
  outcomeAgrees,
);
const PROBLEMS: Check = (value) =>
  Array.isArray(value) && new Set(value).size === value.length && value.every(oneOf(RUN_PROBLEM_CODES));

const STATUS = shape(
  {
    schemaVersion: oneOf([STATUS_SCHEMA_VERSION]),
    updatedAt: timestamp,
    run: shape({ problems: PROBLEMS }),
    local: LOCAL,
    destinations: byDestination(DESTINATION),
    drills: byDestination(DRILL),
  },
  ["drills"],
);

/** The value as a BackupStatus, or null unless it is exactly the current version's shape. */
export function parseStatusValue(value: unknown): BackupStatus | null {
  return STATUS(value) ? (value as BackupStatus) : null;
}

/**
 * What the host posts to the Worker. `drill` is the destination a restore
 * drill just ran for, and null for a backup run. A drill folds into the
 * status.json it finds, which can be older than what the Worker holds (a run
 * that could not write the file posts all the same), so its post may not speak
 * for the last run.
 */
export interface BackupStatusPost {
  drill: string | null;
  status: BackupStatus;
}

const POST = both(
  shape({ drill: orNull(matches(DESTINATION_ID_PATTERN)), status: STATUS }),
  (value) => {
    const { drill, status } = value as BackupStatusPost;
    return drill === null || (status.drills !== undefined && Object.hasOwn(status.drills, drill));
  },
);

/** The value as a BackupStatusPost, or null unless it is exactly that shape and a drill's post holds that drill. */
export function parseStatusPost(value: unknown): BackupStatusPost | null {
  return POST(value) ? (value as BackupStatusPost) : null;
}

/** Told which entries MAX_STATUS_DESTINATIONS left out, so the caller can say so. */
export type OnDropped = (kind: "destinations" | "drills", ids: string[]) => void;

/** The MAX_STATUS_DESTINATIONS entries whose `field` time is latest; an entry without one comes last. */
export function newestEntries<T>(kind: "destinations" | "drills", entries: Record<string, T>, field: string, onDropped?: OnDropped): Record<string, T> {
  const time = (entry: unknown) => (isObject(entry) && typeof entry[field] === "string" ? entry[field] : "");
  const sorted = Object.entries(entries).sort(([, a], [, b]) => time(b).localeCompare(time(a)));
  const dropped = sorted.slice(MAX_STATUS_DESTINATIONS).map(([id]) => id);
  if (dropped.length > 0) {
    onDropped?.(kind, dropped);
  }
  return Object.fromEntries(sorted.slice(0, MAX_STATUS_DESTINATIONS));
}

/**
 * A version 1 file (no run problems, no `local.savedSnapshot`;
 * `local.onlineFallback` may be absent) as the current version. After a failed
 * local step version 1 could name that run's snapshot beside an earlier run's
 * success, and nothing in the file says whether it did, so that id is dropped.
 */
function fromVersion1(value: unknown, onDropped?: OnDropped): unknown {
  if (!isObject(value) || value.schemaVersion !== 1 || Object.hasOwn(value, "run") || !isObject(value.local) || !isObject(value.destinations)) {
    return value;
  }
  // Version 1 had no limit. The latest successes and the latest drills carry the history worth keeping.
  const destinations = newestEntries("destinations", value.destinations, "lastSuccessAt", onDropped);
  const drills = isObject(value.drills) ? newestEntries("drills", value.drills, "lastRunAt", onDropped) : value.drills;
  return {
    ...value,
    schemaVersion: STATUS_SCHEMA_VERSION,
    run: { problems: [] },
    local: { onlineFallback: null, savedSnapshot: null, ...value.local, ...(value.local.lastOutcome === "failed" ? { snapshotId: null, bytes: null } : {}) },
    destinations,
    ...(drills === undefined ? {} : { drills }),
  };
}

/** Reads a status.json text of either version; anything that is not exactly a BackupStatus yields null. */
export function parseStatus(text: string, onDropped?: OnDropped): BackupStatus | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return parseStatusValue(fromVersion1(value, onDropped));
}
