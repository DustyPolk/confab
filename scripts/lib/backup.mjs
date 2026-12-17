// Pure helpers for Team Chat host-side backups and restores.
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

/** Version of the snapshot manifest schema written by scripts/backup.mjs. */
export const SNAPSHOT_SCHEMA_VERSION = 1;

/** Default retention: 7 nightly and 4 weekly snapshots. */
export const DEFAULT_RETENTION = Object.freeze({ nightly: 7, weekly: 4 });

/** ISO weekday (Mon=1 .. Sun=7) on which a nightly is promoted to weekly. */
export const DEFAULT_WEEKLY_PROMOTION_WEEKDAY = 7;

/** Documented default backup destination (a host path, outside the data volume). */
export const DEFAULT_BACKUP_DIR = "/var/backups/team-chat";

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
export const RESTORE_SAFETY_DIR_NAME = ".team-chat-restore-old";

/** Docker image label carrying the pinned workerd version baked into the app image. */
export const WORKERD_VERSION_LABEL = "org.team-chat.workerd-version";

/** Pinned production container image references and versions. */
export const PINNED_IMAGES = Object.freeze({
  app: "team-chat:production",
  workerdVersion: "1.20261214.1",
  workerd: "cloudflare/workerd:1.20261214.1",
  caddyVersion: "2.11.9",
  caddy: "caddy:2.11.9",
  nodeBuild: "node:26.12.1-trixie-slim",
});

/** Allowlisted `manifest.config.files[].name` entries that backup/restore may manage. */
export const ALLOWED_CONFIG_FILE_NAMES = Object.freeze([
  "compose",
  "env",
  "caddyfile",
  "dockerfile",
  "wrangler",
  "package",
  "lockfile",
  "buildScript",
]);

/** Only these config entries may ever resolve outside the repository root (via CLI/env targets). */
export const EXTERNAL_CONFIG_FILE_NAMES = Object.freeze(["compose", "env"]);

/** Maximum permitted POSIX permission bits per allowlisted config entry (no setuid/setgid/sticky). */
export const CONFIG_FILE_MAX_MODES = Object.freeze({
  compose: 0o644,
  env: 0o640,
  caddyfile: 0o644,
  dockerfile: 0o644,
  wrangler: 0o644,
  package: 0o644,
  lockfile: 0o644,
  buildScript: 0o755,
});

const ALLOWED_CONFIG_FILE_NAME_SET = new Set(ALLOWED_CONFIG_FILE_NAMES);
const EXTERNAL_CONFIG_FILE_NAME_SET = new Set(EXTERNAL_CONFIG_FILE_NAMES);

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const WORKER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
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
 * TEAM_CHAT_BACKUP_DATE override), and all derived weekday/ISO-week values use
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
 * `team-chat-Workspace/` directory; the local R2 binding determines `r2/`.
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
 * Validates an octal mode string for an allowlisted config entry. Rejects
 * setuid, setgid, and sticky bits (`mode & 0o7000 !== 0`) and any permission
 * bits above the entry's safe ceiling.
 */
