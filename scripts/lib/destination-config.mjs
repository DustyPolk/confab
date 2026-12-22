// Backup destination settings: CONFAB_DESTINATIONS and CONFAB_DEST_<ID>_*,
// the ping URL, the credentials-file allowlist, and secret-file checks. Pure:
// no file, process, or Docker access. The shell that reads the files is
// scripts/lib/restic.mjs. Design: docs/adr/0009-restic-backup-destinations.md.
//
// A secret (repository password, bucket key) is never an argument, never in
// a problem string, and never in status.json. Secrets live in files; this
// module validates their shape and names keys or lines, never values.
import path from "node:path";

import { DESTINATION_ID_PATTERN } from "../../src/shared/backup-status.ts";
import { parsePromotionWeekday } from "./backup.mjs";

const MAX_DESTINATIONS = 8;
export { DESTINATION_ID_PATTERN };
const DEFAULT_KEEP = Object.freeze({ daily: 7, weekly: 4, monthly: 6 });
const DEFAULT_VERIFY_PERCENT = 5;
const DEFAULT_BUDGET_MINUTES = 60;

/** The whole credentials-file allowlist. Any other key rejects that destination. */
export const CREDENTIAL_KEYS = Object.freeze([
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_DEFAULT_REGION",
  "B2_ACCOUNT_ID",
  "B2_ACCOUNT_KEY",
  "AZURE_ACCOUNT_NAME",
  "AZURE_ACCOUNT_KEY",
  "AZURE_ACCOUNT_SAS",
  "AZURE_ENDPOINT_SUFFIX",
  "GOOGLE_PROJECT_ID",
  "RESTIC_REST_USERNAME",
  "RESTIC_REST_PASSWORD",
]);

/** Docker's storage: a local repository must never be inside it or around it (which also refuses "/"). */
const DOCKER_ROOT = "/var/lib/docker";

const SCHEMES = Object.freeze(["s3", "b2", "azure", "gs", "rest"]);
const URL_PATH = "[A-Za-z0-9._~+=%/-]";
const HOST = "[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\\d{1,5})?";
const REPOSITORY_PATTERNS = Object.freeze({
  s3: new RegExp(`^s3:(?:https?://)?${HOST}/${URL_PATH}+$`),
  rest: new RegExp(`^rest:https?://${HOST}(?:/${URL_PATH}*)?$`),
  b2: new RegExp(`^b2:[A-Za-z0-9-]{3,63}(?::${URL_PATH}*)?$`),
  azure: new RegExp(`^azure:[a-z0-9-]{3,63}:/?${URL_PATH}*$`),
  gs: new RegExp(`^gs:[a-z0-9._-]{3,222}:/?${URL_PATH}*$`),
});
const LOCAL_PATH_PATTERN = /^\/[A-Za-z0-9._+=@/-]+$/;
const RESTIC_IMAGE_PATTERN = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const OPTION_VALIDATORS = Object.freeze({
  "s3.region": (value) => /^[A-Za-z0-9-]{1,32}$/.test(value),
  "s3.bucket-lookup": (value) => ["auto", "dns", "path"].includes(value),
  "s3.storage-class": (value) => /^[A-Z_]{1,32}$/.test(value),
  "s3.connections": (value) => /^(?:[1-9]|[12][0-9]|3[0-2])$/.test(value),
});
const DESTINATION_KEY_PATTERN = /^CONFAB_DEST_([A-Z0-9]+)_([A-Z_]+)$/;
const DESTINATION_SUFFIXES = Object.freeze([
  "REPOSITORY",
  "PASSWORD_FILE",
  "CREDENTIALS_FILE",
  "OPTIONS",
  "KEEP_DAILY",
  "KEEP_WEEKLY",
  "KEEP_MONTHLY",
  "PRUNE_WEEKDAY",
  "VERIFY_PERCENT",
  "BUDGET_MINUTES",
  "GOOGLE_CREDENTIALS_FILE",
]);

/**
 * True when a path can go into a `--mount` value unchanged: absolute, and
 * free of the characters that end or quote a mount field.
 */
