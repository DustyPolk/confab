// Backup destinations: configuration, restic argument lists, failure codes,
// and status.json. Pure: no file, process, or Docker access, so every rule
// here is unit-tested without a daemon. The shell around it is
// scripts/lib/restic.mjs. Design: docs/adr/0009-restic-backup-destinations.md.
//
// Rules that hold throughout:
//   - A secret (repository password, bucket key) is never an argument, never
//     in an error, and never in status.json. Secrets live in files; this
//     module only validates their shape and names keys, never values.
//   - Output from restic and from a remote repository is untrusted. It is
//     parsed into the closed shapes below, matched against fixed patterns to
//     choose a FailureCode, and never printed.
import path from "node:path";

import { COMPOSE_PROJECT_NAME_PATTERN, parsePromotionWeekday } from "./backup.mjs";

export const MAX_DESTINATIONS = 8;
export const DESTINATION_ID_PATTERN = /^[A-Z0-9]{1,16}$/;
export const RESTIC_SNAPSHOT_MOUNT = "/snapshot";
export const RESTIC_REPOSITORY_MOUNT = "/repo";
export const RESTIC_PASSWORD_MOUNT = "/run/secrets/restic-password";
export const RESTIC_CACHE_MOUNT = "/cache";
export const STATUS_FILE_NAME = "status.json";
export const RESTIC_CACHE_DIR_NAME = ".restic-cache";

export const DEFAULT_KEEP = Object.freeze({ daily: 7, weekly: 4, monthly: 6 });
export const DEFAULT_PRUNE_WEEKDAY = 7;
export const DEFAULT_VERIFY_PERCENT = 5;

/** The whole credentials-file allowlist. Any other key stops the run. */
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
  "GOOGLE_ACCESS_TOKEN",
  "RESTIC_REST_USERNAME",
  "RESTIC_REST_PASSWORD",
]);

/** Paths a local repository must never be inside of (or contain). */
export const FORBIDDEN_LOCAL_ROOTS = Object.freeze(["/", "/var/lib/docker"]);

export const FAILURE_CODES = Object.freeze([
  "config_invalid",
  "stop_failed",
  "copy_failed",
  "online_impossible",
  "online_budget_exceeded",
  "reference_missing",
  "commit_failed",
  "repository_unreachable",
  "auth_failed",
  "wrong_password",
  "repository_locked",
  "upload_failed",
  "verify_failed",
  "retention_failed",
  "unknown",
]);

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
]);

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * @typedef {{ kind: "remote"; scheme: "s3"|"b2"|"azure"|"gs"|"rest"; value: string }
 *   | { kind: "local"; path: string }} RepositorySpec
 * @typedef {{
 *   id: string,
 *   repository: RepositorySpec,
 *   passwordFile: string,
 *   credentialsFile: string | null,
 *   options: readonly { key: string, value: string }[],
 *   keep: { daily: number, weekly: number, monthly: number },
 *   pruneWeekday: number,
 *   verifyPercent: number,
 * }} Destination
 */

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

function overlaps(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  const within = (parent, child) => child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
  return within(a, b) || within(b, a);
}