export function validateConfigFileMode(name, modeString) {
  const problems = [];
  if (typeof name !== "string" || !ALLOWED_CONFIG_FILE_NAME_SET.has(name)) {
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
  if (ALLOWED_CONFIG_FILE_NAME_SET.has(name)) {
    const ceiling = CONFIG_FILE_MAX_MODES[name];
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
  if (typeof name !== "string" || !ALLOWED_CONFIG_FILE_NAME_SET.has(name)) {
    throw new Error(`Unknown config file name ${JSON.stringify(name)}.`);
  }
  if (!Number.isInteger(rawMode) || rawMode < 0) {
    throw new Error(`Invalid file mode ${JSON.stringify(rawMode)}.`);
  }
  return (rawMode & 0o777) & CONFIG_FILE_MAX_MODES[name];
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
    const isAllowlistedName = typeof entry.name === "string" && ALLOWED_CONFIG_FILE_NAME_SET.has(entry.name);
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
      }
    } else if (entry.scope === "external") {
      if (isAllowlistedName && !EXTERNAL_CONFIG_FILE_NAME_SET.has(entry.name)) {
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
export function validateManifest(manifest, expected = {}) {
  const problems = [];
  if (!isPlainObject(manifest)) {
    return { ok: false, problems: ["manifest must be a JSON object."] };
  }
  const m = manifest;
  if (m.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    problems.push(
      `manifest.schemaVersion must be ${SNAPSHOT_SCHEMA_VERSION}; found ${JSON.stringify(m.schemaVersion)}.`,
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
    for (const field of ["projectName", "composeFile", "envFile"]) {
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

  const quiescence = collectObjectProblems(m.quiescence, "quiescence", problems);
  if (quiescence !== null) {
    if (quiescence.workerdStopped !== true) {
      problems.push("quiescence.workerdStopped must be true.");
    }
    if (typeof quiescence.workerdWasRunning !== "boolean") {
      problems.push("quiescence.workerdWasRunning must be a boolean.");
    }
    if (quiescence.stopExitCode !== 0) {
      problems.push("quiescence.stopExitCode must be 0 (graceful SIGTERM stop).");
    }
    if (!Number.isFinite(quiescence.stopDurationMs) || quiescence.stopDurationMs < 0) {
      problems.push("quiescence.stopDurationMs must be a non-negative number.");
    }
    if (quiescence.sqliteWalFiles !== 0 || quiescence.sqliteShmFiles !== 0) {
      problems.push("quiescence must report zero remaining SQLite WAL and SHM files.");
    }
  }

  validateDataSection(m.data, worker, problems);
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

  return { ok: problems.length === 0, problems };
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

// ---------------------------------------------------------------------------
// Strict in-memory Compose YAML parser and structural validator
// ---------------------------------------------------------------------------

const ALLOWED_COMPOSE_TOP_LEVEL_KEYS = new Set(["name", "services", "networks", "volumes"]);
const EXPECTED_COMPOSE_SERVICES = Object.freeze(["caddy", "workerd"]);
const FORBIDDEN_COMPOSE_SERVICE_KEYS = Object.freeze([
  "network_mode",
  "pid",
  "ipc",
  "uts",
  "cgroup",
  "userns_mode",
  "devices",
  "device_cgroup_rules",
  "sysctls",
  "runtime",
  "extends",
  "volumes_from",
  "command",
  "entrypoint",
  "post_start",
  "pre_stop",
]);
const PINNED_CADDY_IMAGE_PATTERN =
  /^caddy:[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?(?:@sha256:[0-9a-f]{64})?$/;
const PINNED_IMAGE_TAG_OR_DIGEST_PATTERN =
  /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})(?:@sha256:[0-9a-f]{64})?$/;
const APPROVED_RAW_ENV_SOURCES = new Set([
  "${TEAM_CHAT_ENV_FILE:-./env/production.env}",
  "${TEAM_CHAT_ENV_FILE}",
  "./env/production.env",
  "env/production.env",
]);
const APPROVED_RAW_CADDYFILE_SOURCES = new Set(["./docker/Caddyfile", "docker/Caddyfile"]);

function stripYamlInlineComment(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      return text.slice(0, i).trimEnd();
    }
  }
  if (inSingle || inDouble) {
    throw new Error("Unterminated quoted string in Compose YAML.");
  }
  return text.trimEnd();
}

function assertNoForbiddenYamlConstruct(raw, lineNo) {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return;
  }
  if (trimmed.startsWith("&") || trimmed.startsWith("*") || trimmed.startsWith("!")) {
    throw new Error(`Unsupported YAML anchor, alias, or tag at line ${lineNo}.`);
  }
  if (/^[|>][+-]?\d*$/.test(trimmed)) {
    throw new Error(`Unsupported YAML block scalar at line ${lineNo}.`);
  }
}

function parseYamlQuotedString(text, start, quote, lineNo) {
  let out = "";
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return { value: out, end: i + 1 };
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) {
        throw new Error(`Unterminated escape in double-quoted string at line ${lineNo}.`);
      }
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === '"' || next === "\\" || next === "/") out += next;
      else out += next;
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { value: out, end: i + 1 };
    }
    out += ch;
    i += 1;
  }
  throw new Error(`Unterminated quoted string at line ${lineNo}.`);
}

function parseYamlPlainScalar(raw, lineNo) {
  const trimmed = raw.trim();
  assertNoForbiddenYamlConstruct(trimmed, lineNo);
  if (trimmed === "" || trimmed === "null" || trimmed === "~") {
    return null;
  }
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}