export function isMountablePath(value) {
  return typeof value === "string" && path.isAbsolute(value) && !/[\0\n,"]/.test(value);
}

/**
 * True for a host that plain HTTP may reach with credentials: loopback, or an
 * IPv4 literal in a private range (RFC 1918), such as a NAS or a test server
 * on Docker's bridge.
 */
function isLoopbackOrPrivateHost(host) {
  if (host === "localhost") {
    return true;
  }
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)?.slice(1).map(Number);
  if (octets === undefined || octets.some((octet) => octet > 255)) {
    return false;
  }
  const [a, b] = octets;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function parseCount(raw, fallback, { min, max }) {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  if (!/^\d{1,4}$/.test(raw.trim())) {
    return null;
  }
  const value = Number(raw.trim());
  return value >= min && value <= max ? value : null;
}

function overlaps(a, b) {
  const within = (parent, child) => child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
  return within(a, b) || within(b, a);
}

/**
 * Validates one repository string. Returns `{ spec }` or `{ problem }`; a
 * problem never quotes the value. `realPath` maps a path to where it really
 * is (the shell passes one that follows symlinks), so a link cannot carry a
 * local repository into a forbidden root.
 */
export function parseRepository(raw, { forbiddenRoots = [], realPath = path.resolve } = {}) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { problem: "is not set" };
  }
  const value = raw.trim();
  if (value.startsWith("/")) {
    if (!LOCAL_PATH_PATTERN.test(value) || value.split("/").some((part) => part === "..")) {
      return { problem: "is a local path with characters or segments that are not allowed (letters, digits, and . _ + = @ / - only; no ..)" };
    }
    const real = realPath(value);
    for (const root of [DOCKER_ROOT, ...forbiddenRoots]) {
      if (overlaps(real, realPath(root))) {
        return { problem: "is a local path inside or around the live data volume, the repository checkout, the backup directory, or Docker's storage" };
      }
    }
    return { spec: { kind: "local", path: path.resolve(value) } };
  }
  const scheme = /^([a-z0-9]+):/.exec(value)?.[1];
  if (scheme === undefined || !SCHEMES.includes(scheme)) {
    return { problem: `must start with one of ${SCHEMES.map((entry) => `${entry}:`).join(", ")} or be an absolute path (sftp:, rclone:, and relative paths are not supported)` };
  }
  if (value.length > 512 || value.includes("..") || !REPOSITORY_PATTERNS[scheme].test(value)) {
    return { problem: `is not a valid ${scheme}: repository (no credentials, query strings, or unusual characters in it; keys go in the credentials file)` };
  }
  return { spec: { kind: "remote", scheme, value } };
}

function parseOptions(raw, scheme) {
  const options = [];
  const problems = [];
  const seen = new Set();
  for (const item of (raw ?? "").split(/[\s,]+/).filter((entry) => entry !== "")) {
    const separator = item.indexOf("=");
    const key = separator === -1 ? item : item.slice(0, separator);
    const value = separator === -1 ? "" : item.slice(separator + 1);
    const validator = Object.hasOwn(OPTION_VALIDATORS, key) ? OPTION_VALIDATORS[key] : undefined;
    if (validator === undefined) {
      problems.push(`names an option that is not allowed (allowed: ${Object.keys(OPTION_VALIDATORS).join(", ")})`);
    } else if (scheme !== "s3") {
      problems.push(`sets ${key}, which applies only to s3: repositories`);
    } else if (!validator(value)) {
      problems.push(`has an invalid value for ${key}`);
    } else if (seen.has(key)) {
      problems.push(`sets ${key} twice`);
    } else {
      seen.add(key);
      options.push({ key, value });
    }
  }
  return { options, problems };
}

/**
 * Reads CONFAB_BACKUP_PING_URL. A run-level setting, parsed on its own so the
 * URL is known even when the destination settings are not usable.
 *
 * @returns {{ ok: true, url: string | null } | { ok: false, problem: string }}
 */
export function parsePingUrl(raw) {
  const value = (raw ?? "").trim();
  if (value === "") {
    return { ok: true, url: null };
  }
  try {
    const parsed = new URL(value);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.username === "" && parsed.password === "") {
      return { ok: true, url: parsed.href };
    }
  } catch {
    // Fall through to the problem.
  }
  return { ok: false, problem: "CONFAB_BACKUP_PING_URL must be an http or https URL without a user name or password" };
}

