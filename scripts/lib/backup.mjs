// Pure helpers for Confab host-side backups and restores.
//
// This module has no filesystem, process, or Docker dependencies so that the
// naming, promotion, retention, manifest, and wrangler-config rules can be
// unit-tested directly. The scripts that perform the actual host operations
// (scripts/backup.mjs, scripts/restore.mjs) import these helpers and live in
// scripts/lib/ops.mjs.
//
// Snapshot model (see docs/deployment.md, "Backups, restore, and upgrades"):
//   <backup-dir>/nightly/nightly-YYYY-MM-DD/{manifest.json,data/,config/}
//   <backup-dir>/weekly/weekly-YYYY-Www/{manifest.json,data/,config/}
//
// A nightly snapshot is named for its backup calendar date. A nightly whose
// backup date falls on the weekly promotion weekday (Sunday by default, ISO
// weekday 7) is also promoted to an independent `weekly-YYYY-Www` snapshot for
// that date's ISO week. Retention keeps the newest 7 nightly snapshots and the
// newest 4 weekly snapshots.

/**
 * Version of the snapshot manifest schema written by scripts/backup.mjs. Version 2
 * replaced `quiescence` with the `capture` union (quiesced or online); version 1
 * manifests, which every release before the online snapshot wrote, are still read.
 */
export const SNAPSHOT_SCHEMA_VERSION = 2;

/** Every manifest schema version the restore and the retention accept. */
export const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([1, 2]);

/** The backup contract versions (`backup_contract.version`) an online snapshot may record. Version 2 added the kind `custom_emoji`, version 3 `link_preview`, version 4 `attachment_preview`. */
export const KNOWN_CONTRACT_VERSIONS = Object.freeze([1, 2, 3, 4]);

/** Default retention: 7 nightly and 4 weekly snapshots. */
export const DEFAULT_RETENTION = Object.freeze({ nightly: 7, weekly: 4 });

/** ISO weekday (Mon=1 .. Sun=7) on which a nightly is promoted to weekly. */
export const DEFAULT_WEEKLY_PROMOTION_WEEKDAY = 7;

/** Documented default backup destination (a host path, outside the data volume). */
export const DEFAULT_BACKUP_DIR = "/var/backups/confab";

/** Snapshot kinds and their backup-root subdirectory names. */
export const SNAPSHOT_KINDS = Object.freeze(["nightly", "weekly"]);

export const MANIFEST_FILE_NAME = "manifest.json";
export const DATA_DIR_NAME = "data";
export const CONFIG_DIR_NAME = "config";
export const RENDERED_COMPOSE_STORAGE = "config/compose.rendered.json";

/** Lock file created inside the backup directory while a backup/restore runs. */
export const BACKUP_LOCK_FILE = ".backup.lock";

/** Prefix for incomplete staging directories; safe to remove after a crash. */
export const STAGING_PREFIX = ".staging-";

/** Hidden directory inside the live data volume used to stage restore rollback. */
export const RESTORE_SAFETY_DIR_NAME = ".confab-restore-old";

/**
 * What the safety directory is renamed to once a restore is verified healthy:
 * the rename is the commit, so a leftover under this name is only garbage.
 */
export const RESTORE_DONE_DIR_NAME = ".confab-restore-done";

/** The restore's phase marker in the live data volume (ops.mjs, RESTORE_STATES). */
export const RESTORE_PHASE_FILE_NAME = ".confab-restore-phase";

/** Names in /data that belong to a restore, never to the data: a backup never keeps them, a restore never copies them. */
export const RESTORE_RESERVED_NAMES = Object.freeze([
  RESTORE_SAFETY_DIR_NAME,
  RESTORE_DONE_DIR_NAME,
  RESTORE_PHASE_FILE_NAME,
  `${RESTORE_PHASE_FILE_NAME}.new`,
]);

/** Label on every short-lived data helper container, so one left by a killed docker client can be found. */
export const DATA_HELPER_LABEL = "org.confab.data-helper";

/** Docker image label carrying the pinned workerd version baked into the app image. */
export const WORKERD_VERSION_LABEL = "org.confab.workerd-version";

/**
 * Pinned production container image references and versions. The digests are
 * the multi-platform index's (amd64 and arm64), the same as in compose.yaml and
 * the Dockerfiles; test/unit/container-hardening.test.ts fails when they differ.
 */
export const PINNED_IMAGES = Object.freeze({
  app: "ghcr.io/dustypolk/confab:0.9.0-beta.1",
  workerdVersion: "1.20261217.1",
  workerd: "cloudflare/workerd:1.20261217.1@sha256:21173d88ca2c990bfc90e8fa5e3d12ce9d782d6af1811f0a4e5f262adf6d622d",
  caddyVersion: "2.11.9",
  caddy: "caddy:2.11.9@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7",
  nodeBuild: "node:26.12.1-trixie-slim@sha256:94816674c62774da0d099a947bf4613b9e1972a2733abd0d0cd80e795f8411d0",
  resticVersion: "0.20.0",
  restic: "restic/restic:0.20.0@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a",
});

/**
 * Declarative snapshot config policy table mapping each allowlisted config name
 * to its scope ("operator" for CLI/env-targeted compose/env; "repo" for
 * repository-scoped files), exact canonical repository-relative path, maximum
 * permitted POSIX file mode (no setuid/setgid/sticky), and whether it is a
 * build input. `docker compose up -d --build` builds the app image from the
 * build inputs, so a restore never writes them: it only compares the
 * snapshot's copies with the checkout's.
 */
export const CONFIG_FILE_DESCRIPTORS = Object.freeze({
  compose: Object.freeze({
    name: "compose",
    scope: "operator",
    canonicalPath: null,
    maxMode: 0o644,
    buildInput: false,
  }),
  env: Object.freeze({
    name: "env",
    scope: "operator",
    canonicalPath: null,
    maxMode: 0o640,
    buildInput: false,
  }),
  caddyfile: Object.freeze({
    name: "caddyfile",
    scope: "repo",
    canonicalPath: "docker/Caddyfile",
    maxMode: 0o644,
    buildInput: false,
  }),
  dockerfile: Object.freeze({
    name: "dockerfile",
    scope: "repo",
    canonicalPath: "docker/production.Dockerfile",
    maxMode: 0o644,
    buildInput: true,
  }),
  wrangler: Object.freeze({
    name: "wrangler",
    scope: "repo",
    canonicalPath: "wrangler.jsonc",
    maxMode: 0o644,
    buildInput: true,
  }),
  package: Object.freeze({
    name: "package",
    scope: "repo",
    canonicalPath: "package.json",
    maxMode: 0o644,
    buildInput: true,
  }),
  lockfile: Object.freeze({
    name: "lockfile",
    scope: "repo",
    canonicalPath: "pnpm-lock.yaml",
    maxMode: 0o644,
    buildInput: true,
  }),
  buildScript: Object.freeze({
    name: "buildScript",
    scope: "repo",
    canonicalPath: "scripts/build.mjs",
    maxMode: 0o755,
    buildInput: true,
  }),
});

/** Allowlisted `manifest.config.files[].name` entries that backup/restore may manage. */
export const ALLOWED_CONFIG_FILE_NAMES = Object.freeze(Object.keys(CONFIG_FILE_DESCRIPTORS));

/** Only these config entries may ever resolve outside the repository root (via CLI/env targets). */
export const EXTERNAL_CONFIG_FILE_NAMES = Object.freeze(
  ALLOWED_CONFIG_FILE_NAMES.filter((name) => CONFIG_FILE_DESCRIPTORS[name].scope === "operator"),
);

/** Maximum permitted POSIX permission bits per allowlisted config entry (no setuid/setgid/sticky). */
export const CONFIG_FILE_MAX_MODES = Object.freeze(
  Object.fromEntries(
    ALLOWED_CONFIG_FILE_NAMES.map((name) => [name, CONFIG_FILE_DESCRIPTORS[name].maxMode]),
  ),
);