function parseYamlFlow(text, start, lineNo) {
  let pos = start;
  const skipWs = () => {
    while (pos < text.length && text[pos] === " ") {
      pos += 1;
    }
  };
  const parseValue = () => {
    skipWs();
    if (pos >= text.length) {
      throw new Error(`Unexpected end of flow collection at line ${lineNo}.`);
    }
    const ch = text[pos];
    if (ch === "{") {
      pos += 1;
      const obj = {};
      skipWs();
      if (text[pos] === "}") {
        pos += 1;
        return obj;
      }
      for (;;) {
        skipWs();
        let key;
        if (text[pos] === '"' || text[pos] === "'") {
          const parsedKey = parseYamlQuotedString(text, pos, text[pos], lineNo);
          key = parsedKey.value;
          pos = parsedKey.end;
        } else {
          const keyStart = pos;
          while (pos < text.length && text[pos] !== ":" && text[pos] !== "," && text[pos] !== "}") {
            pos += 1;
          }
          key = text.slice(keyStart, pos).trim();
        }
        if (key === "" || key === "<<") {
          throw new Error(`Invalid or unsupported flow mapping key ${JSON.stringify(key)} at line ${lineNo}.`);
        }
        skipWs();
        if (text[pos] !== ":") {
          throw new Error(`Expected ":" in flow mapping at line ${lineNo}.`);
        }
        pos += 1;
        const val = parseValue();
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          throw new Error(`Duplicate key ${JSON.stringify(key)} in Compose YAML at line ${lineNo}.`);
        }
        obj[key] = val;
        skipWs();
        if (text[pos] === ",") {
          pos += 1;
          skipWs();
          if (text[pos] === "}") {
            pos += 1;
            return obj;
          }
          continue;
        }
        if (text[pos] === "}") {
          pos += 1;
          return obj;
        }
        throw new Error(`Expected "," or "}" in flow mapping at line ${lineNo}.`);
      }
    }
    if (ch === "[") {
      pos += 1;
      const arr = [];
      skipWs();
      if (text[pos] === "]") {
        pos += 1;
        return arr;
      }
      for (;;) {
        arr.push(parseValue());
        skipWs();
        if (text[pos] === ",") {
          pos += 1;
          skipWs();
          if (text[pos] === "]") {
            pos += 1;
            return arr;
          }
          continue;
        }
        if (text[pos] === "]") {
          pos += 1;
          return arr;
        }
        throw new Error(`Expected "," or "]" in flow sequence at line ${lineNo}.`);
      }
    }
    if (ch === '"' || ch === "'") {
      const parsed = parseYamlQuotedString(text, pos, ch, lineNo);
      pos = parsed.end;
      return parsed.value;
    }
    const tokenStart = pos;
    while (pos < text.length && text[pos] !== "," && text[pos] !== "}" && text[pos] !== "]") {
      pos += 1;
    }
    return parseYamlPlainScalar(text.slice(tokenStart, pos), lineNo);
  };

  const value = parseValue();
  skipWs();
  if (pos !== text.length) {
    throw new Error(`Unexpected trailing characters in flow collection at line ${lineNo}.`);
  }
  return value;
}

function parseYamlInlineValue(raw, lineNo) {
  const trimmed = raw.trim();
  assertNoForbiddenYamlConstruct(trimmed, lineNo);
  if (trimmed === "") {
    return null;
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return parseYamlFlow(trimmed, 0, lineNo);
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const parsed = parseYamlQuotedString(trimmed, 0, trimmed[0], lineNo);
    if (parsed.end !== trimmed.length) {
      throw new Error(`Unexpected trailing characters after quoted value at line ${lineNo}.`);
    }
    return parsed.value;
  }
  return parseYamlPlainScalar(trimmed, lineNo);
}

/** Splits a YAML mapping entry (`key: value` or `key:`) outside quotes/flow brackets; returns null if not a mapping entry. */
function splitYamlMappingEntry(text, lineNo) {
  let key;
  let colonPos = -1;
  if (text.startsWith('"') || text.startsWith("'")) {
    const parsed = parseYamlQuotedString(text, 0, text[0], lineNo);
    let cursor = parsed.end;
    while (cursor < text.length && text[cursor] === " ") {
      cursor += 1;
    }
    if (text[cursor] !== ":" || (cursor + 1 < text.length && text[cursor + 1] !== " ")) {
      return null;
    }
    key = parsed.value;
    colonPos = cursor;
  } else {
    let braceDepth = 0;
    let bracketDepth = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === ":" && braceDepth === 0 && bracketDepth === 0) {
        if (i + 1 === text.length || text[i + 1] === " ") {
          colonPos = i;
          break;
        }
      }
    }
    if (colonPos === -1) {
      return null;
    }
    key = text.slice(0, colonPos).trim();
  }
  if (key === "") {
    throw new Error(`Empty mapping key in Compose YAML at line ${lineNo}.`);
  }
  if (key === "<<") {
    throw new Error(`Unsupported YAML merge key "<<" at line ${lineNo}.`);
  }
  if (key.startsWith("&") || key.startsWith("*") || key.startsWith("!") || key.startsWith("?")) {
    throw new Error(`Unsupported YAML key syntax ${JSON.stringify(key)} at line ${lineNo}.`);
  }
  const rest = text.slice(colonPos + 1).trim();
  return { key, rest };
}