/**
 * Parses CONFAB_DESTINATIONS, CONFAB_DEST_<ID>_*, and CONFAB_RESTIC_IMAGE.
 * Problems name variables, never values.
 *
 * A problem in one destination's own settings rejects that destination only;
 * the others stay usable. A problem that belongs to no single destination (the
 * list itself, CONFAB_RESTIC_IMAGE, or an unknown CONFAB_DEST_ variable, which
 * may be a typo meant for any destination) makes the whole set unusable: then
 * `namedIds` are the listed IDs that can still be named, so each can be
 * recorded as config_invalid. Neither ever stops the local snapshot.
 *
 * With `only`, the one destination a restore or a drill was asked about, only
 * that destination's own settings (and CONFAB_RESTIC_IMAGE) are read. The
 * list and every other destination's variables are not checked, so a typo
 * elsewhere cannot stop a recovery from this one; the nightly backup still
 * reports them. The result then names `only` alone.
 *
 * @returns {{ ok: true, settings: { destinations: Destination[], resticImage: string }, rejected: { id: string, problems: string[] }[], namedIds: string[] }
 *   | { ok: false, problems: string[], namedIds: string[] }}
 */
export function parseDestinations(env, { forbiddenRoots = [], realPath = path.resolve, defaultResticImage, only = null }) {
  const globalProblems = [];
  const listRaw = (env.CONFAB_DESTINATIONS ?? "").trim();
  const ids = listRaw === "" ? [] : listRaw.split(/[\s,]+/).filter((entry) => entry !== "");

  let resticImage = defaultResticImage;
  const imageRaw = (env.CONFAB_RESTIC_IMAGE ?? "").trim();
  if (imageRaw !== "") {
    if (RESTIC_IMAGE_PATTERN.test(imageRaw)) {
      resticImage = imageRaw;
    } else {
      globalProblems.push("CONFAB_RESTIC_IMAGE must be an image reference pinned by digest (name@sha256:<64 hex>)");
    }
  }

  if (ids.length > MAX_DESTINATIONS && only === null) {
    globalProblems.push(`CONFAB_DESTINATIONS lists more than ${MAX_DESTINATIONS} destinations`);
  }
  const listedIds = [];
  for (const id of ids) {
    if (!DESTINATION_ID_PATTERN.test(id)) {
      if (only === null) globalProblems.push("CONFAB_DESTINATIONS has an ID that is not 1 to 16 characters of A-Z and 0-9");
    } else if (listedIds.includes(id)) {
      if (only === null) globalProblems.push(`CONFAB_DESTINATIONS lists ${id} twice`);
    } else {
      listedIds.push(id);
    }
  }
  if (only !== null && !listedIds.includes(only)) {
    globalProblems.push(`${only} is not in CONFAB_DESTINATIONS`);
  }
  const namedIds = only === null ? listedIds : listedIds.filter((id) => id === only);
  for (const key of Object.keys(env)) {
    if (!key.startsWith("CONFAB_DEST_") || (only !== null && !key.startsWith(`CONFAB_DEST_${only}_`))) {
      continue;
    }
    const match = DESTINATION_KEY_PATTERN.exec(key);
    if (match === null) {
      // A lowercase ID or a digit in the setting name is a typo, and a typo must not turn a setting off silently.
      globalProblems.push(
        `${key} is not a destination setting: the form is CONFAB_DEST_<ID>_<SETTING>, an ID of 1 to 16 characters of A-Z and 0-9, and a setting of capital letters and underscores`,
      );
      continue;
    }
    if (!namedIds.includes(match[1])) {
      globalProblems.push(`${key} is set but ${match[1]} is not in CONFAB_DESTINATIONS`);
    } else if (!DESTINATION_SUFFIXES.includes(match[2])) {
      globalProblems.push(`${key} is not a known destination setting`);
    }
  }
  if (globalProblems.length > 0) {
    return { ok: false, problems: globalProblems, namedIds };
  }

  const destinations = [];
  const rejected = [];
  for (const id of namedIds) {
    const parsed = parseOneDestination(id, (suffix) => env[`CONFAB_DEST_${id}_${suffix}`], { forbiddenRoots, realPath });
    if (parsed.problems.length > 0) {
      rejected.push({ id, problems: parsed.problems });
    } else {
      destinations.push(parsed.destination);
    }
  }
  return { ok: true, settings: { destinations, resticImage }, rejected, namedIds };
}