/** Returns the config file descriptor for an allowlisted name, or null. */
export function getConfigFileDescriptor(name) {
  if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(CONFIG_FILE_DESCRIPTORS, name)) {
    return null;
  }
  return CONFIG_FILE_DESCRIPTORS[name];
}

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const WORKER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
export const COMPOSE_PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
export const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
export const ISO_WEEK_PATTERN = /^(\d{4})-W(\d{2})$/;
export const NIGHTLY_ID_PATTERN = /^nightly-(\d{4}-\d{2}-\d{2})$/;
export const WEEKLY_ID_PATTERN = /^weekly-(\d{4}-W\d{2})$/;

const WEEKDAY_NAMES = Object.freeze([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);

const WEEKDAY_ALIASES = new Map([
  ["mon", 1],
  ["monday", 1],
  ["tue", 2],
  ["tues", 2],
  ["tuesday", 2],
  ["wed", 3],
  ["wednesday", 3],
  ["thu", 4],
  ["thur", 4],
  ["thurs", 4],
  ["thursday", 4],
  ["fri", 5],
  ["friday", 5],
  ["sat", 6],
  ["saturday", 6],
  ["sun", 7],
  ["sunday", 7],
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Builds a UTC date from calendar parts without the two-digit-year quirk. */
function utcCalendarDate(year, month, day) {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

/** Formats and validates a calendar date as YYYY-MM-DD. */
export function formatBackupDate(year, month, day) {
  if (![year, month, day].every((part) => Number.isInteger(part))) {
    throw new Error("Backup date parts must be integers.");
  }
  if (year < 1000 || year > 9999) {
    throw new Error(`Backup year ${String(year)} is out of range (1000-9999).`);
  }
  const date = utcCalendarDate(year, month, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid backup date ${String(year)}-${String(month)}-${String(day)}.`);
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** True when `value` is a real calendar date in YYYY-MM-DD form. */
export function isValidBackupDate(value) {
  if (typeof value !== "string") {
    return false;
  }
  try {
    parseBackupDate(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses a strict YYYY-MM-DD backup date. Calendar dates are timezone-free:
 * the backup date is the host-local calendar date at backup time (or the
 * CONFAB_BACKUP_DATE override), and all derived weekday/ISO-week values use
 * that calendar date directly.
 */
export function parseBackupDate(value, label = "backup date") {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}: expected a YYYY-MM-DD string.`);
  }
  const match = DATE_PATTERN.exec(value);
  if (match === null) {
    throw new Error(`Invalid ${label} ${JSON.stringify(value)}: expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  let date;
  try {
    date = formatBackupDate(year, month, day);
  } catch {
    throw new Error(`Invalid ${label} ${JSON.stringify(value)}: not a real calendar date.`);
  }
  return { date, year, month, day };
}

/** The host-local calendar date for an instant, used when no override is set. */
export function backupDateFromDate(now = new Date()) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error("backupDateFromDate requires a valid Date.");
  }
  return formatBackupDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/** ISO weekday for a backup date: Monday=1 .. Sunday=7. */
export function weekdayOfDate(date) {
  const parts = parseBackupDate(date);
  const day = utcCalendarDate(parts.year, parts.month, parts.day).getUTCDay();
  return day === 0 ? 7 : day;
}

/** Human-readable weekday name for an ISO weekday (1..7). */
export function weekdayName(weekday) {
  if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
    throw new Error(`Invalid ISO weekday ${String(weekday)}: expected 1-7.`);
  }
  return WEEKDAY_NAMES[weekday - 1];
}

/**
 * Parses the weekly promotion weekday from a name ("sunday", "sun"), an ISO
 * weekday number (1..7), or undefined/empty for the default Sunday.
 */
export function parsePromotionWeekday(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_WEEKLY_PROMOTION_WEEKDAY;
  }
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 1 && value <= 7) {
      return value;
    }
    throw new Error(`Invalid weekly promotion weekday ${String(value)}: expected 1-7 or a weekday name.`);
  }
  if (typeof value !== "string") {
    throw new Error("Invalid weekly promotion weekday: expected 1-7 or a weekday name.");
  }
  const normalized = value.trim().toLowerCase();
  const alias = WEEKDAY_ALIASES.get(normalized);
  if (alias !== undefined) {
    return alias;
  }
  if (/^[1-7]$/.test(normalized)) {
    return Number(normalized);
  }
  throw new Error(
    `Invalid weekly promotion weekday ${JSON.stringify(value)}: expected 1-7 or a weekday name (for example "sunday").`,
  );
}

/** Number of ISO weeks in an ISO week-year (52 or 53). */
export function isoWeeksInYear(year) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) {
    throw new Error(`Invalid ISO year ${String(year)}.`);
  }
  // December 28 is always in the last ISO week of its ISO year.
  return isoWeekOfDate(`${String(year).padStart(4, "0")}-12-28`).week;
}

/** True when `(year, week)` is a real ISO week (weeks 1..52 or 1..53). */
export function isValidIsoWeek(year, week) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) {
    return false;
  }
  if (!Number.isInteger(week) || week < 1) {
    return false;
  }
  try {
    return week <= isoWeeksInYear(year);
  } catch {
    return false;
  }
}

/** ISO week (ISO-8601 week-year and week number) for a backup calendar date. */
export function isoWeekOfDate(date) {
  const parts = parseBackupDate(date);
  const target = utcCalendarDate(parts.year, parts.month, parts.day);
  const isoDay = (target.getUTCDay() + 6) % 7; // Monday=0 .. Sunday=6
  target.setUTCDate(target.getUTCDate() - isoDay + 3); // Thursday of this ISO week
  const isoYear = target.getUTCFullYear();
  const jan4 = utcCalendarDate(isoYear, 1, 4);
  const jan4IsoDay = (jan4.getUTCDay() + 6) % 7;
  const weekOneMonday = utcCalendarDate(isoYear, 1, 4 - jan4IsoDay);
  const week = 1 + Math.round((target.getTime() - weekOneMonday.getTime()) / (7 * 86_400_000));
  return { year: isoYear, week, id: isoWeekIdFor(isoYear, week) };
}

/** Formats an ISO week id as YYYY-Www. */
export function isoWeekIdFor(year, week) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) {
    throw new Error(`Invalid ISO week year ${String(year)}.`);
  }
  if (!Number.isInteger(week) || week < 1 || week > 53) {
    throw new Error(`Invalid ISO week number ${String(week)}.`);
  }
  return `${String(year).padStart(4, "0")}-W${String(week).padStart(2, "0")}`;
}

function normalizeIsoWeek(isoWeek) {
  if (typeof isoWeek === "string") {
    const match = ISO_WEEK_PATTERN.exec(isoWeek);
    if (match === null) {
      throw new Error(`Invalid ISO week ${JSON.stringify(isoWeek)}: expected YYYY-Www.`);
    }
    const year = Number(match[1]);
    const week = Number(match[2]);
    if (!isValidIsoWeek(year, week)) {
      throw new Error(`Invalid ISO week ${JSON.stringify(isoWeek)}: week does not exist.`);
    }
    return { year, week, id: isoWeekIdFor(year, week) };
  }
  if (isPlainObject(isoWeek)) {
    const year = isoWeek.year;
    const week = isoWeek.week;
    if (!isValidIsoWeek(year, week)) {
      throw new Error(`Invalid ISO week ${JSON.stringify(isoWeek)}.`);
    }
    return { year, week, id: isoWeekIdFor(year, week) };
  }
  throw new Error(`Invalid ISO week ${JSON.stringify(isoWeek)}: expected YYYY-Www or { year, week }.`);
}

/** Nightly snapshot id for a backup date: nightly-YYYY-MM-DD. */
export function nightlySnapshotId(date) {
  const parts = parseBackupDate(date);
  return `nightly-${parts.date}`;
}

/** Weekly snapshot id for an ISO week: weekly-YYYY-Www. */
export function weeklySnapshotId(isoWeek) {
  return `weekly-${normalizeIsoWeek(isoWeek).id}`;
}

/** Weekly snapshot id that a backup taken on `date` would be promoted to. */
export function weeklySnapshotIdForDate(date) {
  return weeklySnapshotId(isoWeekOfDate(date));
}

/**
 * Parses a canonical snapshot id. Returns null for names that do not follow
 * the defined naming rules, including impossible dates or ISO weeks.
 */
export function parseSnapshotId(value) {
  if (typeof value !== "string") {
    return null;
  }
  const nightlyMatch = NIGHTLY_ID_PATTERN.exec(value);
  if (nightlyMatch !== null) {
    try {
      const parts = parseBackupDate(nightlyMatch[1]);
      return {
        kind: "nightly",
        id: value,
        date: parts.date,
        week: isoWeekOfDate(parts.date).id,
      };
    } catch {
      return null;
    }
  }
  const weeklyMatch = WEEKLY_ID_PATTERN.exec(value);
  if (weeklyMatch !== null) {
    try {
      const week = normalizeIsoWeek(weeklyMatch[1]);
      return { kind: "weekly", id: value, week: week.id };
    } catch {
      return null;
    }
  }
  return null;
}

/** Backup-root subdirectory for a snapshot kind. */
export function snapshotKindDirectory(kind) {
  if (!SNAPSHOT_KINDS.includes(kind)) {
    throw new Error(`Unknown snapshot kind ${JSON.stringify(kind)}.`);
  }
  return kind;
}

/** Backup-root-relative directory for a snapshot, using POSIX separators. */
export function snapshotRelativePath(kind, id) {
  snapshotKindDirectory(kind);
  const parsed = parseSnapshotId(id);
  if (parsed === null || parsed.kind !== kind) {
    throw new Error(`Snapshot id ${JSON.stringify(id)} is not a valid ${kind} snapshot.`);
  }
  return `${kind}/${id}`;
}

/** True when a backup date is the configured weekly promotion weekday. */
export function shouldPromoteToWeekly(date, promotionWeekday = DEFAULT_WEEKLY_PROMOTION_WEEKDAY) {
  const weekday = parsePromotionWeekday(promotionWeekday);
  return weekdayOfDate(date) === weekday;
}

/**
 * Plans snapshot ids for a backup run. `backupDate` defaults to the host-local
 * calendar date of `now`; inject `backupDate` for deterministic runs/tests.
 */
export function planBackup({ backupDate, now = new Date(), promotionWeekday } = {}) {
  const date =
    backupDate === undefined || backupDate === null || backupDate === ""
      ? backupDateFromDate(now)
      : parseBackupDate(backupDate).date;
  const weekday = weekdayOfDate(date);
  const week = isoWeekOfDate(date);
  const promotionDay = parsePromotionWeekday(promotionWeekday);
  const promoted = weekday === promotionDay;
  return {
    date,
    weekday,
    week: week.id,
    nightlyId: nightlySnapshotId(date),
    weeklyId: promoted ? weeklySnapshotId(week.id) : null,
    promoted,
  };
}

function normalizeRetentionEntries(input, kind) {
  const list = input === undefined || input === null ? [] : input;
  if (!Array.isArray(list)) {
    throw new Error(`${kind} snapshots must be an array of snapshot ids.`);
  }
  const entries = new Map();
  for (const raw of list) {
    const id = typeof raw === "string" ? raw : isPlainObject(raw) ? raw.id : undefined;
    const parsed = parseSnapshotId(id);
    if (parsed === null || parsed.kind !== kind) {
      throw new Error(`Invalid ${kind} snapshot id ${JSON.stringify(id)}.`);
    }
    if (entries.has(parsed.id)) {
      throw new Error(`Duplicate ${kind} snapshot id ${JSON.stringify(parsed.id)}.`);
    }
    entries.set(parsed.id, parsed);
  }
  return [...entries.values()];
}

function requirePositiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer; got ${JSON.stringify(value)}.`);
  }
  return value;
}

/**
 * Computes which nightly and weekly snapshots to keep and which to prune.
 *
 * - Nightly snapshots are ranked newest-first by backup date; the newest
 *   `keepNightly` (7) are kept.
 * - Weekly snapshots are ranked newest-first by ISO week; the newest
 *   `keepWeekly` (4) are kept.
 * - Ids in `protect` are always kept, even if outside the newest window.
 * - Invalid or unrecognized snapshot directories are never passed here and
 *   therefore never pruned.
 */
export function planRetention({
  nightly = [],
  weekly = [],
  keepNightly = DEFAULT_RETENTION.nightly,
  keepWeekly = DEFAULT_RETENTION.weekly,
  protect = [],
} = {}) {
  const nightlyLimit = requirePositiveInteger(keepNightly, "keepNightly");
  const weeklyLimit = requirePositiveInteger(keepWeekly, "keepWeekly");
  if (!Array.isArray(protect) || protect.some((id) => typeof id !== "string")) {
    throw new Error("protect must be an array of snapshot id strings.");
  }
  const protectedIds = new Set(protect);

  const nightlyEntries = normalizeRetentionEntries(nightly, "nightly").sort((left, right) =>
    right.date.localeCompare(left.date),
  );
  const weeklyEntries = normalizeRetentionEntries(weekly, "weekly").sort((left, right) =>
    right.week.localeCompare(left.week),
  );

  const keepNightlyIds = new Set(nightlyEntries.slice(0, nightlyLimit).map((entry) => entry.id));
  for (const entry of nightlyEntries) {
    if (protectedIds.has(entry.id)) {
      keepNightlyIds.add(entry.id);
    }
  }
  const keepWeeklyIds = new Set(weeklyEntries.slice(0, weeklyLimit).map((entry) => entry.id));
  for (const entry of weeklyEntries) {
    if (protectedIds.has(entry.id)) {
      keepWeeklyIds.add(entry.id);
    }
  }

  return {
    keepNightly: nightlyEntries.filter((entry) => keepNightlyIds.has(entry.id)).map((entry) => entry.id),
    // Prune oldest first so a partially failed prune frees the least recent data first.
    pruneNightly: nightlyEntries
      .filter((entry) => !keepNightlyIds.has(entry.id))
      .map((entry) => entry.id)
      .reverse(),
    keepWeekly: weeklyEntries.filter((entry) => keepWeeklyIds.has(entry.id)).map((entry) => entry.id),
    pruneWeekly: weeklyEntries
      .filter((entry) => !keepWeeklyIds.has(entry.id))
      .map((entry) => entry.id)
      .reverse(),
  };
}

/** Safe relative POSIX path for files recorded inside a snapshot. */
export function isSafeSnapshotRelativePath(value) {
  if (typeof value !== "string") {
    return false;
  }
  if (value.length === 0 || value.length > 1024) {
    return false;
  }
  if (value.includes("\0") || value.includes("\\")) {
    return false;
  }
  if (value.startsWith("/") || value.endsWith("/")) {
    return false;
  }
  if (/^[A-Za-z]:/.test(value)) {
    return false;
  }
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isSafeAbsoluteConfigPath(value) {
  if (typeof value !== "string" || value.length < 2 || value.length > 4096) {
    return false;
  }
  if (value.includes("\0") || !value.startsWith("/") || value.includes("\\")) {
    return false;
  }
  const segments = value.split("/");
  return segments.every((segment) => segment !== ".." && segment !== ".");
}

/** True when `value` is a safe Docker Compose project name (lowercase ASCII alphanumeric start, bounded length). */
export function isValidComposeProjectName(value) {
  return typeof value === "string" && COMPOSE_PROJECT_NAME_PATTERN.test(value);
}

/** True when `value` is a lowercase 64-character SHA-256 hex digest. */
export function isSha256Hex(value) {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

function isIsoUtcTimestamp(value) {
  if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

/**
 * Parses wrangler JSONC (comments and trailing commas allowed) into a value.
 * Handles `//` and block comments outside strings, string escapes, and
 * trailing commas before `}` or `]`.
 */
export function parseJsonc(text) {
  if (typeof text !== "string") {
    throw new Error("JSONC input must be a string.");
  }
  let stripped = "";
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      stripped += char;
      if (char === "\\") {
        if (index + 1 < text.length) {
          stripped += text[index + 1];
          index += 2;
          continue;
        }
      } else if (char === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      stripped += char;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n" && text[index] !== "\r") {
        index += 1;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      let closed = false;
      while (index < text.length) {
        if (text[index] === "*" && text[index + 1] === "/") {
          index += 2;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) {
        throw new Error("Unterminated block comment in JSONC.");
      }
      continue;
    }
    stripped += char;
    index += 1;
  }

  let cleaned = "";
  inString = false;
  for (index = 0; index < stripped.length; index += 1) {
    const char = stripped[index];
    if (inString) {
      cleaned += char;
      if (char === "\\") {
        cleaned += stripped[index + 1] ?? "";
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      cleaned += char;
      continue;
    }
    if (char === ",") {
      let lookahead = index + 1;
      while (lookahead < stripped.length && /\s/.test(stripped[lookahead])) {
        lookahead += 1;
      }
      if (stripped[lookahead] === "}" || stripped[lookahead] === "]") {
        continue;
      }
    }
    cleaned += char;
  }

  try {
    return JSON.parse(cleaned);
  } catch (error) {
    throw new Error(`Invalid JSONC: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Extracts the stable Worker name and state layout from a parsed wrangler
 * config. The Worker name and Durable Object class determine workerd's
 * `confab-Workspace/` directory; the local R2 binding determines `r2/`.
 * Changing either invalidates existing state, so restores verify both.
 */
export function extractWorkerStateLayout(wranglerConfig) {
  if (!isPlainObject(wranglerConfig)) {
    throw new Error("wrangler config must be a JSON object.");
  }
  const name = wranglerConfig.name;
  if (typeof name !== "string" || !WORKER_NAME_PATTERN.test(name)) {
    throw new Error(
      `wrangler config must declare a stable Worker name matching ${WORKER_NAME_PATTERN.source}.`,
    );
  }
  const exportsConfig = wranglerConfig.exports;
  if (!isPlainObject(exportsConfig)) {
    throw new Error("wrangler config must declare a durable-object export under `exports`.");
  }
  const durableObjects = Object.entries(exportsConfig).filter(
    ([, definition]) => isPlainObject(definition) && definition.type === "durable-object",
  );
  if (durableObjects.length !== 1) {
    throw new Error(
      `wrangler config must declare exactly one durable-object export; found ${durableObjects.length}.`,
    );
  }
  const [durableObjectClass, durableObjectDefinition] = durableObjects[0];
  if (!WORKER_NAME_PATTERN.test(durableObjectClass)) {
    throw new Error(
      `Durable Object export name ${JSON.stringify(durableObjectClass)} must match ${WORKER_NAME_PATTERN.source}.`,
    );
  }
  const storage = durableObjectDefinition.storage;
  if (storage !== "sqlite") {
    throw new Error(
      `Durable Object export ${durableObjectClass} must use sqlite storage; found ${JSON.stringify(storage)}.`,
    );
  }
  const buckets = wranglerConfig.r2_buckets;
  if (!Array.isArray(buckets) || buckets.length !== 1) {
    throw new Error(
      `wrangler config must declare exactly one local R2 bucket binding; found ${Array.isArray(buckets) ? buckets.length : "none"}.`,
    );
  }
  const bucket = buckets[0];
  if (
    !isPlainObject(bucket) ||
    typeof bucket.binding !== "string" ||
    bucket.binding.length === 0 ||
    typeof bucket.bucket_name !== "string" ||
    bucket.bucket_name.length === 0
  ) {
    throw new Error("wrangler config R2 bucket binding must declare `binding` and `bucket_name`.");
  }
  const assetsDirectory =
    isPlainObject(wranglerConfig.assets) && typeof wranglerConfig.assets.directory === "string"
      ? wranglerConfig.assets.directory
      : null;
  return {
    name,
    durableObjectClass,
    storage: "sqlite",
    sqliteDir: `${name}-${durableObjectClass}`,
    r2Binding: bucket.binding,
    r2Bucket: bucket.bucket_name,
    r2Dir: "r2",
    assetsDir: assetsDirectory,
  };
}

function collectObjectProblems(value, path, problems) {
  if (!isPlainObject(value)) {
    problems.push(`${path} must be an object.`);
    return null;
  }
  return value;
}

/** The version 1 `quiescence` record, and the quiesced capture's shared fields. */
function validateQuiescence(value, at, problems) {
  const quiescence = collectObjectProblems(value, at, problems);
  if (quiescence === null) {
    return;
  }
  if (quiescence.workerdStopped !== true) {
    problems.push(`${at}.workerdStopped must be true.`);
  }
  if (typeof quiescence.workerdWasRunning !== "boolean") {
    problems.push(`${at}.workerdWasRunning must be a boolean.`);
  }
  if (quiescence.stopExitCode !== 0) {
    problems.push(`${at}.stopExitCode must be 0 (graceful SIGTERM stop).`);
  }
  if (!Number.isFinite(quiescence.stopDurationMs) || quiescence.stopDurationMs < 0) {
    problems.push(`${at}.stopDurationMs must be a non-negative number.`);
  }
  if (quiescence.sqliteWalFiles !== 0 || quiescence.sqliteShmFiles !== 0) {
    problems.push(`${at} must report zero remaining SQLite WAL and SHM files.`);
  }
}

const QUIESCED_CAPTURE_KEYS = Object.freeze([
  "mode", "workerdWasRunning", "workerdStopped", "stopExitCode", "stopDurationMs", "maintenanceWindowMs", "sqliteWalFiles", "sqliteShmFiles",
]);
const ONLINE_CAPTURE_KEYS = Object.freeze([
  "mode", "contractVersion", "r2DeleteGraceSeconds", "liveGraceSecondsAfterCopy", "sqliteSnapshotStartedAt", "r2CopyFinishedAt",
  "copyElapsedMs", "budgetSeconds", "sqliteFiles", "objects", "sqliteWalFiles", "sqliteShmFiles",
]);
const ONLINE_OBJECT_KEYS = Object.freeze(["required", "requiredMissingLegacy", "optionalCopied", "optionalMissing"]);

function exactKeyProblems(value, allowed, at, problems) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      problems.push(`${at} has the field ${JSON.stringify(key)}, which this capture mode does not record.`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) {
      problems.push(`${at} is missing ${JSON.stringify(key)}.`);
    }
  }
}

const isNonNegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

/**
 * The version 2 `capture` union. A quiesced capture records a stop; an online
 * capture records the contract it read, the grace in force, and the time the
 * file copy took, and must keep that time under the budget and under every
 * grace reading, so a manifest that claims an online snapshot the copy could
 * not have protected is refused. Each form has exactly its own fields, which
 * makes an online snapshot that claims a stop, or the reverse, impossible to write.
 */
function validateCapture(value, problems) {
  const capture = collectObjectProblems(value, "capture", problems);
  if (capture === null) {
    return;
  }
  if (capture.mode === "quiesced") {
    exactKeyProblems(capture, QUIESCED_CAPTURE_KEYS, "capture", problems);
    validateQuiescence(capture, "capture", problems);
    if (!isNonNegativeInteger(capture.maintenanceWindowMs)) {
      problems.push("capture.maintenanceWindowMs must be a non-negative integer.");
    }
    return;
  }
  if (capture.mode !== "online") {
    problems.push('capture.mode must be "quiesced" or "online".');
    return;
  }
  exactKeyProblems(capture, ONLINE_CAPTURE_KEYS, "capture", problems);
  if (!KNOWN_CONTRACT_VERSIONS.includes(capture.contractVersion)) {
    problems.push(`capture.contractVersion must be one of ${KNOWN_CONTRACT_VERSIONS.join(", ")}.`);
  }
  for (const field of ["r2DeleteGraceSeconds", "liveGraceSecondsAfterCopy", "budgetSeconds"]) {
    if (!isPositiveInteger(capture[field])) {
      problems.push(`capture.${field} must be a positive integer.`);
    }
  }
  for (const field of ["sqliteSnapshotStartedAt", "r2CopyFinishedAt"]) {
    if (!isIsoUtcTimestamp(capture[field])) {
      problems.push(`capture.${field} must be an ISO-8601 UTC timestamp.`);
    }
  }
  if (!isNonNegativeInteger(capture.copyElapsedMs)) {
    problems.push("capture.copyElapsedMs must be a non-negative integer.");
  } else {
    const limits = [capture.budgetSeconds, capture.r2DeleteGraceSeconds, capture.liveGraceSecondsAfterCopy];
    if (limits.every(isPositiveInteger)) {
      if (capture.copyElapsedMs > capture.budgetSeconds * 1000) {
        problems.push("capture.copyElapsedMs is longer than capture.budgetSeconds: the copy outlasted its budget.");
      }
      if (capture.copyElapsedMs >= Math.min(capture.r2DeleteGraceSeconds, capture.liveGraceSecondsAfterCopy) * 1000) {
        problems.push("capture.copyElapsedMs is not shorter than the R2 delete grace: a stored file may have been deleted during the copy.");
      }
    }
  }
  if (Array.isArray(capture.sqliteFiles) && capture.sqliteFiles.length > 0) {
    for (const [index, file] of capture.sqliteFiles.entries()) {
      if (!isPlainObject(file) || typeof file.path !== "string" || file.integrityCheck !== "ok" || Object.keys(file).length !== 2) {
        problems.push(`capture.sqliteFiles[${index}] must be {path, integrityCheck: "ok"}.`);
      }
    }
  } else {
    problems.push("capture.sqliteFiles must list every SQLite database in the snapshot.");
  }
  if (isPlainObject(capture.objects)) {
    exactKeyProblems(capture.objects, ONLINE_OBJECT_KEYS, "capture.objects", problems);
    for (const key of ONLINE_OBJECT_KEYS) {
      if (!isNonNegativeInteger(capture.objects[key])) {
        problems.push(`capture.objects.${key} must be a non-negative integer.`);
      }
    }
  } else {
    problems.push("capture.objects must be an object.");
  }
  if (capture.sqliteWalFiles !== 0 || capture.sqliteShmFiles !== 0) {
    problems.push("capture must report zero SQLite WAL and SHM files.");
  }
}

/** What validateManifest would refuse in a version 2 `capture`, so an online capture is judged before its manifest is written. */
export function captureProblems(capture) {
  const problems = [];
  validateCapture(capture, problems);
  return problems;
}

function validateDataSection(data, worker, problems) {
  const section = collectObjectProblems(data, "data", problems);
  if (section === null) {
    return;
  }
  if (section.path !== DATA_DIR_NAME) {
    problems.push(`data.path must be ${JSON.stringify(DATA_DIR_NAME)}.`);
  }
  if (!Array.isArray(section.topLevel) || section.topLevel.length === 0) {
    problems.push("data.topLevel must be a non-empty array of directory names.");
  } else {
    for (const entry of section.topLevel) {
      if (typeof entry !== "string" || entry.length === 0 || entry.includes("/") || entry.includes("\\")) {
        problems.push(`data.topLevel contains an invalid entry ${JSON.stringify(entry)}.`);
      }
    }
    if (worker !== null) {
      for (const required of [worker.sqliteDir, worker.r2Dir]) {
        if (!section.topLevel.includes(required)) {
          problems.push(`data.topLevel must include ${JSON.stringify(required)}.`);
        }
      }
    }
  }
  if (!Array.isArray(section.files)) {
    problems.push("data.files must be an array.");
    return;
  }
  const seen = new Set();
  let totalBytes = 0;
  let sqliteFiles = 0;
  let r2Files = 0;
  for (const [index, file] of section.files.entries()) {
    const entry = collectObjectProblems(file, `data.files[${index}]`, problems);
    if (entry === null) {
      continue;
    }
    if (!isSafeSnapshotRelativePath(entry.path)) {
      problems.push(`data.files[${index}].path is not a safe snapshot-relative path.`);
      continue;
    }
    if (seen.has(entry.path)) {
      problems.push(`data.files contains duplicate path ${JSON.stringify(entry.path)}.`);
    }
    seen.add(entry.path);
    if (!Number.isInteger(entry.size) || entry.size < 0) {
      problems.push(`data.files[${index}].size must be a non-negative integer.`);
    } else {
      totalBytes += entry.size;
    }
    if (!isSha256Hex(entry.sha256)) {
      problems.push(`data.files[${index}].sha256 must be a lowercase SHA-256 hex digest.`);
    }
    if (/\.sqlite-(?:wal|shm)$/.test(entry.path)) {
      problems.push(
        `data.files includes ${JSON.stringify(entry.path)}: snapshot is not quiesced (SQLite WAL/SHM must not remain).`,
      );
    }
    if (worker !== null && entry.path.startsWith(`${worker.sqliteDir}/`) && entry.path.endsWith(".sqlite")) {
      sqliteFiles += 1;
    }
    if (worker !== null && entry.path.startsWith(`${worker.r2Dir}/`)) {
      r2Files += 1;
    }
  }
  if (!Number.isInteger(section.fileCount) || section.fileCount !== section.files.length) {
    problems.push("data.fileCount must equal data.files.length.");
  }
  if (!Number.isInteger(section.totalBytes) || section.totalBytes !== totalBytes) {
    problems.push("data.totalBytes must equal the sum of data.files sizes.");
  }
  if (worker !== null) {
    if (sqliteFiles === 0) {
      problems.push(`data.files must include at least one SQLite database under ${worker.sqliteDir}/.`);
    }
    if (r2Files === 0) {
      problems.push(`data.files must include local R2 files under ${worker.r2Dir}/.`);
    }
  }
}

/**
 * An online snapshot lists the databases it checked. Every SQLite database in
 * its data must be one of them, and every one it lists must be in the data, so
 * a database that was copied without a check, or checked and left out, is refused.
 */
function validateOnlineCaptureCoversData(m, problems) {
  if (m.schemaVersion !== 2 || !isPlainObject(m.capture) || m.capture.mode !== "online") {
    return;
  }
  if (!isPlainObject(m.data) || !Array.isArray(m.data.files) || !Array.isArray(m.capture.sqliteFiles)) {
    return;
  }
  const inData = new Set(m.data.files.filter((file) => isPlainObject(file) && /\.sqlite$/.test(String(file.path))).map((file) => file.path));
  const checked = new Set(m.capture.sqliteFiles.filter(isPlainObject).map((file) => file.path));
  for (const file of inData) {
    if (!checked.has(file)) {
      problems.push(`data.files holds the database ${JSON.stringify(file)}, which capture.sqliteFiles does not list as checked.`);
    }
  }
  for (const file of checked) {
    if (!inData.has(file)) {
      problems.push(`capture.sqliteFiles lists ${JSON.stringify(file)}, which data.files does not hold.`);
    }
  }
}

/**
 * Validates an octal mode string for an allowlisted config entry. Rejects
 * setuid, setgid, and sticky bits (`mode & 0o7000 !== 0`) and any permission
 * bits above the entry's safe ceiling.
 */
export function validateConfigFileMode(name, modeString) {
  const problems = [];
  const descriptor = getConfigFileDescriptor(name);
  if (descriptor === null) {
    problems.push(`unknown config file name ${JSON.stringify(name)} is not in the allowlist.`);
  }
  if (typeof modeString !== "string" || !/^[0-7]{3,4}$/.test(modeString)) {
    problems.push(`must be a 3- or 4-digit octal permission string such as "0640" or "0644".`);
    return { ok: false, mode: null, problems };
  }
  const parsed = Number.parseInt(modeString, 8);
  if ((parsed & 0o7000) !== 0) {
    problems.push(
      `mode ${JSON.stringify(modeString)} sets forbidden setuid/setgid/sticky special permission bits.`,
    );
  }
  if (descriptor !== null) {
    const ceiling = descriptor.maxMode;
    if (((parsed & 0o777) & ~ceiling) !== 0) {
      problems.push(
        `mode ${JSON.stringify(modeString)} exceeds maximum allowed permission ceiling 0${ceiling.toString(8)} for ${JSON.stringify(name)}.`,
      );
    }
  }
  return { ok: problems.length === 0, mode: problems.length === 0 ? parsed : null, problems };
}

/** Masks a host file mode down to the safe non-special ceiling for an allowlisted config entry. */
export function clampConfigFileMode(name, rawMode) {
  const descriptor = getConfigFileDescriptor(name);
  if (descriptor === null) {
    throw new Error(`Unknown config file name ${JSON.stringify(name)}.`);
  }
  if (!Number.isInteger(rawMode) || rawMode < 0) {
    throw new Error(`Invalid file mode ${JSON.stringify(rawMode)}.`);
  }
  return (rawMode & 0o777) & descriptor.maxMode;
}

function validateConfigSection(config, problems) {
  const section = collectObjectProblems(config, "config", problems);
  if (section === null) {
    return;
  }
  if (!Array.isArray(section.excludedVolumes)) {
    problems.push("config.excludedVolumes must be an array of volume names.");
  }
  const rendered = collectObjectProblems(section.renderedCompose, "config.renderedCompose", problems);
  const storages = new Set();
  if (rendered !== null) {
    if (!isSafeSnapshotRelativePath(rendered.storage) || !rendered.storage.startsWith(`${CONFIG_DIR_NAME}/`)) {
      problems.push("config.renderedCompose.storage must be a safe path under config/.");
    } else {
      storages.add(rendered.storage);
    }
    if (!Number.isInteger(rendered.size) || rendered.size < 0) {
      problems.push("config.renderedCompose.size must be a non-negative integer.");
    }
    if (!isSha256Hex(rendered.sha256)) {
      problems.push("config.renderedCompose.sha256 must be a lowercase SHA-256 hex digest.");
    }
  }
  if (!Array.isArray(section.files) || section.files.length === 0) {
    problems.push("config.files must be a non-empty array.");
    return;
  }
  const names = new Set();
  for (const [index, file] of section.files.entries()) {
    const entry = collectObjectProblems(file, `config.files[${index}]`, problems);
    if (entry === null) {
      continue;
    }
    const descriptor = getConfigFileDescriptor(entry.name);
    const isAllowlistedName = descriptor !== null;
    if (typeof entry.name !== "string" || entry.name.length === 0) {
      problems.push(`config.files[${index}].name must be a non-empty string.`);
    } else if (!isAllowlistedName) {
      problems.push(
        `config.files[${index}].name ${JSON.stringify(entry.name)} is not in the allowed deployment config allowlist (${ALLOWED_CONFIG_FILE_NAMES.join(", ")}).`,
      );
    } else if (names.has(entry.name)) {
      problems.push(`config.files contains duplicate name ${JSON.stringify(entry.name)}.`);
    } else {
      names.add(entry.name);
    }
    if (typeof entry.originalPath !== "string" || entry.originalPath.length === 0) {
      problems.push(`config.files[${index}].originalPath must be a non-empty string.`);
    }
    if (entry.scope === "repo") {
      if (!isSafeSnapshotRelativePath(entry.originalPath)) {
        problems.push(`config.files[${index}].originalPath must be a safe repo-relative path for scope "repo".`);
      } else if (descriptor !== null && descriptor.scope === "repo" && entry.originalPath !== descriptor.canonicalPath) {
        problems.push(
          `config.files[${index}] (${JSON.stringify(entry.name)}) originalPath ${JSON.stringify(entry.originalPath)} must match canonical repository path ${JSON.stringify(descriptor.canonicalPath)}.`,
        );
      }
    } else if (entry.scope === "external") {
      if (descriptor !== null && descriptor.scope !== "operator") {
        problems.push(
          `config.files[${index}] (${JSON.stringify(entry.name)}) must not use scope "external"; only ${EXTERNAL_CONFIG_FILE_NAMES.join(" and ")} may resolve outside the repository root.`,
        );
      }
      if (!isSafeAbsoluteConfigPath(entry.originalPath)) {
        problems.push(`config.files[${index}].originalPath must be a safe absolute path for scope "external".`);
      }
    } else {
      problems.push(`config.files[${index}].scope must be "repo" or "external".`);
    }
    if (!isSafeSnapshotRelativePath(entry.storage) || !entry.storage.startsWith(`${CONFIG_DIR_NAME}/`)) {
      problems.push(`config.files[${index}].storage must be a safe path under config/.`);
    } else if (storages.has(entry.storage)) {
      problems.push(`config.files contains duplicate storage path ${JSON.stringify(entry.storage)}.`);
    } else {
      storages.add(entry.storage);
    }
    if (!Number.isInteger(entry.size) || entry.size < 0) {
      problems.push(`config.files[${index}].size must be a non-negative integer.`);
    }
    if (!isSha256Hex(entry.sha256)) {
      problems.push(`config.files[${index}].sha256 must be a lowercase SHA-256 hex digest.`);
    }
    if (isAllowlistedName) {
      const modeCheck = validateConfigFileMode(entry.name, entry.mode);
      for (const problem of modeCheck.problems) {
        problems.push(`config.files[${index}].mode ${problem}`);
      }
    } else if (typeof entry.mode !== "string" || !/^[0-7]{3,4}$/.test(entry.mode)) {
      problems.push(`config.files[${index}].mode must be a 3- or 4-digit octal permission string such as "0644".`);
    } else if ((Number.parseInt(entry.mode, 8) & 0o7000) !== 0) {
      problems.push(
        `config.files[${index}].mode ${JSON.stringify(entry.mode)} sets forbidden setuid/setgid/sticky special permission bits.`,
      );
    }
  }
  for (const required of ["compose", "env"]) {
    if (!names.has(required)) {
      problems.push(`config.files must include the ${JSON.stringify(required)} deployment configuration file.`);
    }
  }
}

/**
 * Validates a snapshot manifest shape and internal consistency. Returns every
 * problem found so operators see all issues at once. Used before retention
 * counts a snapshot as valid and before restore touches any live state.
 */
/**
 * Characters no manifest string may hold: C0 controls (tab and newline
 * included), DEL, C1 controls, line and paragraph separators, and unpaired
 * surrogates. A backup writes paths, branch names and package.json values as
 * it finds them, so everything else is kept, and printed through `printable`.
 */
const REFUSED_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;

/** Whether `text` holds a character no manifest string may hold (REFUSED_CHARACTERS). */
export function hasRefusedCharacters(text) {
  return REFUSED_CHARACTERS.test(text);
}

/**
 * The refused characters, and those that hide or reorder text: soft hyphen,
 * the Unicode format and bidirectional controls, and the byte order mark.
 */
const UNPRINTABLE_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u206f\ufeff\ufff9-\ufffb]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;

/** `character` as a JavaScript escape: `\u200d`, or `\u{1f469}` past the Basic Multilingual Plane. */
export function escapeCharacter(character) {
  const hex = character.codePointAt(0).toString(16);
  return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
}

/** `text` with every character in UNPRINTABLE_CHARACTERS written as its escape, so it prints as what it holds. */
export function printable(text) {
  return String(text).replace(UNPRINTABLE_CHARACTERS, escapeCharacter);
}

const MANIFEST_STRING_MAX = 4096;
const MAX_REFUSED_CHARACTER_PROBLEMS = 5;

/**
 * Every key and string in the manifest, at any depth: none may hold a refused
 * character or pass MANIFEST_STRING_MAX. A manifest from a repository is
 * hostile, and parts of it are printed.
 */
function refusedCharacterProblems(manifest) {
  const problems = [];
  const visit = (value, at) => {
    if (problems.length >= MAX_REFUSED_CHARACTER_PROBLEMS) {
      return;
    }
    if (typeof value === "string") {
      if (REFUSED_CHARACTERS.test(value)) {
        problems.push(`${at} holds a control character.`);
      } else if (value.length > MANIFEST_STRING_MAX) {
        problems.push(`${at} is longer than ${MANIFEST_STRING_MAX} characters.`);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${at}[${index}]`));
      return;
    }
    if (isPlainObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (REFUSED_CHARACTERS.test(key) || key.length > 128) {
          problems.push(`${at} has a key with a control character, or longer than 128 characters.`);
          continue;
        }
        visit(item, `${at}.${key}`);
      }
    }
  };
  visit(manifest, "manifest");
  return problems;
}

const MANIFEST_PATTERNS = {
  toolName: /^[a-z][a-z0-9-]{0,63}$/,
  version: /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/,
  composeName: /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/,
  envName: /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
  imageRef: /^[A-Za-z0-9][A-Za-z0-9_.\/:@+-]{0,511}$/,
  imageId: /^sha256:[0-9a-f]{64}$/,
  labelKey: /^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,127}$/,
  gitCommit: /^[0-9a-f]{7,64}$/,
  // Any string: the backup copies these from Docker, the Dockerfile or package.json as it finds them.
  text: /^/,
};

/**
 * The manifest strings restore, the drill and --list print or pass to Docker.
 * A string every released backup wrote in one shape is held to that shape;
 * one it copied from the host (text) only has to be a string. Every string is
 * still covered by refusedCharacterProblems.
 */
function manifestShapeProblems(m) {
  const problems = [];
  const check = (value, pattern, at, { optional = false, nullable = false } = {}) => {
    if ((optional && value === undefined) || (nullable && value === null)) {
      return;
    }
    if (typeof value !== "string" || !pattern.test(value)) {
      problems.push(`${at} does not have the expected form.`);
    }
  };
  const P = MANIFEST_PATTERNS;
  if (isPlainObject(m.tool)) {
    check(m.tool.name, P.toolName, "manifest.tool.name");
    check(m.tool.version, P.version, "manifest.tool.version", { optional: true });
  }
  const deployment = isPlainObject(m.deployment) ? m.deployment : {};
  if (Array.isArray(deployment.services)) {
    deployment.services.forEach((service, index) => check(service, P.composeName, `deployment.services[${index}]`));
  }
  if (isPlainObject(deployment.dataMount) && deployment.dataMount.type === "volume") {
    check(deployment.dataMount.name, P.composeName, "deployment.dataMount.name");
    check(deployment.dataMount.source, P.composeName, "deployment.dataMount.source");
  }
  if (Array.isArray(deployment.excludedVolumes)) {
    deployment.excludedVolumes.forEach((volume, index) =>
      check(isPlainObject(volume) ? volume.name : undefined, P.composeName, `deployment.excludedVolumes[${index}].name`),
    );
  }
  if (isPlainObject(deployment.composeEnv)) {
    for (const key of Object.keys(deployment.composeEnv)) {
      if (!P.envName.test(key)) {
        problems.push("deployment.composeEnv has a key that is not an environment variable name.");
      }
    }
  }
  const image = isPlainObject(m.image) ? m.image : {};
  if (isPlainObject(image.app)) {
    check(image.app.ref, P.imageRef, "image.app.ref");
    check(image.app.created, P.text, "image.app.created", { optional: true, nullable: true });
    if (image.app.labels !== undefined) {
      if (!isPlainObject(image.app.labels)) {
        problems.push("image.app.labels must be an object.");
      } else {
        for (const [key, value] of Object.entries(image.app.labels)) {
          if (!P.labelKey.test(key)) {
            problems.push("image.app.labels has a key that is not a label name.");
          }
          check(value, P.text, "an image.app.labels value");
        }
      }
    }
  }
  if (isPlainObject(image.pinned)) {
    check(image.pinned.workerd, P.text, "image.pinned.workerd");
    check(image.pinned.caddy, P.version, "image.pinned.caddy");
    check(image.pinned.caddyImage, P.imageRef, "image.pinned.caddyImage", { optional: true, nullable: true });
    for (const field of ["workerdImage", "nodeBuildImage"]) {
      check(image.pinned[field], P.text, `image.pinned.${field}`, { optional: true, nullable: true });
    }
  }
  for (const field of ["workerdBase", "caddy"]) {
    const base = image[field];
    if (base === undefined || base === null) {
      continue;
    }
    if (!isPlainObject(base)) {
      problems.push(`image.${field} must be an object or null.`);
      continue;
    }
    check(base.ref, P.imageRef, `image.${field}.ref`);
    check(base.id, P.imageId, `image.${field}.id`, { nullable: true });
    if (base.repoDigests !== undefined) {
      if (!Array.isArray(base.repoDigests)) {
        problems.push(`image.${field}.repoDigests must be an array.`);
      } else {
        base.repoDigests.forEach((digest, index) => check(digest, P.imageRef, `image.${field}.repoDigests[${index}]`));
      }
    }
  }
  if (image.git !== undefined && image.git !== null) {
    if (!isPlainObject(image.git)) {
      problems.push("image.git must be an object or null.");
    } else {
      check(image.git.commit, P.gitCommit, "image.git.commit");
      if (image.git.dirty !== null && typeof image.git.dirty !== "boolean") {
        problems.push("image.git.dirty must be a boolean or null.");
      }
      if (image.git.branch !== null && typeof image.git.branch !== "string") {
        problems.push("image.git.branch must be a string or null.");
      }
    }
  }
  check(image.packageVersion, P.text, "image.packageVersion", { optional: true, nullable: true });
  return problems;
}

export function validateManifest(manifest, expected = {}) {
  const problems = [];
  if (!isPlainObject(manifest)) {
    return { ok: false, problems: ["manifest must be a JSON object."] };
  }
  const m = manifest;
  const refused = refusedCharacterProblems(m);
  if (refused.length > 0) {
    // Nothing else is checked: later problems quote manifest values.
    return { ok: false, problems: refused.map(printable) };
  }
  problems.push(...manifestShapeProblems(m));
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(m.schemaVersion)) {
    problems.push(
      `manifest.schemaVersion must be ${SUPPORTED_SCHEMA_VERSIONS.join(" or ")}; found ${JSON.stringify(m.schemaVersion)}.`,
    );
  }
  if (m.complete !== true) {
    problems.push("manifest.complete must be true; incomplete snapshots are never used or pruned.");
  }
  if (!SNAPSHOT_KINDS.includes(m.kind)) {
    problems.push(`manifest.kind must be one of ${SNAPSHOT_KINDS.join(", ")}.`);
  }
  const idInfo = parseSnapshotId(m.id);
  if (idInfo === null) {
    problems.push(`manifest.id ${JSON.stringify(m.id)} is not a valid snapshot id.`);
  } else if (m.kind !== undefined && idInfo.kind !== m.kind) {
    problems.push(`manifest.id ${JSON.stringify(m.id)} does not match kind ${JSON.stringify(m.kind)}.`);
  }
  if (expected.kind !== undefined && m.kind !== expected.kind) {
    problems.push(`manifest.kind is ${JSON.stringify(m.kind)}; expected ${JSON.stringify(expected.kind)}.`);
  }
  if (expected.id !== undefined && m.id !== expected.id) {
    problems.push(`manifest.id is ${JSON.stringify(m.id)}; expected ${JSON.stringify(expected.id)}.`);
  }

  const backupDate = isValidBackupDate(m.backupDate) ? m.backupDate : null;
  if (backupDate === null) {
    problems.push("manifest.backupDate must be a real YYYY-MM-DD calendar date.");
  } else {
    if (idInfo !== null && idInfo.kind === "nightly" && idInfo.date !== backupDate) {
      problems.push("manifest.backupDate must match the nightly snapshot id date.");
    }
    if (m.weekday !== weekdayOfDate(backupDate)) {
      problems.push("manifest.weekday must equal the ISO weekday of manifest.backupDate.");
    }
    const week = isoWeekOfDate(backupDate).id;
    if (m.week !== week) {
      problems.push(`manifest.week must equal the ISO week of manifest.backupDate (${week}).`);
    }
    if (idInfo !== null && idInfo.kind === "weekly" && idInfo.week !== week) {
      problems.push("manifest.week must match the weekly snapshot id week.");
    }
  }
  if (!isIsoUtcTimestamp(m.createdAt)) {
    problems.push("manifest.createdAt must be an ISO-8601 UTC timestamp.");
  }
  if (!isPlainObject(m.tool) || typeof m.tool.name !== "string" || m.tool.name.length === 0) {
    problems.push("manifest.tool must record the backup tool name.");
  }
  if (m.kind === "nightly") {
    if (m.promotedFrom !== null || m.promotedAt !== null) {
      problems.push("nightly manifests must set promotedFrom and promotedAt to null.");
    }
  } else if (m.kind === "weekly") {
    if (backupDate !== null && m.promotedFrom !== nightlySnapshotId(backupDate)) {
      problems.push("weekly manifest.promotedFrom must reference the nightly snapshot for backupDate.");
    }
    if (!isIsoUtcTimestamp(m.promotedAt)) {
      problems.push("weekly manifest.promotedAt must be an ISO-8601 UTC timestamp.");
    }
  }

  let worker = null;
  const workerSection = collectObjectProblems(m.worker, "worker", problems);
  if (workerSection !== null) {
    const workerProblemsBefore = problems.length;
    try {
      worker = extractWorkerStateLayout({
        name: workerSection.name,
        exports: {
          [workerSection.durableObjectClass]: { type: "durable-object", storage: workerSection.storage },
        },
        r2_buckets: [{ binding: workerSection.r2Binding, bucket_name: workerSection.r2Bucket }],
        assets: workerSection.assetsDir === null ? undefined : { directory: workerSection.assetsDir },
      });
    } catch (error) {
      problems.push(
        `worker layout is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (worker !== null) {
      if (workerSection.sqliteDir !== worker.sqliteDir) {
        problems.push(`worker.sqliteDir must be ${JSON.stringify(worker.sqliteDir)}.`);
      }
      if (workerSection.r2Dir !== worker.r2Dir) {
        problems.push(`worker.r2Dir must be ${JSON.stringify(worker.r2Dir)}.`);
      }
    }
    if (problems.length === workerProblemsBefore && worker === null) {
      problems.push("worker layout could not be derived from manifest.worker.");
    }
  }

  const deployment = collectObjectProblems(m.deployment, "deployment", problems);
  if (deployment !== null) {
    if (!isValidComposeProjectName(deployment.projectName)) {
      problems.push(
        `deployment.projectName ${JSON.stringify(deployment.projectName)} must match Docker Compose's safe project-name pattern (${COMPOSE_PROJECT_NAME_PATTERN.source}).`,
      );
    }
    for (const field of ["composeFile", "envFile"]) {
      if (typeof deployment[field] !== "string" || deployment[field].length === 0) {
        problems.push(`deployment.${field} must be a non-empty string.`);
      }
    }
    if (!Array.isArray(deployment.services) || deployment.services.length === 0) {
      problems.push("deployment.services must be a non-empty array of service names.");
    }
    const dataMount = collectObjectProblems(deployment.dataMount, "deployment.dataMount", problems);
    if (dataMount !== null) {
      if (dataMount.type !== "volume" && dataMount.type !== "bind") {
        problems.push('deployment.dataMount.type must be "volume" or "bind".');
      }
      if (dataMount.target !== "/data") {
        problems.push('deployment.dataMount.target must be "/data".');
      }
      if (typeof dataMount.source !== "string" || dataMount.source.length === 0) {
        problems.push("deployment.dataMount.source must be a non-empty string.");
      }
      if (dataMount.type === "volume" && (typeof dataMount.name !== "string" || dataMount.name.length === 0)) {
        problems.push("deployment.dataMount.name is required for volume mounts.");
      }
    }
    if (!Array.isArray(deployment.excludedVolumes)) {
      problems.push("deployment.excludedVolumes must be an array.");
    }
    if (deployment.composeEnv !== undefined && !isPlainObject(deployment.composeEnv)) {
      problems.push("deployment.composeEnv must be an object when present.");
    }
  }

  const image = collectObjectProblems(m.image, "image", problems);
  if (image !== null) {
    const app = collectObjectProblems(image.app, "image.app", problems);
    if (app !== null) {
      if (typeof app.ref !== "string" || app.ref.length === 0) {
        problems.push("image.app.ref must be the image reference used by Compose.");
      }
      if (typeof app.id !== "string" || !/^sha256:[0-9a-f]{64}$/.test(app.id)) {
        problems.push("image.app.id must be the Docker sha256 image id.");
      }
    }
    const pinned = collectObjectProblems(image.pinned, "image.pinned", problems);
    if (pinned !== null) {
      for (const field of ["workerd", "caddy"]) {
        if (typeof pinned[field] !== "string" || pinned[field].length === 0) {
          problems.push(`image.pinned.${field} must record the pinned version.`);
        }
      }
      for (const field of ["workerdImage", "caddyImage", "nodeBuildImage"]) {
        if (pinned[field] !== undefined && (typeof pinned[field] !== "string" || pinned[field].length === 0)) {
          problems.push(`image.pinned.${field} must be a non-empty string when present.`);
        }
      }
    }
  }

  // Version 1 records `quiescence`; version 2 records `capture`. Neither carries the other.
  if (m.schemaVersion === 1) {
    if (m.capture !== undefined) {
      problems.push("a version 1 manifest must not have capture.");
    }
    validateQuiescence(m.quiescence, "quiescence", problems);
  } else if (m.schemaVersion === 2) {
    if (m.quiescence !== undefined) {
      problems.push("a version 2 manifest must not have quiescence; it records capture.");
    }
    validateCapture(m.capture, problems);
  }

  validateDataSection(m.data, worker, problems);
  validateOnlineCaptureCoversData(m, problems);
  validateConfigSection(m.config, problems);

  // ---- Validate retention ----
  if (m.retention !== undefined) {
    const retention = collectObjectProblems(m.retention, "retention", problems);
    if (retention !== null) {
      if (!Number.isInteger(retention.keepNightly) || retention.keepNightly < 1) {
        problems.push("retention.keepNightly must be a positive integer.");
      }
      if (!Number.isInteger(retention.keepWeekly) || retention.keepWeekly < 1) {
        problems.push("retention.keepWeekly must be a positive integer.");
      }
      if (
        !Number.isInteger(retention.weeklyPromotionWeekday) ||
        retention.weeklyPromotionWeekday < 1 ||
        retention.weeklyPromotionWeekday > 7
      ) {
        problems.push("retention.weeklyPromotionWeekday must be 1-7 (ISO weekday).");
      }
    }
  }

  return { ok: problems.length === 0, problems: problems.map(printable) };
}

/**
 * Produces the weekly manifest promoted from a committed nightly manifest. The
 * data and config are byte-identical (the script hard-links or copies them);
 * only identity/promotion metadata changes. The input manifest is not mutated.
 */
export function promoteManifestToWeekly(nightlyManifest, { promotedAt } = {}) {
  const validation = validateManifest(nightlyManifest, { kind: "nightly" });
  if (!validation.ok) {
    throw new Error(`Cannot promote invalid nightly manifest: ${validation.problems.join(" ")}`);
  }
  const timestamp = promotedAt ?? new Date().toISOString();
  if (!isIsoUtcTimestamp(timestamp)) {
    throw new Error("promotedAt must be an ISO-8601 UTC timestamp.");
  }
  const weekly = JSON.parse(JSON.stringify(nightlyManifest));
  weekly.kind = "weekly";
  weekly.id = weeklySnapshotId(nightlyManifest.week);
  weekly.createdAt = timestamp;
  weekly.promotedFrom = nightlyManifest.id;
  weekly.promotedAt = timestamp;
  const weeklyValidation = validateManifest(weekly, { kind: "weekly", id: weekly.id });
  if (!weeklyValidation.ok) {
    throw new Error(`Promoted weekly manifest is invalid: ${weeklyValidation.problems.join(" ")}`);
  }
  return weekly;
}