/**
 * Parses a strict, safe subset of Docker Compose YAML in memory without
 * external dependencies. Rejects YAML anchors, aliases, merge keys, custom
 * tags, multi-document streams, block scalars, duplicate keys, and malformed
 * indentation so parser differentials against Docker Compose fail closed.
 */
export function parseComposeYaml(text) {
  if (typeof text !== "string" || text.includes("\0")) {
    throw new Error("Compose YAML must be a valid string without NUL bytes.");
  }
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = rawLines[i];
    let indent = 0;
    while (indent < rawLine.length && rawLine[indent] === " ") {
      indent += 1;
    }
    if (rawLine[indent] === "\t") {
      throw new Error(`Tabs are not permitted for indentation in Compose YAML at line ${lineNo}.`);
    }
    const content = stripYamlInlineComment(rawLine.slice(indent));
    if (content === "") {
      continue;
    }
    if (indent === 0 && (content === "---" || content === "..." || content.startsWith("%"))) {
      throw new Error(`Unsupported YAML document marker or directive ${JSON.stringify(content)} at line ${lineNo}.`);
    }
    if (content === "?" || content.startsWith("? ")) {
      throw new Error(`Unsupported YAML explicit key syntax at line ${lineNo}.`);
    }
    lines.push({ lineNo, indent, content });
  }
  if (lines.length === 0) {
    throw new Error("Compose YAML is empty.");
  }

  let cursor = 0;

  const isSequenceLine = (line) => line.content === "-" || line.content.startsWith("- ");

  const parseBlock = (expectedIndent) => {
    const first = lines[cursor];
    if (first === undefined || first.indent < expectedIndent) {
      return null;
    }
    if (first.indent !== expectedIndent) {
      throw new Error(`Unexpected indentation at line ${first.lineNo}.`);
    }
    if (isSequenceLine(first)) {
      return parseSequence(expectedIndent);
    }
    return parseMapping(expectedIndent);
  };

  const parseSequence = (seqIndent) => {
    const items = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.indent < seqIndent) {
        break;
      }
      if (line.indent > seqIndent) {
        throw new Error(`Unexpected indentation in sequence at line ${line.lineNo}.`);
      }
      if (!isSequenceLine(line)) {
        break;
      }
      cursor += 1;
      const afterDashRaw = line.content.slice(1);
      let extraSpaces = 0;
      while (extraSpaces < afterDashRaw.length && afterDashRaw[extraSpaces] === " ") {
        extraSpaces += 1;
      }
      const afterDash = afterDashRaw.slice(extraSpaces);
      if (afterDash === "") {
        const next = lines[cursor];
        if (next !== undefined && next.indent > seqIndent) {
          items.push(parseBlock(next.indent));
        } else {
          items.push(null);
        }
        continue;
      }
      const entry =
        afterDash.startsWith("{") || afterDash.startsWith("[")
          ? null
          : splitYamlMappingEntry(afterDash, line.lineNo);
      if (entry !== null) {
        const mapIndent = seqIndent + 1 + extraSpaces;
        const obj = {};
        if (entry.rest !== "") {
          obj[entry.key] = parseYamlInlineValue(entry.rest, line.lineNo);
        } else {
          const next = lines[cursor];
          if (next !== undefined && next.indent > mapIndent) {
            obj[entry.key] = parseBlock(next.indent);
          } else if (next !== undefined && next.indent === mapIndent && isSequenceLine(next)) {
            obj[entry.key] = parseSequence(mapIndent);
          } else {
            obj[entry.key] = null;
          }
        }
        parseMappingEntriesInto(obj, mapIndent);
        items.push(obj);
      } else {
        items.push(parseYamlInlineValue(afterDash, line.lineNo));
      }
    }
    return items;
  };

  const parseMappingEntriesInto = (obj, mapIndent) => {
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.indent < mapIndent) {
        break;
      }
      if (line.indent > mapIndent) {
        throw new Error(`Unexpected indentation in mapping at line ${line.lineNo}.`);
      }
      if (isSequenceLine(line)) {
        break;
      }
      const entry = splitYamlMappingEntry(line.content, line.lineNo);
      if (entry === null) {
        throw new Error(`Expected a YAML mapping entry at line ${line.lineNo}.`);
      }
      if (Object.prototype.hasOwnProperty.call(obj, entry.key)) {
        throw new Error(`Duplicate key ${JSON.stringify(entry.key)} in Compose YAML at line ${line.lineNo}.`);
      }
      cursor += 1;
      if (entry.rest !== "") {
        obj[entry.key] = parseYamlInlineValue(entry.rest, line.lineNo);
      } else {
        const next = lines[cursor];
        if (next !== undefined && next.indent > mapIndent) {
          obj[entry.key] = parseBlock(next.indent);
        } else if (next !== undefined && next.indent === mapIndent && isSequenceLine(next)) {
          obj[entry.key] = parseSequence(mapIndent);
        } else {
          obj[entry.key] = null;
        }
      }
    }
  };

  const parseMapping = (mapIndent) => {
    const obj = {};
    parseMappingEntriesInto(obj, mapIndent);
    return obj;
  };

  const root = parseBlock(lines[0].indent);
  if (cursor < lines.length) {
    throw new Error(`Unexpected trailing content in Compose YAML at line ${lines[cursor].lineNo}.`);
  }
  if (!isPlainObject(root)) {
    throw new Error("Compose YAML root must be a mapping object.");
  }
  return root;
}