/** Parses one listed destination's CONFAB_DEST_<ID>_* settings. */
function parseOneDestination(id, get, { forbiddenRoots, realPath }) {
  const name = (suffix) => `CONFAB_DEST_${id}_${suffix}`;
  const problems = [];

  const repository = parseRepository(get("REPOSITORY"), { forbiddenRoots, realPath });
  if (repository.problem !== undefined) {
    problems.push(`${name("REPOSITORY")} ${repository.problem}`);
  }
  const passwordFile = (get("PASSWORD_FILE") ?? "").trim();
  if (!isMountablePath(passwordFile)) {
    problems.push(`${name("PASSWORD_FILE")} must be an absolute path (no commas, quotes, or newlines)`);
  }
  const credentialsRaw = (get("CREDENTIALS_FILE") ?? "").trim();
  if (credentialsRaw !== "" && !isMountablePath(credentialsRaw)) {
    problems.push(`${name("CREDENTIALS_FILE")} must be an absolute path (no commas, quotes, or newlines)`);
  }
  if (credentialsRaw !== "" && repository.spec?.kind === "local") {
    problems.push(`${name("CREDENTIALS_FILE")} is set but a local repository takes no credentials`);
  }
  const scheme = repository.spec?.kind === "remote" ? repository.spec.scheme : null;
  const googleRaw = (get("GOOGLE_CREDENTIALS_FILE") ?? "").trim();
  if (scheme === "rest" && credentialsRaw !== "") {
    const plainHost = /^rest:http:\/\/([^/:]+)/.exec(repository.spec.value)?.[1];
    if (plainHost !== undefined && !isLoopbackOrPrivateHost(plainHost)) {
      problems.push(
        `${name("REPOSITORY")} is plain http to a public host, and the REST server credentials would cross the network in clear text: use rest:https://, or a loopback or private (10/8, 172.16/12, 192.168/16) address`,
      );
    }
  }
  if (googleRaw !== "" && !isMountablePath(googleRaw)) {
    problems.push(`${name("GOOGLE_CREDENTIALS_FILE")} must be an absolute path (no commas, quotes, or newlines)`);
  }
  if (googleRaw !== "" && repository.spec !== undefined && scheme !== "gs") {
    problems.push(`${name("GOOGLE_CREDENTIALS_FILE")} is set but applies only to gs: repositories`);
  }
  const parsedOptions = parseOptions(get("OPTIONS"), scheme);
  for (const problem of parsedOptions.problems) {
    problems.push(`${name("OPTIONS")} ${problem}`);
  }
  const keep = {
    daily: parseCount(get("KEEP_DAILY"), DEFAULT_KEEP.daily, { min: 0, max: 3650 }),
    weekly: parseCount(get("KEEP_WEEKLY"), DEFAULT_KEEP.weekly, { min: 0, max: 3650 }),
    monthly: parseCount(get("KEEP_MONTHLY"), DEFAULT_KEEP.monthly, { min: 0, max: 3650 }),
  };
  for (const [period, value] of Object.entries(keep)) {
    if (value === null) {
      problems.push(`${name(`KEEP_${period.toUpperCase()}`)} must be a whole number from 0 to 3650`);
    }
  }
  if (Object.values(keep).every((value) => value === 0)) {
    problems.push(`${name("KEEP_DAILY")}, _WEEKLY, and _MONTHLY are all 0, which would keep nothing`);
  }
  let pruneWeekday = null;
  try {
    pruneWeekday = parsePromotionWeekday(get("PRUNE_WEEKDAY"));
  } catch {
    problems.push(`${name("PRUNE_WEEKDAY")} must be 1 to 7 or a weekday name`);
  }
  const verifyPercent = parseCount(get("VERIFY_PERCENT"), DEFAULT_VERIFY_PERCENT, { min: 0, max: 100 });
  if (verifyPercent === null) {
    problems.push(`${name("VERIFY_PERCENT")} must be a whole number from 0 to 100`);
  }
  const budgetMinutes = parseCount(get("BUDGET_MINUTES"), DEFAULT_BUDGET_MINUTES, { min: 1, max: 1440 });
  if (budgetMinutes === null) {
    problems.push(`${name("BUDGET_MINUTES")} must be a whole number from 1 to 1440`);
  }
  if (problems.length > 0) {
    return { problems };
  }
  return {
    problems,
    destination: {
      id,
      repository: repository.spec,
      passwordFile,
      credentialsFile: credentialsRaw === "" ? null : credentialsRaw,
      googleCredentialsFile: googleRaw === "" ? null : googleRaw,
      options: parsedOptions.options,
      keep,
      pruneWeekday,
      verifyPercent,
      budgetMs: budgetMinutes * 60_000,
    },
  };
}