/** Validates one repository string. Returns `{ spec }` or `{ problem }`; a problem never quotes the value. */
export function parseRepository(raw, { forbiddenRoots = [] } = {}) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { problem: "is not set" };
  }
  const value = raw.trim();
  if (value.startsWith("/")) {
    if (!LOCAL_PATH_PATTERN.test(value) || value.split("/").some((part) => part === "..")) {
      return { problem: "is a local path with characters or segments that are not allowed (letters, digits, and . _ + = @ / - only; no ..)" };
    }
    for (const root of [...FORBIDDEN_LOCAL_ROOTS.filter((entry) => entry !== "/"), ...forbiddenRoots]) {
      if (overlaps(value, root)) {
        return { problem: "is a local path inside or around the live data volume, the repository checkout, the backup directory, or Docker's storage" };
      }
    }
    if (path.resolve(value) === "/") {
      return { problem: "must not be the filesystem root" };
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
 * Parses CONFAB_DESTINATIONS and CONFAB_DEST_<ID>_* from an environment.
 * Problems name variables, never values. An unknown CONFAB_DEST_ variable is a
 * problem, so a typo cannot silently turn off an offsite copy.
 *
 * @returns {{ destinations: Destination[], problems: string[], resticImage: string | null, pingUrl: string | null }}
 */
export function parseDestinations(env, { forbiddenRoots = [], defaultResticImage } = {}) {
  const problems = [];
  const destinations = [];
  const listRaw = (env.CONFAB_DESTINATIONS ?? "").trim();
  const ids = listRaw === "" ? [] : listRaw.split(/[\s,]+/).filter((entry) => entry !== "");

  let resticImage = defaultResticImage ?? null;
  const imageRaw = (env.CONFAB_RESTIC_IMAGE ?? "").trim();
  if (imageRaw !== "") {
    if (RESTIC_IMAGE_PATTERN.test(imageRaw)) {
      resticImage = imageRaw;
    } else {
      problems.push("CONFAB_RESTIC_IMAGE must be an image reference pinned by digest (name@sha256:<64 hex>)");
    }
  }

  let pingUrl = null;
  const pingRaw = (env.CONFAB_BACKUP_PING_URL ?? "").trim();
  if (pingRaw !== "") {
    try {
      const parsed = new URL(pingRaw);
      if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username !== "" || parsed.password !== "") {
        throw new Error("scheme or userinfo");
      }
      pingUrl = parsed.href;
    } catch {
      problems.push("CONFAB_BACKUP_PING_URL must be an http or https URL without a user name or password");
    }
  }

  if (ids.length > MAX_DESTINATIONS) {
    problems.push(`CONFAB_DESTINATIONS lists more than ${MAX_DESTINATIONS} destinations`);
  }
  const seen = new Set();
  for (const id of ids) {
    if (!DESTINATION_ID_PATTERN.test(id)) {
      problems.push("CONFAB_DESTINATIONS has an ID that is not 1 to 16 characters of A-Z and 0-9");
    } else if (seen.has(id)) {
      problems.push(`CONFAB_DESTINATIONS lists ${id} twice`);
    }
    seen.add(id);
  }
  for (const key of Object.keys(env)) {
    const match = /^CONFAB_DEST_([A-Z0-9]+)_([A-Z_]+)$/.exec(key);
    if (match === null) {
      continue;
    }
    if (!seen.has(match[1])) {
      problems.push(`${key} is set but ${match[1]} is not in CONFAB_DESTINATIONS`);
    } else if (!DESTINATION_SUFFIXES.includes(match[2])) {
      problems.push(`${key} is not a known destination setting`);
    }
  }

  for (const id of ids) {
    if (!DESTINATION_ID_PATTERN.test(id) || destinations.some((entry) => entry.id === id)) {
      continue;
    }
    const get = (suffix) => env[`CONFAB_DEST_${id}_${suffix}`];
    const name = (suffix) => `CONFAB_DEST_${id}_${suffix}`;
    const before = problems.length;

    const repository = parseRepository(get("REPOSITORY"), { forbiddenRoots });
    if (repository.problem !== undefined) {
      problems.push(`${name("REPOSITORY")} ${repository.problem}`);
    }
    const passwordFile = (get("PASSWORD_FILE") ?? "").trim();
    if (!path.isAbsolute(passwordFile) || /[\0\n,"]/.test(passwordFile)) {
      problems.push(`${name("PASSWORD_FILE")} must be an absolute path (no commas, quotes, or newlines)`);
    }
    const credentialsRaw = (get("CREDENTIALS_FILE") ?? "").trim();
    if (credentialsRaw !== "" && (!path.isAbsolute(credentialsRaw) || /[\0\n,"]/.test(credentialsRaw))) {
      problems.push(`${name("CREDENTIALS_FILE")} must be an absolute path (no commas, quotes, or newlines)`);
    }
    if (credentialsRaw !== "" && repository.spec?.kind === "local") {
      problems.push(`${name("CREDENTIALS_FILE")} is set but a local repository takes no credentials`);
    }
    const scheme = repository.spec?.kind === "remote" ? repository.spec.scheme : null;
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
    let pruneWeekday = DEFAULT_PRUNE_WEEKDAY;
    try {
      pruneWeekday = parsePromotionWeekday(get("PRUNE_WEEKDAY"));
    } catch {
      problems.push(`${name("PRUNE_WEEKDAY")} must be 1 to 7 or a weekday name`);
    }
    const verifyPercent = parseCount(get("VERIFY_PERCENT"), DEFAULT_VERIFY_PERCENT, { min: 0, max: 100 });
    if (verifyPercent === null) {
      problems.push(`${name("VERIFY_PERCENT")} must be a whole number from 0 to 100`);
    }

    if (problems.length === before) {
      destinations.push({
        id,
        repository: repository.spec,
        passwordFile,
        credentialsFile: credentialsRaw === "" ? null : credentialsRaw,
        options: parsedOptions.options,
        keep,
        pruneWeekday,
        verifyPercent,
      });
    }
  }
  return { destinations: problems.length === 0 ? destinations : [], problems, resticImage, pingUrl };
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
      problems.push(`key ${key} is not allowed`);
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

// ---------------------------------------------------------------------------
// restic argument lists and the docker run line
// ---------------------------------------------------------------------------

export function resticHost(projectName) {
  if (!COMPOSE_PROJECT_NAME_PATTERN.test(projectName)) {
    throw new Error("Invalid Compose project name.");
  }
  return `confab-${projectName}`;
}

/** restic's `--time` value for a manifest `createdAt`, in UTC (the container runs with TZ=UTC). */
export function resticTime(createdAt) {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid snapshot creation time.");
  }
  return date.toISOString().slice(0, 19).replace("T", " ");
}

/** The repository argument as the container sees it. */
export function repositoryArgument(destination) {
  return destination.repository.kind === "local" ? RESTIC_REPOSITORY_MOUNT : destination.repository.value;
}

function commonArgs(destination) {
  const args = ["--repo", repositoryArgument(destination), "--password-file", RESTIC_PASSWORD_MOUNT, "--cache-dir", RESTIC_CACHE_MOUNT, "--json"];
  for (const { key, value } of destination.options) {
    args.push("-o", `${key}=${value}`);
  }
  return args;
}

const SNAPSHOT_TAG_PATTERN = /^(?:nightly-\d{4}-\d{2}-\d{2})$/;
const MODE_PATTERN = /^(?:quiesced|online)$/;

export const resticCommands = Object.freeze({
  init: (destination) => [...commonArgs(destination), "init"],
  /** Cheap read of the repository config: proves reach, credentials, and password. */
  probe: (destination) => [...commonArgs(destination), "cat", "config"],
  backup(destination, { projectName, snapshotId, schemaVersion, mode, createdAt }) {
    if (!SNAPSHOT_TAG_PATTERN.test(snapshotId) || !MODE_PATTERN.test(mode) || !Number.isInteger(schemaVersion)) {
      throw new Error("Invalid snapshot identity for a restic backup.");
    }
    return [
      ...commonArgs(destination),
      "backup",
      "--host",
      resticHost(projectName),
      "--time",
      resticTime(createdAt),
      "--tag",
      "confab",
      "--tag",
      `confab-id:${snapshotId}`,
      "--tag",
      `confab-schema:${schemaVersion}`,
      "--tag",
      `confab-mode:${mode}`,
      RESTIC_SNAPSHOT_MOUNT,
    ];
  },
  snapshots: (destination) => [...commonArgs(destination), "snapshots"],
  list(destination, { resticSnapshot }) {
    if (!/^[0-9a-f]{8,64}$/.test(resticSnapshot)) {
      throw new Error("Invalid restic snapshot id.");
    }
    return [...commonArgs(destination), "ls", resticSnapshot];
  },
  check(destination) {
    return [...commonArgs(destination), "check", `--read-data-subset=${destination.verifyPercent}%`];
  },
  forget(destination, { projectName, prune }) {
    return [
      ...commonArgs(destination),
      "forget",
      "--host",
      resticHost(projectName),
      "--tag",
      "confab",
      "--keep-daily",
      String(destination.keep.daily),
      "--keep-weekly",
      String(destination.keep.weekly),
      "--keep-monthly",
      String(destination.keep.monthly),
      ...(prune ? ["--prune"] : []),
    ];
  },
});

/** Whether `weekday` (ISO 1-7) is this destination's prune day. */
export function shouldPrune(destination, weekday) {
  return destination.pruneWeekday === weekday;
}

/**
 * The full `docker run` argument list. Secrets never appear: the password is a
 * read-only file mount, and each credential is passed as `-e KEY` with no
 * value, so Docker copies it from the environment of the docker client the
 * shell starts. Remote repositories run on Docker's default bridge, a local
 * path with no network. `name` lets the caller force-remove the container
 * after a timeout.
 */
export function buildDockerRunArgs(destination, {
  image,
  name,
  uid,
  gid,
  resticArgs,
  cacheDir,
  snapshotDir = null,
  credentialKeys = [],
}) {
  const mount = (source, target, readonly) => {
    if (typeof source !== "string" || !path.isAbsolute(source) || /[,"\0\n]/.test(source)) {
      throw new Error("A restic mount path is not allowed.");
    }
    return ["--mount", `type=bind,source=${source},target=${target}${readonly ? ",readonly" : ""}`];
  };
  const args = [
    "run",
    "--rm",
    "--name",
    name,
    "--user",
    `${uid}:${gid}`,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--network",
    destination.repository.kind === "local" ? "none" : "bridge",
    "-e",
    "TZ=UTC",
    "-e",
    "HOME=/tmp",
    ...mount(destination.passwordFile, RESTIC_PASSWORD_MOUNT, true),
    ...mount(cacheDir, RESTIC_CACHE_MOUNT, false),
  ];
  if (destination.repository.kind === "local") {
    args.push(...mount(destination.repository.path, RESTIC_REPOSITORY_MOUNT, false));
  }
  if (snapshotDir !== null) {
    args.push(...mount(snapshotDir, RESTIC_SNAPSHOT_MOUNT, true));
  }
  for (const key of credentialKeys) {
    if (!CREDENTIAL_KEYS.includes(key)) {
      throw new Error("A credential name is not on the allowlist.");
    }
    args.push("-e", key);
  }
  args.push("--entrypoint", "/usr/bin/restic", image, ...resticArgs);
  return args;
}

// ---------------------------------------------------------------------------
// restic results
// ---------------------------------------------------------------------------

/**
 * What the shell reports about one restic run. Only these fields leave
 * runRestic; stdout and stderr text do not.
 *
 * @typedef {{
 *   exitCode: number | null,
 *   timedOut: boolean,
 *   failureHint: "auth" | "network" | "missing" | null,
 *   snapshotId: string | null,
 *   dataAdded: number | null,
 *   files: { path: string, size: number }[] | null,
 *   snapshotTags: string[][] | null,
 * }} ResticResult
 */

const AUTH_PATTERNS = /access key id|accesskeyid|signaturedoesnotmatch|invalidaccesskey|access ?denied|forbidden|unauthori[sz]ed|authentication|authorization|invalid credentials|\b40[13]\b|invalidauthenticationinfo|auth.*fail/i;
const NETWORK_PATTERNS = /dial tcp|connection refused|no such host|i\/o timeout|no route to host|network is unreachable|tls:|x509|context deadline exceeded|connection reset|unexpected eof|server misbehaving|bucket does not exist|nosuchbucket|container.*not.*found|does not exist/i;

/** Reads restic's retry chatter and error text into a coarse hint, or null. Never returns the text. */
export function classifyFailureText(text) {
  if (AUTH_PATTERNS.test(text)) {
    return "auth";
  }
  if (NETWORK_PATTERNS.test(text)) {
    return "network";
  }
  return null;
}

/**
 * Parses restic's stdout lines (--json) into the closed fields we use.
 * Anything that does not parse or has the wrong type is ignored.
 */
export function parseResticStdout(stdout) {
  let snapshotId = null;
  let dataAdded = null;
  const files = [];
  let sawListing = false;
  let snapshotTags = null;
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (Array.isArray(message)) {
      snapshotTags = message.map((entry) => (Array.isArray(entry?.tags) ? entry.tags.filter((tag) => typeof tag === "string") : []));
      continue;
    }
    if (message === null || typeof message !== "object") {
      continue;
    }
    if (message.message_type === "summary" && typeof message.snapshot_id === "string" && /^[0-9a-f]{8,64}$/.test(message.snapshot_id)) {
      snapshotId = message.snapshot_id;
      dataAdded = Number.isSafeInteger(message.data_added_packed) ? message.data_added_packed : null;
    }
    if (message.struct_type === "node" && message.type === "file" && typeof message.path === "string" && Number.isSafeInteger(message.size)) {
      sawListing = true;
      files.push({ path: message.path, size: message.size });
    }
  }
  return { snapshotId, dataAdded, files: sawListing ? files : null, snapshotTags };
}

/** What the operator should do about each failure code; fixed text, never restic's. */
export const FAILURE_HINTS = Object.freeze({
  config_invalid: "fix the destination settings the message names, then rerun",
  stop_failed: "workerd did not stop cleanly; check the container and rerun",
  copy_failed: "the data copy or restart failed; check the journal",
  online_impossible: "an online snapshot is not possible here",
  online_budget_exceeded: "the online copy took longer than its budget",
  reference_missing: "an object the database references is missing",
  commit_failed: "the local snapshot could not be committed",
  repository_unreachable: "the repository is unreachable or not initialised: check the repository setting, the network, the bucket, and run pnpm backup:init-destination <ID> once",
  auth_failed: "the bucket credentials were refused: check the credentials file and the key's permissions",
  wrong_password: "the password file does not open this repository: restore the right password file",
  repository_locked: "another restic run holds the repository lock: wait, or run restic unlock if no run is active",
  upload_failed: "the upload did not finish; the next run retries it",
  verify_failed: "the uploaded snapshot did not verify: run restic check --read-data and see docs/deployment.md",
  retention_failed: "the upload succeeded but old snapshots could not be pruned",
  unknown: "see the journal",
});

/**
 * Maps one failed restic run to a FailureCode. `stage` is the step that
 * ran: probe, init, backup, verify, or retention.
 *
 * Measured with restic 0.20.0: exit 10 repository missing, 11 locked,
 * 12 wrong password; an unreachable host, bad keys, or a missing bucket do not
 * fail but retry for 15 minutes, so the shell cuts them off at a timeout and
 * the hint comes from the retry text.
 */
export function failureCodeForRestic(result, stage) {
  if (result.exitCode === 12) {
    return "wrong_password";
  }
  if (result.exitCode === 11) {
    return "repository_locked";
  }
  if (result.exitCode === 10) {
    return "repository_unreachable";
  }
  if (result.failureHint === "auth") {
    return "auth_failed";
  }
  if (result.failureHint === "network" || (result.timedOut && stage === "probe")) {
    return "repository_unreachable";
  }
  switch (stage) {
    case "probe":
      return "repository_unreachable";
    case "backup":
    case "init":
      return "upload_failed";
    case "verify":
      return "verify_failed";
    case "retention":
      return "retention_failed";
    default:
      return "unknown";
  }
}

/**
 * Compares restic's listing of an uploaded snapshot with the files the local
 * snapshot holds. Returns problem counts only; listed names are untrusted and
 * are not repeated.
 *
 * @param expected files as `{ path: "manifest.json" | "data/..." | "config/...", size }`
 * @param listed   `{ path: "/snapshot/...", size }` from restic ls
 */
export function compareSnapshotListing(expected, listed) {
  const want = new Map(expected.map((file) => [`${RESTIC_SNAPSHOT_MOUNT}/${file.path}`, file.size]));
  const got = new Map();
  let duplicate = 0;
  for (const file of listed) {
    if (got.has(file.path)) {
      duplicate += 1;
    }
    got.set(file.path, file.size);
  }
  let missing = 0;
  let sizeMismatch = 0;
  for (const [file, size] of want) {
    if (!got.has(file)) {
      missing += 1;
    } else if (got.get(file) !== size) {
      sizeMismatch += 1;
    }
  }
  const extra = [...got.keys()].filter((file) => !want.has(file)).length;
  const problems = [];
  if (missing > 0) problems.push(`${missing} file(s) missing`);
  if (extra > 0) problems.push(`${extra} unexpected file(s)`);
  if (sizeMismatch > 0) problems.push(`${sizeMismatch} file(s) with a different size`);
  if (duplicate > 0) problems.push(`${duplicate} duplicate path(s)`);
  return { ok: problems.length === 0, problems };
}

/** Files a committed snapshot holds, from its manifest and the manifest file's own size. */
export function expectedSnapshotFiles(manifest, manifestSize) {
  return [
    { path: "manifest.json", size: manifestSize },
    ...manifest.data.files.map((file) => ({ path: `data/${file.path}`, size: file.size })),
    ...manifest.config.files.map((file) => ({ path: file.storage, size: file.size })),
    { path: manifest.config.renderedCompose.storage, size: manifest.config.renderedCompose.size },
  ];
}

// ---------------------------------------------------------------------------
// status.json
// ---------------------------------------------------------------------------

/**
 * @typedef {"ok" | "failed"} Outcome
 * @typedef {typeof FAILURE_CODES[number]} FailureCode
 * @typedef {{
 *   lastAttemptAt: string, lastOutcome: Outcome, failureCode: FailureCode | null,
 *   lastSuccessAt: string | null, snapshotId: string | null, bytes: number | null, durationMs: number | null,
 * }} TargetStatus
 * @typedef {{
 *   schemaVersion: 1, updatedAt: string,
 *   local: TargetStatus & { mode: "online" | "quiesced" | null, outageMs: number | null },
 *   destinations: Record<string, TargetStatus & { resticSnapshot: string | null, lastVerifiedAt: string | null }>,
 * }} BackupStatus
 */

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const nullableString = (value) => value === null || (typeof value === "string" && value.length <= 128);
const nullableNumber = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);

function validTarget(target) {
  return (
    target !== null && typeof target === "object" &&
    ISO_PATTERN.test(target.lastAttemptAt) &&
    (target.lastOutcome === "ok" || target.lastOutcome === "failed") &&
    (target.failureCode === null || FAILURE_CODES.includes(target.failureCode)) &&
    (target.lastSuccessAt === null || ISO_PATTERN.test(target.lastSuccessAt)) &&
    nullableString(target.snapshotId) && nullableNumber(target.bytes) && nullableNumber(target.durationMs)
  );
}

/** Reads a status.json text; anything that is not exactly a BackupStatus yields null. */
export function parseStatus(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || value.schemaVersion !== 1 || !ISO_PATTERN.test(value.updatedAt)) {
    return null;
  }
  if (!validTarget(value.local) || !(value.local.mode === null || value.local.mode === "online" || value.local.mode === "quiesced") || !nullableNumber(value.local.outageMs)) {
    return null;
  }
  if (value.destinations === null || typeof value.destinations !== "object") {
    return null;
  }
  for (const [id, target] of Object.entries(value.destinations)) {
    if (!DESTINATION_ID_PATTERN.test(id) || !validTarget(target) || !nullableString(target.resticSnapshot) || !(target.lastVerifiedAt === null || ISO_PATTERN.test(target.lastVerifiedAt))) {
      return null;
    }
  }
  return value;
}

function mergeTarget(previous, attempt, now) {
  const succeeded = attempt.outcome === "ok";
  return {
    lastAttemptAt: now,
    lastOutcome: attempt.outcome,
    failureCode: succeeded ? null : attempt.failureCode,
    lastSuccessAt: succeeded ? now : previous?.lastSuccessAt ?? null,
    snapshotId: succeeded ? attempt.snapshotId ?? null : previous?.snapshotId ?? null,
    bytes: succeeded ? attempt.bytes ?? null : previous?.bytes ?? null,
    durationMs: attempt.durationMs ?? null,
  };
}

/**
 * Builds the next status from the previous one and this run's attempts. A
 * destination not attempted this run (the local backup failed first) keeps its
 * previous entry; one no longer configured is dropped. A failure keeps the
 * last success's time, snapshot id, and size, so a rollback or a stalled
 * destination stays visible.
 *
 * @param {{ outcome: Outcome, failureCode?: FailureCode | null, snapshotId?: string | null, bytes?: number | null, durationMs?: number | null, mode?: "online"|"quiesced"|null, outageMs?: number | null }} local
 * @param {{ id: string, outcome: Outcome, failureCode?: FailureCode | null, snapshotId?: string | null, bytes?: number | null, durationMs?: number | null, resticSnapshot?: string | null, verifiedAt?: string | null }[]} attempts
 */
export function buildStatus({ previous, now, local, attempts, configuredIds }) {
  const destinations = {};
  for (const id of configuredIds) {
    const prior = previous?.destinations?.[id];
    const attempt = attempts.find((entry) => entry.id === id);
    if (attempt === undefined) {
      if (prior !== undefined) {
        destinations[id] = prior;
      }
      continue;
    }
    destinations[id] = {
      ...mergeTarget(prior, attempt, now),
      resticSnapshot: attempt.outcome === "ok" ? attempt.resticSnapshot ?? null : prior?.resticSnapshot ?? null,
      lastVerifiedAt: attempt.verifiedAt ?? prior?.lastVerifiedAt ?? null,
    };
  }
  return {
    schemaVersion: 1,
    updatedAt: now,
    local: {
      ...mergeTarget(previous?.local, local, now),
      mode: local.mode ?? previous?.local?.mode ?? null,
      outageMs: local.outcome === "ok" ? local.outageMs ?? null : previous?.local?.outageMs ?? null,
    },
    destinations,
  };
}

/** The URL for a dead-man's-switch ping: the base on success, `<base>/fail` on failure. */
export function pingUrlFor(base, outcome) {
  if (outcome === "ok") {
    return base;
  }
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/fail`;
  return url.href;
}