function isPinnedWorkerdImageRef(ref) {
  if (typeof ref !== "string" || ref.length === 0 || /\s/.test(ref) || ref.includes("${")) {
    return false;
  }
  if (!PINNED_IMAGE_TAG_OR_DIGEST_PATTERN.test(ref)) {
    return false;
  }
  if (/:latest(?:@|$)/i.test(ref)) {
    return false;
  }
  return true;
}

function isPinnedCaddyImageRef(ref) {
  if (typeof ref !== "string" || ref.length === 0 || /\s/.test(ref) || ref.includes("${")) {
    return false;
  }
  return PINNED_CADDY_IMAGE_PATTERN.test(ref);
}

function normalizeComposeVolumeEntry(entry, serviceName, index, problems) {
  if (typeof entry === "string") {
    const parts = entry.split(":");
    if (parts.length < 2 || parts.length > 3) {
      problems.push(`services.${serviceName}.volumes[${index}] has unsupported short volume syntax ${JSON.stringify(entry)}.`);
      return null;
    }
    const [source, target, rawMode] = parts;
    const isBind =
      source.startsWith("/") ||
      source.startsWith("./") ||
      source.startsWith("../") ||
      source.startsWith("${") ||
      source.includes("/");
    const modeTokens = rawMode ? rawMode.split(",") : [];
    const readOnly = modeTokens.includes("ro");
    const badModes = modeTokens.filter((token) => token !== "ro" && token !== "rw");
    if (badModes.length > 0) {
      problems.push(
        `services.${serviceName}.volumes[${index}] uses unapproved mount flags ${JSON.stringify(badModes.join(","))}.`,
      );
    }
    return { type: isBind ? "bind" : "volume", source, target, readOnly };
  }
  if (isPlainObject(entry)) {
    if (entry.type !== "volume" && entry.type !== "bind") {
      problems.push(
        `services.${serviceName}.volumes[${index}].type must be "volume" or "bind"; found ${JSON.stringify(entry.type)}.`,
      );
      return null;
    }
    if (typeof entry.source !== "string" || entry.source.length === 0) {
      problems.push(`services.${serviceName}.volumes[${index}].source must be a non-empty string.`);
      return null;
    }
    if (typeof entry.target !== "string" || entry.target.length === 0) {
      problems.push(`services.${serviceName}.volumes[${index}].target must be a non-empty string.`);
      return null;
    }
    return {
      type: entry.type,
      source: entry.source,
      target: entry.target,
      readOnly: entry.read_only === true,
    };
  }
  problems.push(`services.${serviceName}.volumes[${index}] must be a volume string or object.`);
  return null;
}

function matchesExpectedPath(source, expected) {
  const candidates = Array.isArray(expected) ? expected : [expected];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0) {
      continue;
    }
    if (candidate.startsWith("/")) {
      if (source === candidate) {
        return true;
      }
    } else if (source.endsWith(`/${candidate}`)) {
      return true;
    }
  }
  return false;
}

function isApprovedEnvSource(source, { mode, expectedEnvFile }) {
  if (typeof source !== "string" || source.length === 0) {
    return false;
  }
  if (mode === "raw") {
    return APPROVED_RAW_ENV_SOURCES.has(source);
  }
  if (!isSafeAbsoluteConfigPath(source)) {
    return false;
  }
  if (
    expectedEnvFile !== undefined &&
    expectedEnvFile !== null &&
    (typeof expectedEnvFile === "string" ? expectedEnvFile.length > 0 : expectedEnvFile.length > 0)
  ) {
    return matchesExpectedPath(source, expectedEnvFile);
  }
  return true;
}