/**
 * Checks a secret file's lstat fields. `stats` is `{ isFile, isSymbolicLink, mode, uid }`
 * from the shell. Returns a problem string or null.
 */
export function checkSecretFileStats(stats, { uid }) {
  if (stats.isSymbolicLink) {
    return "is a symbolic link";
  }
  if (!stats.isFile) {
    return "is not a regular file";
  }
  const mode = stats.mode & 0o777;
  if (mode !== 0o600 && mode !== 0o400) {
    return `has mode ${mode.toString(8).padStart(4, "0")}; it must be 0600 or 0400`;
  }
  if (stats.uid !== uid) {
    return "is not owned by the account that runs the backup";
  }
  return null;
}

/**
 * Parses a credentials file into allowlisted `KEY=value` pairs. Problems name
 * the line number or the key, never a value.
 *
 * @returns {{ entries: [string, string][], problems: string[] }}
 */
export function parseCredentials(text) {
  const entries = [];
  const problems = [];
  const seen = new Set();
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      return;
    }
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.endsWith("\r") ? line.slice(0, -1) : line);
    if (match === null) {
      problems.push(`line ${index + 1} is not a plain KEY=value line`);
      return;
    }
    const [, key, value] = match;
    if (!CREDENTIAL_KEYS.includes(key)) {
      // Never echo the name: a pasted "<key id>=<secret>" line would put the key id in the journal.
      problems.push(`line ${index + 1} names a key that is not allowed (allowed: ${CREDENTIAL_KEYS.join(", ")})`);
    } else if (seen.has(key)) {
      problems.push(`key ${key} appears twice`);
    } else if (value === "" || /[\0-\x1f\x7f]/.test(value) || /^["']/.test(value)) {
      problems.push(`key ${key} has an empty value, a control character, or a leading quote (write the value bare)`);
    } else {
      seen.add(key);
      entries.push([key, value]);
    }
  });
  return { entries, problems };
}

const TIMESPAN_UNITS_MS = Object.freeze({
  us: 0.001, usec: 0.001, ms: 1, msec: 1,
  s: 1000, sec: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
});

/**
 * Parses a time span as `systemctl show` prints it ("4h", "1h 30min",
 * "infinity"). Returns milliseconds, Infinity, or null when unreadable.
 */
export function parseSystemdTimespan(text) {
  const value = String(text).trim();
  if (value === "infinity") {
    return Infinity;
  }
  if (value === "") {
    return null;
  }
  let total = 0;
  for (const part of value.split(/\s+/)) {
    const match = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(part);
    const unitMs = match === null ? undefined : TIMESPAN_UNITS_MS[match[2] === "" ? "s" : match[2]];
    if (unitMs === undefined) {
      return null;
    }
    total += Number(match[1]) * unitMs;
  }
  return total;
}

/** The shipped timer starts one run a day. */
const TIMER_INTERVAL_MS = 86_400_000;

/**
 * Compares the unit's TimeoutStartSec (null when the run is not a systemd
 * service) with the longest one run may take: waiting for a restore drill
 * to give way the lock, the local snapshot, the restic image check and pull,
 * and every destination's budget. Returns warnings that name the numbers, in
 * minutes.
 */