function isApprovedCaddyfileSource(source, { mode, expectedCaddyfile }) {
  if (typeof source !== "string" || source.length === 0) {
    return false;
  }
  if (mode === "raw") {
    return APPROVED_RAW_CADDYFILE_SOURCES.has(source);
  }
  if (!isSafeAbsoluteConfigPath(source)) {
    return false;
  }
  if (
    expectedCaddyfile !== undefined &&
    expectedCaddyfile !== null &&
    (typeof expectedCaddyfile === "string" ? expectedCaddyfile.length > 0 : expectedCaddyfile.length > 0)
  ) {
    return matchesExpectedPath(source, expectedCaddyfile);
  }
  return source.endsWith("/docker/Caddyfile");
}

function validateComposeServiceCommon(serviceName, service, problems) {
  if (!isPlainObject(service)) {
    problems.push(`services.${serviceName} must be an object.`);
    return false;
  }
  if (service.privileged !== undefined && service.privileged !== false) {
    problems.push(`services.${serviceName} must not set privileged mode.`);
  }
  for (const key of FORBIDDEN_COMPOSE_SERVICE_KEYS) {
    const val = service[key];
    if (val !== undefined && !(Array.isArray(val) && val.length === 0)) {
      problems.push(`services.${serviceName} must not set ${key}.`);
    }
  }
  if (service.read_only !== true) {
    problems.push(`services.${serviceName} must set read_only: true.`);
  }
  if (
    !Array.isArray(service.cap_drop) ||
    !service.cap_drop.some((cap) => typeof cap === "string" && cap.replace(/^CAP_/i, "").toUpperCase() === "ALL")
  ) {
    problems.push(`services.${serviceName} must drop ALL capabilities (cap_drop: [ALL]).`);
  }
  if (service.security_opt !== undefined) {
    if (!Array.isArray(service.security_opt)) {
      problems.push(`services.${serviceName}.security_opt must be an array.`);
    } else {
      for (const opt of service.security_opt) {
        if (
          typeof opt !== "string" ||
          (opt !== "no-new-privileges:true" && opt !== "no-new-privileges")
        ) {
          problems.push(
            `services.${serviceName}.security_opt contains unapproved option ${JSON.stringify(opt)}.`,
          );
        }
      }
    }
  }
  return true;
}

function validateComposeEnvFile(serviceName, envFile, options, problems) {
  if (envFile === undefined) {
    return;
  }
  const entries = Array.isArray(envFile) ? envFile : [envFile];
  for (const [index, entry] of entries.entries()) {
    const source =
      typeof entry === "string"
        ? entry
        : isPlainObject(entry) && typeof entry.path === "string"
          ? entry.path
          : null;
    if (source === null || !isApprovedEnvSource(source, options)) {
      problems.push(
        `services.${serviceName}.env_file[${index}] references an unapproved path ${JSON.stringify(source)}.`,
      );
    }
  }
}

/**
 * Validates a parsed Compose structure (either from `parseComposeYaml` or
 * `docker compose config --format json`) completely in memory. Ensures only
 * the expected hardened `workerd` and `caddy` services exist with no
 * privilege escalation, host namespaces, unapproved capabilities, unapproved
 * host bind mounts, or unpinned/mismatched images.
 */