export function startTimeoutWarnings({ unitTimeoutMs, lockWaitMs = 0, localMs, imageMs, budgetsMs }) {
  const minutes = (ms) => Math.ceil(ms / 60_000);
  const budgetsTotal = budgetsMs.reduce((sum, value) => sum + value, 0);
  const needMs = lockWaitMs + localMs + imageMs + budgetsTotal;
  const parts =
    (lockWaitMs > 0 ? `${minutes(lockWaitMs)} min waiting for a restore drill to give way, ` : "") +
    `${minutes(localMs)} min for the local snapshot, ${minutes(imageMs)} min to check and pull the restic image, ` +
    `and ${minutes(budgetsTotal)} min of destination budgets (${budgetsMs.length} destination(s))`;
  const warnings = [];
  if (unitTimeoutMs !== null && unitTimeoutMs < needMs) {
    warnings.push(
      `TimeoutStartSec is ${minutes(unitTimeoutMs)} min, less than the ${minutes(needMs)} min this run may need: ${parts}. ` +
        "If it runs out, systemd stops the run with SIGTERM, and the destination that is running and every later one are recorded as interrupted. " +
        "Raise TimeoutStartSec in confab-backup.service, or lower a CONFAB_DEST_<ID>_BUDGET_MINUTES.",
    );
  }
  if (needMs > TIMER_INTERVAL_MS && (unitTimeoutMs === null || unitTimeoutMs > TIMER_INTERVAL_MS)) {
    warnings.push(
      `This run may need ${minutes(needMs)} min (${parts}), more than a day. ` +
        "If it is still running when the daily timer fires, systemd does not start another run, so that night has no new snapshot.",
    );
  }
  return warnings;
}

/** ops.settleAndStartWorkerd waits this long past the grace period for a cut-short stop to finish. */
const STOP_SETTLE_MARGIN_MS = 10_000;
/** The restart call itself, once the container has stopped. */
const RESTART_CALL_MS = 5_000;

/**
 * The longest a run needs to exit when a signal lands during the workerd stop:
 * wait for the stop to finish (the grace period and 10 s), start workerd,
 * wait for it to answer, post the status to the Workspace (`postMs`, 0 when no
 * token is configured), then send the /fail ping.
 */
export function stopBoundMs({ graceSeconds, healthWaitMs, pingMs, postMs = 0 }) {
  return graceSeconds * 1000 + STOP_SETTLE_MARGIN_MS + RESTART_CALL_MS + healthWaitMs + postMs + pingMs;
}

/**
 * Compares the unit's TimeoutStopSec (null when the run is not a systemd
 * service) with stopBoundMs. When systemd's SIGKILL comes first, the lock stays
 * behind, and workerd stays stopped if the kill lands before the restart.
 */
export function stopTimeoutWarnings({ unitTimeoutMs, graceSeconds, healthWaitMs, pingMs, postMs = 0 }) {
  const boundMs = stopBoundMs({ graceSeconds, healthWaitMs, pingMs, postMs });
  if (unitTimeoutMs === null || unitTimeoutMs >= boundMs) {
    return [];
  }
  const seconds = (ms) => Math.ceil(ms / 1000);
  return [
    `TimeoutStopSec is ${seconds(unitTimeoutMs)} s, less than the ${seconds(boundMs)} s a run needs to exit when a stop lands while workerd is stopping: ` +
      `${graceSeconds + seconds(STOP_SETTLE_MARGIN_MS)} s for the stop to finish, ${seconds(RESTART_CALL_MS)} s to start workerd, ${seconds(healthWaitMs)} s for it to answer, ${postMs > 0 ? `${seconds(postMs)} s to post the status, ` : ""}and ${seconds(pingMs)} s for the ping. ` +
      "If systemd's SIGKILL comes first, workerd can stay stopped and the lock stays behind. " +
      "Raise TimeoutStopSec in confab-backup.service, or lower CONFAB_HEALTH_TIMEOUT_SECONDS or workerd's stop_grace_period.",
  ];
}