export function validateComposeConfig(compose, options = {}) {
  const problems = [];
  if (!isPlainObject(compose)) {
    return { ok: false, problems: ["Compose configuration must be an object."] };
  }
  const mode = options.mode === "rendered" ? "rendered" : "raw";
  const checkOptions = {
    mode,
    expectedWorkerdImage: options.expectedWorkerdImage,
    expectedCaddyImage: options.expectedCaddyImage,
    expectedEnvFile: options.expectedEnvFile,
    expectedCaddyfile: options.expectedCaddyfile,
  };

  for (const key of Object.keys(compose)) {
    if (!ALLOWED_COMPOSE_TOP_LEVEL_KEYS.has(key)) {
      problems.push(`Compose top-level key ${JSON.stringify(key)} is not allowed.`);
    }
  }

  const services = compose.services;
  if (!isPlainObject(services)) {
    problems.push("Compose configuration must declare a services object.");
    return { ok: false, problems };
  }
  const serviceNames = Object.keys(services).sort();
  if (
    serviceNames.length !== EXPECTED_COMPOSE_SERVICES.length ||
    serviceNames.some((name, index) => name !== EXPECTED_COMPOSE_SERVICES[index])
  ) {
    problems.push(
      `Compose services must contain exactly ${EXPECTED_COMPOSE_SERVICES.join(" and ")}; found ${serviceNames.join(", ") || "none"}.`,
    );
  }

  // ---- Validate workerd service ----
  if (services.workerd !== undefined && validateComposeServiceCommon("workerd", services.workerd, problems)) {
    const workerd = services.workerd;
    if (!isPinnedWorkerdImageRef(workerd.image)) {
      problems.push(`services.workerd.image ${JSON.stringify(workerd.image)} is not a valid pinned image reference.`);
    } else if (
      checkOptions.expectedWorkerdImage !== undefined &&
      workerd.image !== checkOptions.expectedWorkerdImage
    ) {
      problems.push(
        `services.workerd.image ${JSON.stringify(workerd.image)} does not match expected image ${JSON.stringify(checkOptions.expectedWorkerdImage)}.`,
      );
    }
    if (workerd.user !== "65532:65532") {
      problems.push(`services.workerd.user must be "65532:65532"; found ${JSON.stringify(workerd.user)}.`);
    }
    if (workerd.cap_add !== undefined && (!Array.isArray(workerd.cap_add) || workerd.cap_add.length > 0)) {
      problems.push("services.workerd must not add any Linux capabilities (cap_add).");
    }
    if (workerd.ports !== undefined && (!Array.isArray(workerd.ports) || workerd.ports.length > 0)) {
      problems.push("services.workerd must not publish host ports.");
    }
    if (workerd.build !== undefined) {
      if (!isPlainObject(workerd.build)) {
        problems.push("services.workerd.build must be an object when present.");
      } else {
        const ctx = workerd.build.context;
        if (
          mode === "raw"
            ? ctx !== "." && ctx !== "./"
            : typeof ctx !== "string" || !isSafeAbsoluteConfigPath(ctx)
        ) {
          problems.push(`services.workerd.build.context ${JSON.stringify(ctx)} is not allowed.`);
        }
        if (workerd.build.dockerfile !== "docker/production.Dockerfile") {
          problems.push(
            `services.workerd.build.dockerfile ${JSON.stringify(workerd.build.dockerfile)} is not allowed.`,
          );
        }
      }
    }
    validateComposeEnvFile("workerd", workerd.env_file, checkOptions, problems);

    if (!Array.isArray(workerd.volumes)) {
      problems.push("services.workerd.volumes must be an array.");
    } else {
      let hasDataVolume = false;
      let hasEnvBind = false;
      for (const [index, rawVol] of workerd.volumes.entries()) {
        const vol = normalizeComposeVolumeEntry(rawVol, "workerd", index, problems);
        if (vol === null) {
          continue;
        }
        if (vol.target === "/data") {
          if (vol.type !== "volume" || vol.source.includes("/") || vol.source.includes("..")) {
            problems.push("services.workerd /data mount must be a named Docker volume, not a host bind mount.");
          } else {
            hasDataVolume = true;
          }
        } else if (vol.target === "/etc/team-chat/production.env") {
          if (vol.type !== "bind" || !vol.readOnly || !isApprovedEnvSource(vol.source, checkOptions)) {
            problems.push(
              `services.workerd /etc/team-chat/production.env mount must be a read-only bind from the approved env file (found ${JSON.stringify(vol)}).`,
            );
          } else {
            hasEnvBind = true;
          }
        } else {
          problems.push(
            `services.workerd has unapproved volume mount target ${JSON.stringify(vol.target)} (source ${JSON.stringify(vol.source)}).`,
          );
        }
      }
      if (!hasDataVolume) {
        problems.push("services.workerd must mount a named Docker volume at /data.");
      }
      if (!hasEnvBind) {
        problems.push("services.workerd must mount the approved production env file read-only at /etc/team-chat/production.env.");
      }
    }
  }

  // ---- Validate caddy service ----
  if (services.caddy !== undefined && validateComposeServiceCommon("caddy", services.caddy, problems)) {
    const caddy = services.caddy;
    if (!isPinnedCaddyImageRef(caddy.image)) {
      problems.push(`services.caddy.image ${JSON.stringify(caddy.image)} is not a valid pinned Caddy image reference.`);
    } else if (
      checkOptions.expectedCaddyImage !== undefined &&
      checkOptions.expectedCaddyImage !== null &&
      caddy.image !== checkOptions.expectedCaddyImage
    ) {
      problems.push(
        `services.caddy.image ${JSON.stringify(caddy.image)} does not match expected image ${JSON.stringify(checkOptions.expectedCaddyImage)}.`,
      );
    }
    if (caddy.cap_add !== undefined) {
      if (!Array.isArray(caddy.cap_add)) {
        problems.push("services.caddy.cap_add must be an array.");
      } else {
        for (const cap of caddy.cap_add) {
          const normalized = typeof cap === "string" ? cap.replace(/^CAP_/i, "").toUpperCase() : "";
          if (normalized !== "NET_BIND_SERVICE") {
            problems.push(`services.caddy.cap_add contains unapproved capability ${JSON.stringify(cap)}.`);
          }
        }
      }
    }
    validateComposeEnvFile("caddy", caddy.env_file, checkOptions, problems);

    if (!Array.isArray(caddy.volumes)) {
      problems.push("services.caddy.volumes must be an array.");
    } else {
      let hasCaddyfile = false;
      for (const [index, rawVol] of caddy.volumes.entries()) {
        const vol = normalizeComposeVolumeEntry(rawVol, "caddy", index, problems);
        if (vol === null) {
          continue;
        }
        if (vol.target === "/etc/caddy/Caddyfile") {
          if (vol.type !== "bind" || !vol.readOnly || !isApprovedCaddyfileSource(vol.source, checkOptions)) {
            problems.push(
              `services.caddy /etc/caddy/Caddyfile mount must be a read-only bind from the repository Caddyfile (found ${JSON.stringify(vol)}).`,
            );
          } else {
            hasCaddyfile = true;
          }
        } else if (vol.target === "/data" || vol.target === "/config") {
          if (vol.type !== "volume" || vol.source.includes("/") || vol.source.includes("..")) {
            problems.push(`services.caddy ${vol.target} mount must be a named Docker volume, not a host bind mount.`);
          }
        } else {
          problems.push(
            `services.caddy has unapproved volume mount target ${JSON.stringify(vol.target)} (source ${JSON.stringify(vol.source)}).`,
          );
        }
      }
      if (!hasCaddyfile) {
        problems.push("services.caddy must mount the repository Caddyfile read-only at /etc/caddy/Caddyfile.");
      }
    }
  }

  // ---- Validate networks ----
  if (compose.networks !== undefined) {
    if (!isPlainObject(compose.networks)) {
      problems.push("Compose networks must be an object when present.");
    } else {
      for (const [networkName, networkDef] of Object.entries(compose.networks)) {
        if (networkDef !== null && !isPlainObject(networkDef)) {
          problems.push(`networks.${networkName} must be an object or null.`);
          continue;
        }
        if (networkDef?.driver === "host") {
          problems.push(`networks.${networkName} must not use the host network driver.`);
        }
      }
      if (
        Object.prototype.hasOwnProperty.call(compose.networks, "backend") &&
        compose.networks.backend?.internal !== true
      ) {
        problems.push("networks.backend must set internal: true.");
      }
    }
  }

  // ---- Validate top-level volumes ----
  if (compose.volumes !== undefined) {
    if (!isPlainObject(compose.volumes)) {
      problems.push("Compose volumes must be an object when present.");
    } else {
      const allowedTopVolumes = new Set(["data", "caddy-data", "caddy-config"]);
      for (const [volName, volDef] of Object.entries(compose.volumes)) {
        if (!allowedTopVolumes.has(volName)) {
          problems.push(`volumes.${volName} is not in the allowed Compose volumes set.`);
          continue;
        }
        if (volDef === null) {
          continue;
        }
        if (!isPlainObject(volDef)) {
          problems.push(`volumes.${volName} must be an object or null.`);
          continue;
        }
        for (const volKey of Object.keys(volDef)) {
          if (volKey !== "name") {
            problems.push(`volumes.${volName}.${volKey} is not allowed (no custom volume driver or driver_opts).`);
          }
        }
      }
    }
  }

  return { ok: problems.length === 0, problems };
}

/**
 * Parses and validates raw `compose.yaml` text completely in memory before any
 * file is written to disk.
 */
export function validateComposeYaml(yamlText, options = {}) {
  let parsed;
  try {
    parsed = parseComposeYaml(yamlText);
  } catch (error) {
    return {
      ok: false,
      parsed: null,
      problems: [`Compose YAML parse error: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const result = validateComposeConfig(parsed, { ...options, mode: "raw" });
  return {
    ok: result.ok,
    parsed: result.ok ? parsed : null,
    problems: result.problems,
  };
}
