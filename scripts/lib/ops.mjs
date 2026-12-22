// Host-side operations helpers shared by scripts/backup.mjs,
// scripts/restore.mjs, scripts/smoke-production.mjs, and
// scripts/test-backup-restore.mjs.
//
// Everything here uses only Node.js built-ins plus the host's `docker` and
// `docker compose` CLIs. The production image is distroless and has no shell,
// so data copying uses `docker cp` from the stopped workerd container and
// restore ownership/chown uses a short-lived root helper container based on
// the already-pinned Caddy image (Alpine, with /bin/sh, cp, chown, stat).
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { checkServerIdentity } from "node:tls";

import {
  BACKUP_LOCK_FILE,
  COMPOSE_PROJECT_NAME_PATTERN,
  CONFIG_DIR_NAME,
  CONFIG_FILE_DESCRIPTORS,
  DATA_DIR_NAME,
  DEFAULT_BACKUP_DIR,
  DEFAULT_RETENTION,
  MANIFEST_FILE_NAME,
  PINNED_IMAGES,
  RENDERED_COMPOSE_STORAGE,
  DATA_HELPER_LABEL,
  RESTORE_DONE_DIR_NAME,
  RESTORE_PHASE_FILE_NAME,
  RESTORE_RESERVED_NAMES,
  RESTORE_SAFETY_DIR_NAME,
  SNAPSHOT_KINDS,
  STAGING_PREFIX,
  WORKERD_VERSION_LABEL,
  clampConfigFileMode,
  extractWorkerStateLayout,
  getConfigFileDescriptor,
  isSafeSnapshotRelativePath,
  isValidComposeProjectName,
  parseJsonc,
  parseSnapshotId,
  validateManifest,
  printable,
} from "./backup.mjs";
import { parseComposeYaml, validateEnvFileForCompose } from "./compose.mjs";

export { PINNED_IMAGES, WORKERD_VERSION_LABEL };

const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;
const COPY_TIMEOUT_MS = 3_600_000;
const MAX_ERROR_OUTPUT = 4_000;
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off", ""]);

// ---------------------------------------------------------------------------
// Logging and errors
// ---------------------------------------------------------------------------

let outputGuarded = false;

/**
 * Keeps a closed terminal or pipe from ending the process. A write to a
 * closed pipe or a hung-up terminal fails with EPIPE or EIO as an 'error'
 * event, and an unhandled one would end a backup with its lock held and
 * workerd perhaps stopped. Lines that cannot be written are dropped.
 */
function guardOutputStreams() {
  if (outputGuarded) {
    return;
  }
  outputGuarded = true;
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", () => {});
  }
}

/** Creates a prefixed line logger; warnings and errors go to stderr. A failed write never throws. */
export function createLogger(scope) {
  guardOutputStreams();
  const prefix = `[${scope}]`;
  // Messages can quote a manifest, a repository or Compose: every line is made printable before it is written.
  const write = (stream, text) => {
    const lines = String(text).split("\n").map((line) => printable(line));
    try {
      stream.write(`${prefix} ${lines.join("\n")}\n`);
    } catch {
      // The terminal or pipe is gone; see guardOutputStreams.
    }
  };
  return {
    info(message) {
      write(process.stdout, message);
    },
    warn(message) {
      write(process.stderr, `warning: ${message}`);
    },
    error(message) {
      write(process.stderr, `error: ${message}`);
    },
  };
}

/** Formats an error for operator-facing output without leaking stack noise. */
export function formatError(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function trimOutput(text) {
  const value = typeof text === "string" ? text.trim() : "";
  if (value.length <= MAX_ERROR_OUTPUT) {
    return value;
  }
  return `…${value.slice(-MAX_ERROR_OUTPUT)}`;
}

function commandFailure(command, args, result) {
  const parts = [`Command failed (exit ${String(result.status)}): ${command} ${args.join(" ")}`];
  if (result.error instanceof Error) {
    parts.push(`spawn error: ${result.error.message}`);
  }
  if (result.stdout && result.stdout.trim() !== "") {
    parts.push(`--- stdout ---\n${trimOutput(result.stdout)}`);
  }
  if (result.stderr && result.stderr.trim() !== "") {
    parts.push(`--- stderr ---\n${trimOutput(result.stderr)}`);
  }
  return new Error(parts.join("\n"));
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

let childrenInOwnSession = false;

/**
 * From now on, every command `run` starts gets a session of its own, so a
 * Ctrl-C in the terminal (or any signal sent to this process group) reaches
 * this process and not the docker client it is waiting on. A restore calls
 * this: a docker compose up or data helper cut short leaves containers
 * Created and the stack down, and only the restore can finish or roll back
 * what it started. A signal still reaches the restore's handler once the
 * command returns.
 */
export function runChildrenInOwnSession() {
  childrenInOwnSession = true;
}

/** Writes one byte to file descriptor 3, closes it, and only then becomes the command in its arguments. */
const MARK_THEN_EXEC = 'printf s >&3 && exec 3>&- && exec "$@"';
const GROUP_SIGNALS = new Set(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]);

/**
 * spawnSync for a command in a session of its own. A new process is still in
 * this process group until it calls setsid, so a Ctrl-C in that instant ends
 * it before it runs anything, and node reports that just as it does a command
 * the signal cut short. The shell tells the two apart: its byte is sent before
 * the command can start, so with no byte the command never ran, and starting
 * it is not a second run. If node was still writing `input` to it, node reports
 * EPIPE besides the signal; the next start gets all of `input` again. Anything
 * else, a byte or any other spawn error such as a timeout, is the command's
 * result and is never tried again.
 */
function spawnSyncInOwnSession(command, args, options) {
  for (;;) {
    const result = spawnSync("/bin/sh", ["-c", MARK_THEN_EXEC, command, command, ...args], {
      ...options,
      detached: true,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const neverRan = result.output?.[3] === "" && GROUP_SIGNALS.has(result.signal);
    if (neverRan && (!result.error || result.error.code === "EPIPE")) {
      continue;
    }
    if (result.error) {
      // Name the command, not the shell: "spawnSync docker ETIMEDOUT".
      result.error.message = result.error.message.replace("/bin/sh", () => command);
    }
    return result;
  }
}

/**
 * Runs a command synchronously, throwing on failure unless allowFailure is set.
 * A command ended by a signal fails with 128 plus the signal number: it did
 * not finish, so a copy it was making may be partial.
 */
export function run(command, args, options = {}) {
  const result = (childrenInOwnSession ? spawnSyncInOwnSession : spawnSync)(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    input: options.input,
    maxBuffer: 256 * 1024 * 1024,
    timeout: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    killSignal: options.killSignal ?? "SIGTERM",
  });
  if (result.error && options.allowFailure !== true) {
    throw commandFailure(command, args, result);
  }
  if (result.status !== 0 && options.allowFailure !== true) {
    throw commandFailure(command, args, result);
  }
  return {
    status: result.status ?? (result.signal !== null ? 128 + (os.constants.signals[result.signal] ?? 0) : 1),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

/** Runs a docker CLI command. */
export function docker(args, options = {}) {
  return run("docker", args, options);
}

/** Promise-based sleep used by polling helpers. */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls an async predicate until it returns a defined truthy value or times out. */
export async function poll(check, description, timeoutMs = 30_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const value = await check();
      if (value !== undefined && value !== false && value !== null) {
        return value;
      }
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${description}${lastError ? `: ${formatError(lastError)}` : ""}`,
      );
    }
    await sleep(intervalMs);
  }
}

export function parseBooleanEnv(value, fallback = false) {
  if (value === undefined || value === null) {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }
  throw new Error(`Invalid boolean value ${JSON.stringify(value)}.`);
}

function parsePositiveNumber(value, fallback, name) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const numeric = Number(String(value).trim());
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new Error(`${name} must be a positive number; got ${JSON.stringify(value)}.`);
  }
  return numeric;
}

function parsePositiveInteger(value, fallback, name) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const numeric = Number(String(value).trim());
  if (!Number.isInteger(numeric) || numeric < 1) {
    throw new Error(`${name} must be a positive integer; got ${JSON.stringify(value)}.`);
  }
  return numeric;
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

export function pathExists(target) {
  return fs.existsSync(target);
}

export function requireFile(target, label) {
  let stats;
  try {
    stats = fs.statSync(target);
  } catch {
    throw new Error(`${label} not found at ${target}.`);
  }
  if (!stats.isFile()) {
    throw new Error(`${label} at ${target} is not a regular file.`);
  }
  return stats;
}

export function requireDirectory(target, label) {
  let stats;
  try {
    stats = fs.statSync(target);
  } catch {
    throw new Error(`${label} not found at ${target}.`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${label} at ${target} is not a directory.`);
  }
  return stats;
}

export function ensureDirectory(dirPath, mode = 0o755) {
  fs.mkdirSync(dirPath, { recursive: true, mode });
}

export function readJsonFile(filePath, label = filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Could not parse ${label} as JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function writeJsonFile(filePath, value, mode = 0o600) {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}

/**
 * Writes through a temporary file and a rename, so readers see the old or the
 * new file and never a partial one. With `owner`, the temporary file gets that
 * owner before the rename (see setFileOwner), so a failure leaves the old file.
 */
export function writeFileAtomic(filePath, data, mode = 0o644, { owner = null, helperImage = null } = {}) {
  const dir = path.dirname(path.resolve(filePath));
  ensureDirectory(dir);
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    fs.writeFileSync(tempPath, data, { mode });
    fs.chmodSync(tempPath, mode);
    if (owner !== null) {
      setFileOwner(tempPath, owner, { helperImage });
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup of a failed atomic write.
    }
    throw error;
  }
}

/**
 * Gives a host file the owner `uid:gid`. Only root may chown to a group it is
 * not in, and workerd reads the env file through group 65532, so an operator
 * in the docker group who is not root needs the pinned root helper container:
 * no network, only CAP_CHOWN, and only this one file mounted.
 */
export function setFileOwner(filePath, { uid, gid }, { helperImage }) {
  const stats = fs.statSync(filePath);
  if (stats.uid === uid && stats.gid === gid) {
    return;
  }
  try {
    fs.chownSync(filePath, uid, gid);
    return;
  } catch (error) {
    if (!(error && error.code === "EPERM") || helperImage === null) {
      throw error;
    }
  }
  const owner = `${uid}:${gid}`;
  const result = docker(
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "0:0",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "CHOWN",
      "-v",
      `${path.resolve(filePath)}:/target`,
      "--entrypoint",
      "/bin/sh",
      helperImage,
      "-c",
      'chown "$1" /target && stat -c "%u:%g" /target',
      "sh",
      owner,
    ],
    { allowFailure: true, timeoutMs: 120_000 },
  );
  if (result.status !== 0 || result.stdout.trim() !== owner) {
    throw new Error(
      `the helper image ${helperImage} could not set owner ${owner} on ${filePath}: ` +
        `${trimOutput(result.stderr) || trimOutput(result.stdout) || `helper exited ${String(result.status)}`}`,
    );
  }
}

/**
 * Gives every entry under `root` (and `root`) the owner `uid:gid`, never
 * following a symbolic link. Walks in this process first, which works for root;
 * for an account that is not root, the same pinned root helper as
 * setFileOwner runs `chown -R -h` with CAP_CHOWN only and `root` mounted.
 * The helper cannot read what only the previous owner could, so the entries
 * must be readable to everyone (the online snapshot's are: files 0644, directories 0755).
 */
export function chownTree(root, { uid, gid }, { helperImage }) {
  const walk = (entry) => {
    fs.lchownSync(entry, uid, gid);
    if (fs.lstatSync(entry).isDirectory()) {
      for (const name of fs.readdirSync(entry)) {
        walk(path.join(entry, name));
      }
    }
  };
  try {
    walk(root);
    return;
  } catch (error) {
    if (!(error && (error.code === "EPERM" || error.code === "EACCES")) || helperImage === null) {
      throw error;
    }
  }
  const owner = `${uid}:${gid}`;
  const result = docker(
    [
      "run", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN",
      "--security-opt", "no-new-privileges", "-v", `${path.resolve(root)}:/target`,
      "--entrypoint", "/bin/sh", helperImage, "-c", 'chown -R -h "$1" /target && stat -c "%u:%g" /target', "sh", owner,
    ],
    { allowFailure: true, timeoutMs: 600_000 },
  );
  if (result.status !== 0 || result.stdout.trim() !== owner) {
    throw new Error(
      `the helper image ${helperImage} could not set owner ${owner} on ${root}: ` +
        `${trimOutput(result.stderr) || trimOutput(result.stdout) || `helper exited ${String(result.status)}`}`,
    );
  }
}

export function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

export function sha256Text(text) {
  return sha256Buffer(Buffer.from(text, "utf8"));
}

export function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

/** Recursively lists regular files under `rootDir` as POSIX relative paths. */
export function listFilesRecursive(rootDir) {
  const files = [];
  const visit = (currentDir, relativeDir) => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const absolute = path.join(currentDir, entry.name);
      const relative = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(`Unexpected symbolic link in data/snapshot directory: ${absolute}`);
      }
      if (entry.isDirectory()) {
        visit(absolute, relative);
      } else if (entry.isFile()) {
        files.push(relative);
      } else {
        throw new Error(`Unexpected filesystem entry in data/snapshot directory: ${absolute}`);
      }
    }
  };
  visit(rootDir, "");
  files.sort();
  return files;
}

export function listTopLevelEntries(rootDir) {
  return fs
    .readdirSync(rootDir, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
}

/**
 * Resolves a path to its real location. For a path that does not exist yet,
 * the deepest ancestor that exists is resolved and the rest appended, so a
 * symlink above the missing part is still followed.
 */
export function realOrResolved(target) {
  const absolute = path.resolve(target);
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return absolute;
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

// ---------------------------------------------------------------------------
// Configuration resolution
// ---------------------------------------------------------------------------

/**
 * Resolves host-side backup/restore configuration from environment variables.
 * `CONFAB_BACKUP_DIR` defaults to /var/backups/confab. Relative paths in
 * explicit environment values resolve against the current working directory;
 * built-in defaults resolve against the repository root.
 */
export function resolveOpsConfig({ env = process.env, defaultRepoRoot } = {}) {
  if (typeof defaultRepoRoot !== "string" || defaultRepoRoot.length === 0) {
    throw new Error("resolveOpsConfig requires defaultRepoRoot.");
  }
  const repoRoot = path.resolve(env.CONFAB_REPO_ROOT || defaultRepoRoot);
  const composeFile = env.CONFAB_COMPOSE_FILE
    ? path.resolve(env.CONFAB_COMPOSE_FILE)
    : path.join(repoRoot, "compose.yaml");
  const envFile = env.CONFAB_ENV_FILE
    ? path.resolve(env.CONFAB_ENV_FILE)
    : path.join(repoRoot, "env", "production.env");
  const backupDir = env.CONFAB_BACKUP_DIR
    ? path.resolve(env.CONFAB_BACKUP_DIR)
    : DEFAULT_BACKUP_DIR;
  const projectOverride =
    typeof env.CONFAB_PROJECT === "string" && env.CONFAB_PROJECT.trim() !== ""
      ? env.CONFAB_PROJECT.trim()
      : null;
  if (projectOverride !== null) {
    assertValidComposeProjectName(projectOverride, "CONFAB_PROJECT");
  }
  return {
    repoRoot,
    composeFile,
    envFile,
    backupDir,
    projectOverride,
    allowImageMismatch: parseBooleanEnv(env.CONFAB_ALLOW_IMAGE_MISMATCH, false),
    healthUrl: typeof env.CONFAB_HEALTH_URL === "string" && env.CONFAB_HEALTH_URL.trim() !== "" ? env.CONFAB_HEALTH_URL.trim() : null,
    healthCaPath: env.CONFAB_HEALTH_CA ? path.resolve(env.CONFAB_HEALTH_CA) : null,
    healthTimeoutMs: parsePositiveNumber(
      env.CONFAB_HEALTH_TIMEOUT_SECONDS,
      60,
      "CONFAB_HEALTH_TIMEOUT_SECONDS",
    ) * 1000,
    backupDateOverride:
      typeof env.CONFAB_BACKUP_DATE === "string" && env.CONFAB_BACKUP_DATE.trim() !== ""
        ? env.CONFAB_BACKUP_DATE.trim()
        : null,
    promotionWeekdayRaw: env.CONFAB_WEEKLY_PROMOTION_WEEKDAY,
    keepNightly: parsePositiveInteger(
      env.CONFAB_RETENTION_NIGHTLY,
      DEFAULT_RETENTION.nightly,
      "CONFAB_RETENTION_NIGHTLY",
    ),
    keepWeekly: parsePositiveInteger(
      env.CONFAB_RETENTION_WEEKLY,
      DEFAULT_RETENTION.weekly,
      "CONFAB_RETENTION_WEEKLY",
    ),
    restoreSnapshotOverride:
      typeof env.CONFAB_RESTORE_SNAPSHOT === "string" && env.CONFAB_RESTORE_SNAPSHOT.trim() !== ""
        ? env.CONFAB_RESTORE_SNAPSHOT.trim()
        : null,
    helperImageOverride:
      typeof env.CONFAB_HELPER_IMAGE === "string" && env.CONFAB_HELPER_IMAGE.trim() !== ""
        ? env.CONFAB_HELPER_IMAGE.trim()
        : null,
    copyTimeoutMs: parsePositiveNumber(
      env.CONFAB_COPY_TIMEOUT_SECONDS,
      COPY_TIMEOUT_MS / 1000,
      "CONFAB_COPY_TIMEOUT_SECONDS",
    ) * 1000,
  };
}

const COMPOSE_ENV_KEYS = ["CONFAB_ENV_FILE", "CONFAB_HTTP_BIND", "CONFAB_HTTPS_BIND"];

// ---------------------------------------------------------------------------
// Running Compose
//
// Every Compose command runs the way an operator's plain `docker compose`
// does: from the directory that holds compose.yaml, with no `-f`, so Compose
// itself chooses the files (COMPOSE_FILE from the env file, or compose.yaml
// plus any compose.override.yaml). The scripts pass `--env-file` where the
// operator relies on the `.env` link, and assertComposeProjectLayout keeps the two
// the same file. There is no second way the file set is chosen.
// ---------------------------------------------------------------------------

export const EMAIL_OVERRIDE_FILE_NAME = "compose.email.yaml";
const COMPOSE_FILE_NAME = "compose.yaml";

/**
 * The directory every Compose command runs from: the real path of the one that
 * holds compose.yaml, so Compose renders the real paths the scripts check.
 */
export function composeProjectDir(config) {
  return realOrResolved(path.dirname(config.composeFile));
}

/**
 * Throws unless a plain `docker compose` run from the project directory reads
 * the same Compose file and env file these scripts do. Checks only paths, so a
 * restore can call it before it writes anything.
 */
export function assertComposeProjectLayout(config) {
  if (path.basename(config.composeFile) !== COMPOSE_FILE_NAME) {
    throw new Error(
      `The Compose file must be named ${COMPOSE_FILE_NAME} (found ${config.composeFile}). The scripts run docker compose from its directory ` +
        `without -f, the way an operator does, and Compose looks only for ${COMPOSE_FILE_NAME} there.`,
    );
  }
  const dotEnv = path.join(composeProjectDir(config), ".env");
  let stats;
  try {
    stats = fs.lstatSync(dotEnv);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  // On a new host the env file does not exist until the restore writes it, so
  // a correct link still dangles: compare where it points, not what it opens.
  const linkTarget = stats.isSymbolicLink() ? path.resolve(path.dirname(dotEnv), fs.readlinkSync(dotEnv)) : null;
  if (linkTarget === null || realOrResolved(linkTarget) !== realOrResolved(config.envFile)) {
    throw new Error(dotEnvMismatchMessage(config, dotEnv, linkTarget));
  }
}

// The fix depends on which file holds the install's settings, which the
// scripts cannot know. Only an env file inside the project directory gets a
// command that relinks .env; one elsewhere may be a temporary or test file.
function dotEnvMismatchMessage(config, dotEnv, linkTarget) {
  const projectDir = composeProjectDir(config);
  const lines = [
    `${dotEnv} exists but is not a link to the env file ${config.envFile}.`,
    `A plain docker compose reads ${dotEnv}; these scripts read ${config.envFile}. With two files the two would run different`,
    "settings (CONFAB_HTTP_BIND and CONFAB_HTTPS_BIND, for example), so the scripts stop here.",
  ];
  if (linkTarget !== null) {
    lines.push(`${dotEnv} links to ${linkTarget}. If that is this install's env file, run the scripts with CONFAB_ENV_FILE=${linkTarget}.`);
  } else if (pathInside(projectDir, config.envFile)) {
    lines.push(
      `If ${config.envFile} is this install's env file, merge the two:`,
      `  1. Copy every setting you still need from ${dotEnv} into ${config.envFile}.`,
      `  2. Run: rm ${dotEnv} && ln -s ${path.relative(projectDir, config.envFile)} ${dotEnv}`,
    );
  } else {
    lines.push(
      `${config.envFile} is outside ${projectDir}. If it is this install's env file, copy what you still need from ${dotEnv} into it`,
      `and make ${dotEnv} a link to it. If it is not, leave ${dotEnv} alone and set CONFAB_ENV_FILE to the file this install uses.`,
    );
  }
  return lines.join("\n");
}

/**
 * True when the project directory has no `.env`, so a plain `docker compose`
 * there would stop at CONFAB_DOMAIN. The scripts still work; they pass
 * --env-file.
 */
export function dotEnvMissing(config) {
  return !fs.existsSync(path.join(composeProjectDir(config), ".env"));
}

function assertComposeProjectReady(config, { skipEnvFileCheck = false } = {}) {
  assertComposeProjectLayout(config);
  if (!fs.existsSync(config.composeFile)) {
    // Without it Compose would search the parent directories for another one.
    throw new Error(`The Compose file ${config.composeFile} does not exist.`);
  }
  if (!skipEnvFileCheck) {
    assertEnvFileAcceptable(config, "");
  }
}

/** Throws when the env file in place has Compose settings the scripts refuse. */
export function assertEnvFileAcceptable(config, suffix) {
  const envText = readEnvTextIfPresent(config.envFile);
  if (envText !== null) {
    const check = validateEnvFileForCompose(envText, { envFile: path.resolve(config.envFile) });
    if (!check.ok) {
      throw new Error(`The env file ${config.envFile} has Compose settings the scripts refuse${suffix}:\n- ${check.problems.join("\n- ")}`);
    }
  }
}

function readEnvTextIfPresent(envFile) {
  try {
    return fs.readFileSync(envFile, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * The project name the compose.yaml in place names, before a restore replaces
 * it, or null when there is no such file or it names none this parser reads.
 * That file is the operator's, so it decides which project a restore acts on.
 */
export function composeProjectNameInPlace(config) {
  let text;
  try {
    text = fs.readFileSync(config.composeFile, "utf8");
  } catch {
    return null;
  }
  try {
    const name = parseComposeYaml(text).name;
    return typeof name === "string" && isValidComposeProjectName(name) ? name : null;
  } catch {
    return null;
  }
}

export function assertValidComposeProjectName(projectName, label = "Compose project name") {
  if (!isValidComposeProjectName(projectName)) {
    throw new Error(
      `Invalid ${label} ${JSON.stringify(projectName)}: must match Docker Compose's safe project-name pattern (${COMPOSE_PROJECT_NAME_PATTERN.source}).`,
    );
  }
  return projectName;
}

/**
 * True when some line of the env file sets SMTP_HOST to a non-empty value in
 * any of the forms workerd reads: `=` or `:`, `export`, leading whitespace.
 * workerd and Compose parse env files differently, so this over-matches on
 * purpose: it only decides whether to print a warning.
 */
function envFileSetsSmtpHost(envText) {
  return /^[ \t]*(?:export[ \t]+)?SMTP_HOST[ \t]*[:=][ \t]*(?!["']?[ \t]*(?:["']|#|$))\S/m.test(envText);
}

/** True when the rendered configuration attaches workerd to the egress network. */
export function renderedHasEmailRoute(rendered) {
  const networks = rendered?.services?.workerd?.networks;
  return Array.isArray(networks) ? networks.includes("egress") : Object.hasOwn(networks ?? {}, "egress");
}

/**
 * A warning for an env file that turns email on while Compose renders the
 * stack without compose.email.yaml, which leaves workerd with no route to the
 * mail server. Names the settings only, never their values.
 */
export function emailRouteWarning(config, rendered) {
  const envText = readEnvTextIfPresent(config.envFile);
  if (envText === null || !envFileSetsSmtpHost(envText) || renderedHasEmailRoute(rendered)) {
    return null;
  }
  return [
    `Email is configured (SMTP_HOST is set in ${config.envFile}), but the stack runs without ${EMAIL_OVERRIDE_FILE_NAME},`,
    "so workerd has no route to the mail server: invite emails fail and reset emails are never sent.",
    `To turn the route on for good, add this line to ${config.envFile}:`,
    `  COMPOSE_FILE=${COMPOSE_FILE_NAME}:${EMAIL_OVERRIDE_FILE_NAME}`,
    `then run this from ${composeProjectDir(config)}:`,
    "  docker compose up -d",
  ].join("\n");
}

export function composeArgs(config, projectName, args) {
  const full = ["compose"];
  if (projectName !== undefined && projectName !== null && projectName !== "") {
    assertValidComposeProjectName(projectName);
    full.push("-p", projectName);
  }
  // Caddy's CONFAB_DOMAIN and CONFAB_ACME_EMAIL are interpolated by Compose,
  // so Compose must read the same env file workerd gets.
  full.push("--env-file", config.envFile, ...args);
  return full;
}

/**
 * The environment for a Compose command. It adds nothing an operator's shell
 * would not have: an operator-set CONFAB_ENV_FILE is only made absolute, and
 * an unset one stays unset, so a CONFAB_ENV_FILE line in the env file reaches
 * the scripts' render exactly as it reaches a plain `docker compose`.
 */
function composeEnv(config, extra = {}) {
  // Compose resolves relative paths against PWD when PWD names the directory
  // it runs in, so a caller's PWD through a symlink would render paths the
  // scripts, which use real paths, do not expect.
  const env = { ...extra, PWD: composeProjectDir(config) };
  if (env.CONFAB_ENV_FILE === undefined && typeof process.env.CONFAB_ENV_FILE === "string" && process.env.CONFAB_ENV_FILE !== "") {
    env.CONFAB_ENV_FILE = config.envFile;
  }
  return env;
}

function shellWord(word) {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/**
 * The shell command that runs this Compose command by hand, from any
 * directory, with the Compose-level settings (env file path, binds) the
 * scripts passed, so it renders what the scripts rendered.
 */
export function composeCommandLine(config, projectName, args, extraEnv = {}) {
  const env = composeEnv(config, extraEnv);
  const prefix = COMPOSE_ENV_KEYS.filter((key) => typeof env[key] === "string" && env[key] !== "")
    .map((key) => `${key}=${shellWord(env[key])} `)
    .join("");
  return `cd ${shellWord(composeProjectDir(config))} && ${prefix}docker ${composeArgs(config, projectName, args).map(shellWord).join(" ")}`;
}

/**
 * The read-only command that renders a restore's configuration from the
 * snapshot's own copies of compose.yaml and the env file, from the project
 * directory and with the same file set. It still works after a rollback has
 * put the previous files back.
 */
export function snapshotComposeCommandLine(config, { composeFile, envFile, emailOverride }, extraEnv = {}) {
  const env = composeEnv(config, extraEnv);
  const prefix = COMPOSE_ENV_KEYS.filter((key) => typeof env[key] === "string" && env[key] !== "")
    .map((key) => `${key}=${shellWord(env[key])} `)
    .join("");
  const projectDir = composeProjectDir(config);
  const files = ["-f", composeFile, ...(emailOverride ? ["-f", path.join(projectDir, EMAIL_OVERRIDE_FILE_NAME)] : [])];
  const args = ["compose", "--project-directory", projectDir, ...files, "--env-file", envFile, "config", "-q"];
  return `cd ${shellWord(projectDir)} && ${prefix}docker ${args.map(shellWord).join(" ")}`;
}

// Compose's warnings and errors, as it prints them without a terminal
// (`time=... level=warning msg=...`, measured with Compose 5.8.1) or with one
// (`WARN[0000] ...`). Progress lines such as "Container x Started" are not.
const COMPOSE_WARNING_LINE = /\blevel=(?:warning|error|fatal)\b|^(?:WARN|ERRO|FATA)\[/;
const composeLogger = createLogger("compose");

/**
 * Runs one Compose command. Compose parses the whole env file and its
 * messages can quote any part of it (an unterminated quote, a `${x:?message}`,
 * a `$name` it could not expand), so its stderr never reaches a result, a
 * thrown error, or a log. Instead, a failure, or a success on which Compose
 * warned, carries a notice with the line count and a read-only command
 * (`docker compose config -q`) that shows the same configuration messages;
 * a warning on success is also logged. stdout is returned on success only,
 * for `config` output. `options.handRun` replaces that command and names what
 * it renders, for a configuration that may not stay in place.
 */
export function runCompose(config, projectName, args, options = {}) {
  // skipEnvFileCheck is for a restore's rollback only: it restarts the stack
  // with the env file the restore's pre-flight already checked.
  assertComposeProjectReady(config, { skipEnvFileCheck: options.skipEnvFileCheck === true });
  const fullArgs = composeArgs(config, projectName, args);
  const result = docker(fullArgs, {
    input: options.input,
    timeoutMs: options.timeoutMs,
    cwd: composeProjectDir(config),
    env: composeEnv(config, options.env),
    allowFailure: true,
  });
  const failed = result.error !== undefined || result.status !== 0;
  const lines = result.stderr.split("\n").filter((line) => line.trim() !== "");
  const warnings = lines.filter((line) => COMPOSE_WARNING_LINE.test(line)).length;
  const handRun = options.handRun ?? {
    command: composeCommandLine(config, projectName, ["config", "-q"], options.env),
    subject: "this configuration",
  };
  let notice = "";
  if (failed) {
    notice =
      `Compose's output (${plural(lines.length, "line")}) is not shown, because Compose can quote text from the env file. ` +
      `To see what Compose says about ${handRun.subject} without changing anything, run: ${handRun.command}`;
  } else if (warnings > 0) {
    notice =
      `Compose printed ${plural(warnings, "warning line")}, not shown because Compose can quote text from the env file; ` +
      `a value cut short at a $ is the usual cause. To see them without changing anything, run: ${handRun.command}`;
    composeLogger.warn(notice);
  }
  if (failed && options.allowFailure !== true) {
    const spawnError = result.error instanceof Error ? ` (${result.error.message})` : "";
    throw new Error(`docker compose ${args.join(" ")} failed (exit ${String(result.status)})${spawnError}. ${notice}`);
  }
  return { status: result.status, stdout: failed ? "" : result.stdout, stderr: notice };
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * Renders the Compose configuration as JSON, as a plain `docker compose` in
 * the project directory resolves it, project name included (no `-p`). Throws
 * when `projectName` is given and differs, so the scripts never act on a
 * project other than the one the operator's own commands reach. Returns the
 * parsed config, the project name, and the raw JSON text.
 */
export function renderCompose(config, { projectName = config.projectOverride, env, handRun } = {}) {
  const result = runCompose(config, null, ["config", "--format", "json"], {
    allowFailure: true,
    env,
    handRun,
  });
  if (result.status !== 0) {
    throw new Error(`Could not render the Compose configuration (${config.composeFile}). ${result.stderr}`);
  }
  let rendered;
  try {
    rendered = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `docker compose config returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const plainProject = assertValidComposeProjectName(rendered.name, "rendered Compose project name");
  if (projectName !== undefined && projectName !== null && projectName !== plainProject) {
    throw new Error(
      `The scripts were asked to act on Compose project ${projectName}, but a plain docker compose in ${composeProjectDir(config)} ` +
        `acts on ${plainProject} (the name: in ${COMPOSE_FILE_NAME}, or COMPOSE_PROJECT_NAME in this shell). ` +
        `Make them agree: set name: ${projectName} in ${COMPOSE_FILE_NAME}, or unset CONFAB_PROJECT and COMPOSE_PROJECT_NAME.`,
    );
  }
  return { rendered, projectName: plainProject, rawText: result.stdout, notice: result.stderr };
}

/** Records the Compose-level environment that affects backup/restore paths. */
export function collectComposeEnv(env = process.env) {
  const values = {};
  for (const key of COMPOSE_ENV_KEYS) {
    if (typeof env[key] === "string" && env[key].trim() !== "") {
      values[key] = env[key].trim();
    }
  }
  return values;
}

/** True when `child` is `parent` or inside it (resolved real paths). */
export function pathInside(parent, child) {
  const resolvedParent = realOrResolved(parent);
  const resolvedChild = realOrResolved(child);
  return resolvedChild === resolvedParent || resolvedChild.startsWith(`${resolvedParent}${path.sep}`);
}

// ---------------------------------------------------------------------------
// Docker container and image helpers
// ---------------------------------------------------------------------------

export function assertDockerAvailable() {
  const result = docker(["version", "--format", "{{.Server.Version}}"], { allowFailure: true });
  if (result.status !== 0) {
    throw new Error(
      `Docker is not available: ${trimOutput(result.stderr) || "docker version failed"}. The host-side backup/restore scripts require Docker access.`,
    );
  }
  const compose = docker(["compose", "version"], { allowFailure: true });
  if (compose.status !== 0) {
    throw new Error(
      `Docker Compose is not available: ${trimOutput(compose.stderr) || "docker compose version failed"}.`,
    );
  }
  return result.stdout.trim();
}

/** Docker's storage root (`docker info`), or null when it cannot be read. */
export function dockerRootDir() {
  const result = docker(["info", "--format", "{{.DockerRootDir}}"], { allowFailure: true, timeoutMs: 30_000 });
  const root = result.status === 0 ? result.stdout.trim() : "";
  return path.isAbsolute(root) ? root : null;
}

/** Inspects a local Docker image by reference; returns null when absent. */
export function inspectImage(ref) {
  const result = docker(["image", "inspect", ref], { allowFailure: true });
  if (result.status !== 0) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  return Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : null;
}

export function imageInfo(ref) {
  const inspected = inspectImage(ref);
  if (inspected === null) {
    return null;
  }
  return {
    ref,
    id: typeof inspected.Id === "string" ? inspected.Id : null,
    created: typeof inspected.Created === "string" ? inspected.Created : null,
    labels: inspected.Config?.Labels ?? {},
    repoDigests: Array.isArray(inspected.RepoDigests) ? inspected.RepoDigests : [],
    os: inspected.Os ?? null,
    architecture: inspected.Architecture ?? null,
  };
}

export function listComposeContainers(projectName, service) {
  assertValidComposeProjectName(projectName);
  const args = ["ps", "-aq", "--filter", `label=com.docker.compose.project=${projectName}`];
  if (service !== undefined) {
    args.push("--filter", `label=com.docker.compose.service=${service}`);
  }
  const result = docker(args);
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Throws when the Compose project has containers that Compose created from a
 * directory other than this install's project directory. They belong to
 * another stack, which the restore would fill with this data and whose
 * containers `up --remove-orphans` would remove. A container without the
 * label cannot be shown to be this install's, so it counts as another's.
 */
export function assertProjectIsThisInstall(config, projectName, suffix) {
  assertValidComposeProjectName(projectName);
  const projectDir = composeProjectDir(config);
  const result = docker([
    "ps",
    "-a",
    "--filter",
    `label=com.docker.compose.project=${projectName}`,
    "--format",
    '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}',
  ]);
  const others = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    const [name, workingDir = ""] = line.split("\t");
    if (workingDir === "") {
      others.push(`${JSON.stringify(name)} (no working directory label)`);
    } else if (realOrResolved(workingDir) !== projectDir) {
      others.push(`${JSON.stringify(name)} (from ${JSON.stringify(workingDir)})`);
    }
  }
  if (others.length > 0) {
    throw new Error(
      `Compose project ${JSON.stringify(projectName)} has containers that were not created from ${projectDir}: ${others.join(", ")}. ` +
        `It is another stack on this host, or an install in another directory, and restoring into it would replace its data and remove its containers${suffix}. ` +
        `docker compose ls -a lists each project with its CONFIG FILES; restore only into a project whose CONFIG FILES is ${path.join(projectDir, COMPOSE_FILE_NAME)}.`,
    );
  }
}

export function inspectContainer(containerId) {
  const result = docker(["inspect", containerId], { allowFailure: true });
  if (result.status !== 0) {
    throw new Error(`Could not inspect container ${containerId}: ${trimOutput(result.stderr)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `docker inspect returned invalid JSON for ${containerId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : null;
}

/** Finds the single workerd container for a Compose project, or null. */
export function findServiceContainer(projectName, service = "workerd") {
  const ids = listComposeContainers(projectName, service);
  if (ids.length === 0) {
    return null;
  }
  if (ids.length > 1) {
    throw new Error(
      `Expected at most one ${service} container for Compose project ${JSON.stringify(projectName)}; found ${ids.length}: ${ids.join(", ")}`,
    );
  }
  const id = ids[0];
  const info = inspectContainer(id);
  const state = info?.State ?? {};
  return {
    id,
    info,
    state: {
      status: state.Status ?? "unknown",
      running: state.Running === true,
      exitCode: typeof state.ExitCode === "number" ? state.ExitCode : null,
      imageId: typeof info?.Image === "string" ? info.Image : null,
    },
  };
}

export function findMountByTarget(containerInfo, target) {
  const mounts = Array.isArray(containerInfo?.Mounts) ? containerInfo.Mounts : [];
  const mount = mounts.find((candidate) => candidate.Destination === target);
  if (mount === undefined) {
    throw new Error(`Container ${containerInfo?.Id ?? "(unknown)"} has no mount at ${target}.`);
  }
  return mount;
}

/** Normalizes a Docker mount into the manifest dataMount shape plus host path. */
export function describeDataMount(mount) {
  if (mount.Type === "volume") {
    if (typeof mount.Name !== "string" || mount.Name.length === 0) {
      throw new Error("Docker volume mount is missing its volume name.");
    }
    return {
      type: "volume",
      name: mount.Name,
      source: mount.Name,
      target: mount.Destination,
      hostPath: mount.Source,
    };
  }
  if (mount.Type === "bind") {
    return {
      type: "bind",
      name: null,
      source: mount.Source,
      target: mount.Destination,
      hostPath: mount.Source,
    };
  }
  throw new Error(`Unsupported /data mount type ${JSON.stringify(mount.Type)}; expected volume or bind.`);
}

export function workerdDataMount(containerInfo) {
  return describeDataMount(findMountByTarget(containerInfo, "/data"));
}

/** Expected /data mount implied by the rendered Compose config. */
export function expectedDataMount(rendered, projectName) {
  const volumes = rendered?.services?.workerd?.volumes;
  if (!Array.isArray(volumes)) {
    throw new Error("Rendered Compose configuration does not declare workerd volumes.");
  }
  const mount = volumes.find((entry) => entry && entry.target === "/data");
  if (mount === undefined) {
    throw new Error("Rendered Compose configuration has no /data mount for the workerd service.");
  }
  if (mount.type === "volume") {
    const declared = rendered.volumes?.[mount.source];
    const volumeName =
      typeof declared?.name === "string" && declared.name.length > 0
        ? declared.name
        : `${projectName}_${mount.source}`;
    return { type: "volume", name: volumeName, source: volumeName };
  }
  if (mount.type === "bind") {
    const source = path.isAbsolute(mount.source)
      ? mount.source
      : path.resolve(mount.source);
    return { type: "bind", name: null, source };
  }
  throw new Error(`Unsupported /data mount type ${JSON.stringify(mount.type)} in Compose config.`);
}

/** Returns the data mount for a running/stopped container (only /data inspected). */
export function containerDataMount(containerInfo) {
  return workerdDataMount(containerInfo);
}

export function graceSecondsFromRendered(rendered, service = "workerd", fallback = 30) {
  const raw = rendered?.services?.[service]?.stop_grace_period;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.ceil(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed);
    }
    let total = 0;
    let matched = false;
    for (const match of trimmed.matchAll(/(\d+)(h|m|s)/g)) {
      matched = true;
      const amount = Number(match[1]);
      if (match[2] === "h") total += amount * 3600;
      if (match[2] === "m") total += amount * 60;
      if (match[2] === "s") total += amount;
    }
    if (matched && total > 0) {
      return total;
    }
  }
  return fallback;
}

/**
 * Stops the workerd Compose service gracefully (SIGTERM with the Compose grace
 * period) and verifies the container exited with status 0. Prefers
 * `docker compose stop workerd` when Compose context is supplied, falling back
 * to a direct graceful container stop otherwise. Throws when the stop was not
 * clean; a non-zero exit (for example 137 from SIGKILL) must never be treated
 * as a quiesced data directory.
 */
export function stopContainerGracefully({
  containerId,
  graceSeconds,
  config,
  projectName,
  logger,
}) {
  // The manifest refuses a negative duration, so a clock set back during the stop must not make one.
  const startedAt = performance.now();
  let via = "docker stop";
  let result;
  if (config !== undefined && projectName !== undefined) {
    via = "docker compose stop workerd";
    result = runCompose(config, projectName, ["stop", "-t", String(graceSeconds), "workerd"], {
      allowFailure: true,
      timeoutMs: (graceSeconds + 30) * 1000,
    });
  } else {
    result = docker(["stop", "-t", String(graceSeconds), containerId], {
      allowFailure: true,
      timeoutMs: (graceSeconds + 30) * 1000,
    });
  }
  const durationMs = Math.round(performance.now() - startedAt);
  const info = inspectContainer(containerId);
  const state = info?.State ?? {};
  if (result.status !== 0) {
    throw new Error(
      `${via} failed for container ${containerId}: ${trimOutput(result.stderr) || `exit ${String(result.status)}`}`,
    );
  }
  if (state.Status !== "exited" || state.ExitCode !== 0) {
    throw new Error(
      `workerd did not stop gracefully (status ${String(state.Status)}, exit code ${String(state.ExitCode)}); the data directory cannot be treated as quiesced.`,
    );
  }
  if (logger !== undefined) {
    logger.info(
      `workerd stopped gracefully via ${via} in ${durationMs}ms (exit 0, grace ${graceSeconds}s)`,
    );
  }
  return { exitCode: 0, durationMs, graceSeconds };
}

/**
 * Starts the existing workerd container again after a graceful stop. Prefers
 * `docker compose start workerd` when Compose context is supplied, falling back
 * to a direct container start.
 */
export function startWorkerdContainer({ projectName, containerId, config, logger }) {
  const before = inspectContainer(containerId);
  if (before?.State?.Running === true) {
    return;
  }
  let via = "docker start";
  let result;
  if (config !== undefined && projectName !== undefined) {
    via = "docker compose start workerd";
    try {
      result = runCompose(config, projectName, ["start", "workerd"], { allowFailure: true });
    } catch {
      // A check that refuses to run Compose must not keep the existing
      // container stopped; `docker start` below restarts it as it was.
      result = { status: 1, stderr: "" };
    }
    if (result.status !== 0) {
      via = "docker start";
      result = docker(["start", containerId], { allowFailure: true });
    }
  } else {
    result = docker(["start", containerId], { allowFailure: true });
  }
  const after = inspectContainer(containerId);
  if (after?.State?.Running !== true) {
    throw new Error(
      `workerd failed to restart (status ${String(after?.State?.Status)}, exit code ${String(after?.State?.ExitCode)}): ${trimOutput(result.stderr) || "docker start failed"}`,
    );
  }
  if (logger !== undefined) {
    logger.info(`workerd restarted via ${via}`);
  }
}

/**
 * Starts workerd after a stop that failed or was cut short. A stop client
 * killed mid-stop (systemd's SIGTERM reaches every process in the unit's
 * cgroup) can leave the container still shutting down, reporting Running;
 * starting it then is a no-op, and it exits a moment later. So this first
 * waits up to the grace period plus 10 seconds for the container to exit,
 * then starts it if it is not running. The caller checks health afterwards.
 */
export async function settleAndStartWorkerd({ projectName, containerId, config, graceSeconds, logger, pollMs = 250 }) {
  const deadline = Date.now() + (graceSeconds + 10) * 1000;
  while (inspectContainer(containerId)?.State?.Running === true && Date.now() < deadline) {
    await sleep(pollMs);
  }
  startWorkerdContainer({ projectName, containerId, config, logger });
}

// ---------------------------------------------------------------------------
// HTTP/HTTPS request and health probing
// ---------------------------------------------------------------------------

/**
 * Performs one HTTP(S) request with optional custom CA, TLS SNI/hostname
 * verification, request body, and peer TLS metadata capture.
 */
export function requestHttp({
  scheme = "https",
  host = "127.0.0.1",
  port,
  path: requestPath = "/",
  method = "GET",
  headers = {},
  body,
  ca,
  caPath = null,
  servername,
  rejectUnauthorized = true,
  timeoutMs = 15_000,
}) {
  if (scheme !== "http" && scheme !== "https") {
    return Promise.reject(new Error(`Unsupported HTTP protocol ${JSON.stringify(scheme)}.`));
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    return Promise.reject(new Error(`Unexpected port ${String(port)}.`));
  }
  return new Promise((resolve, reject) => {
    const transport = scheme === "https" ? https : http;
    const requestHeaders = { ...headers };
    if (
      body !== undefined &&
      !Object.keys(requestHeaders).some((name) => name.toLowerCase() === "content-length")
    ) {
      requestHeaders["Content-Length"] = String(Buffer.byteLength(body));
    }
    const options = {
      protocol: `${scheme}:`,
      host,
      port,
      path: requestPath,
      method,
      headers: requestHeaders,
      timeout: timeoutMs,
    };
    if (scheme === "https") {
      options.rejectUnauthorized = rejectUnauthorized;
      if (ca !== undefined && ca !== null) {
        options.ca = ca;
      } else if (caPath !== null) {
        options.ca = fs.readFileSync(caPath);
      }
      if (typeof servername === "string" && servername.length > 0) {
        options.servername = servername;
        options.checkServerIdentity = (_hostname, cert) => checkServerIdentity(servername, cert);
      }
    }
    const request = transport.request(options, (response) => {
      const chunks = [];
      let tls = null;
      if (scheme === "https") {
        const socket = response.socket;
        const cert = socket?.getPeerCertificate?.();
        tls = {
          authorized: socket?.authorized === true,
          authorizationError: socket?.authorizationError ?? null,
          protocol: socket?.getProtocol?.() ?? null,
          cert: cert
            ? {
                subject: cert.subject,
                issuer: cert.issuer,
                validTo: cert.valid_to,
              }
            : null,
        };
      }
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        const text = rawBody.toString("utf8");
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          rawBody,
          text,
          body: text,
          tls,
        });
      });
    });
    request.on("timeout", () => {
      request.destroy(new Error(`Request timed out after ${timeoutMs}ms: ${method} ${requestPath}`));
    });
    request.on("error", reject);
    if (body !== undefined) {
      request.write(body);
    }
    request.end();
  });
}

/** Performs one HTTP(S) GET request; supports a custom CA for local Caddy runs. */
export async function fetchUrl(urlString, { caPath = null, timeoutMs = 5_000, headers = {} } = {}) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid health URL ${JSON.stringify(urlString)}.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported health URL protocol ${parsed.protocol}.`);
  }
  const response = await requestHttp({
    scheme: parsed.protocol === "https:" ? "https" : "http",
    host: parsed.hostname,
    port: parsed.port === "" ? undefined : Number(parsed.port),
    path: `${parsed.pathname}${parsed.search}`,
    method: "GET",
    headers: { Host: parsed.host, ...headers },
    caPath,
    timeoutMs,
  });
  return {
    status: response.status,
    headers: response.headers,
    body: response.text,
  };
}

/**
 * Polls a health URL until it returns `expectedStatus` (200) or the timeout
 * expires. Retries connection failures and 503s while workerd/Caddy come up.
 */
export async function waitForHealth({ url, caPath = null, timeoutMs = 60_000, logger, intervalMs = 250 }) {
  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  let last = "no response";
  while (Date.now() < deadline) {
    attempts += 1;
    const remaining = Math.max(500, deadline - Date.now());
    try {
      const response = await fetchUrl(url, {
        caPath,
        timeoutMs: Math.min(5_000, remaining),
      });
      last = `HTTP ${response.status}`;
      if (response.status === 200) {
        if (logger !== undefined) {
          logger.info(`Health check passed: ${url} returned 200 after ${attempts} attempt(s)`);
        }
        return { attempts, status: response.status, body: response.body };
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() < deadline) {
      await sleep(intervalMs);
    }
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${url} to return HTTP 200 (last result: ${last}).`,
  );
}

/** Waits for a container to be running and stay running briefly. */
export async function waitForContainerRunning({ containerId, timeoutMs = 10_000, logger, settleMs = 500, label = "workerd" }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = inspectContainer(containerId);
    const state = info?.State ?? {};
    if (state.Running === true) {
      if (settleMs > 0) {
        await sleep(settleMs);
        const rechecked = inspectContainer(containerId)?.State ?? {};
        if (rechecked.Running === true) {
          return;
        }
        throw new Error(
          `${label} container ${containerId} exited shortly after starting (status ${String(rechecked.Status)}, exit code ${String(rechecked.ExitCode)}).`,
        );
      }
      return;
    }
    if (state.Status === "exited" || state.Status === "dead") {
      throw new Error(
        `${label} container ${containerId} is not running (status ${String(state.Status)}, exit code ${String(state.ExitCode)}).`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${label} container ${containerId} to be running (status ${String(state.Status)}).`,
      );
    }
    await sleep(100);
  }
}

// ---------------------------------------------------------------------------
// Configuration capture and restore
// ---------------------------------------------------------------------------

/** Resolves a path inside the repo to a POSIX relative path, or null if outside. */
export function relativeInsideRepo(repoRoot, target) {
  const absolute = path.resolve(target);
  const relative = path.relative(path.resolve(repoRoot), absolute);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  const posix = relative.split(path.sep).join("/");
  return isSafeSnapshotRelativePath(posix) ? posix : null;
}

function resolveMountSource(composeFile, source) {
  return path.isAbsolute(source) ? source : path.resolve(path.dirname(composeFile), source);
}

function findServiceMount(rendered, service, target) {
  const volumes = rendered?.services?.[service]?.volumes;
  if (!Array.isArray(volumes)) {
    return null;
  }
  for (const entry of volumes) {
    if (typeof entry === "string") {
      // Short syntax: [source:]target[:mode].
      const parts = entry.split(":");
      if (parts.length >= 2 && parts[1] === target) {
        return { type: "bind", source: parts[0], target };
      }
      continue;
    }
    if (entry && entry.target === target) {
      return entry;
    }
  }
  return null;
}

/**
 * Builds the list of deployment configuration files to capture in a backup.
 * Includes Compose, the env file, Caddyfile, Dockerfile, wrangler config, and
 * the build inputs needed to rebuild the pinned image. Caddy certificate
 * volumes are excluded and documented as reissuable.
 */
export function buildConfigCapturePlan({ config, rendered }) {
  const entries = [];
  const add = ({ name, absolutePath, required = true, externalStorageName }) => {
    if (absolutePath === null || absolutePath === undefined) {
      if (required) {
        throw new Error(`Could not locate the ${name} deployment configuration file.`);
      }
      return;
    }
    const repoRelative = relativeInsideRepo(config.repoRoot, absolutePath);
    const originalPath = repoRelative ?? path.resolve(absolutePath);
    const scope = repoRelative !== null ? "repo" : "external";
    const storage =
      repoRelative !== null
        ? `${CONFIG_DIR_NAME}/files/${repoRelative}`
        : `${CONFIG_DIR_NAME}/files/${externalStorageName ?? name}`;
    if (!isSafeSnapshotRelativePath(storage)) {
      throw new Error(`Configuration storage path for ${name} is not safe: ${storage}`);
    }
    if (required) {
      requireFile(absolutePath, `${name} configuration file`);
    } else if (!fs.existsSync(absolutePath)) {
      return;
    }
    entries.push({ name, absolutePath: path.resolve(absolutePath), originalPath, scope, storage });
  };

  add({ name: "compose", absolutePath: config.composeFile, externalStorageName: "compose.yaml" });
  add({ name: "env", absolutePath: config.envFile, externalStorageName: "env" });

  const caddyfileMount = findServiceMount(rendered, "caddy", "/etc/caddy/Caddyfile");
  add({
    name: "caddyfile",
    absolutePath:
      caddyfileMount?.type === "bind" || caddyfileMount?.source?.startsWith("/")
        ? resolveMountSource(config.composeFile, caddyfileMount.source)
        : null,
    externalStorageName: "Caddyfile",
    required: false,
  });

  const build = rendered?.services?.workerd?.build;
  let dockerfilePath = null;
  if (build && typeof build === "object" && typeof build.dockerfile === "string") {
    const context = typeof build.context === "string" ? resolveMountSource(config.composeFile, build.context) : path.dirname(config.composeFile);
    dockerfilePath = path.resolve(context, build.dockerfile);
  }
  add({
    name: "dockerfile",
    absolutePath: dockerfilePath,
    externalStorageName: "production.Dockerfile",
    required: false,
  });

  const repoCanonicalPath = (name) =>
    path.join(config.repoRoot, ...CONFIG_FILE_DESCRIPTORS[name].canonicalPath.split("/"));

  add({ name: "wrangler", absolutePath: repoCanonicalPath("wrangler"), externalStorageName: "wrangler.jsonc" });
  add({
    name: "package",
    absolutePath: repoCanonicalPath("package"),
    externalStorageName: "package.json",
    required: false,
  });
  add({
    name: "lockfile",
    absolutePath: repoCanonicalPath("lockfile"),
    externalStorageName: "pnpm-lock.yaml",
    required: false,
  });
  add({
    name: "buildScript",
    absolutePath: repoCanonicalPath("buildScript"),
    externalStorageName: "build.mjs",
    required: false,
  });

  const seenStorage = new Map();
  for (const entry of entries) {
    if (seenStorage.has(entry.storage)) {
      throw new Error(
        `Deployment configuration files ${seenStorage.get(entry.storage)} and ${entry.name} would share snapshot storage ${entry.storage}.`,
      );
    }
    seenStorage.set(entry.storage, entry.name);
  }
  return entries;
}

/** Copies deployment configuration files and rendered Compose into staging. */
export function writeConfigSnapshot({ stagingDir, entries, rendered }) {
  const files = [];
  for (const entry of entries) {
    const stats = fs.statSync(entry.absolutePath);
    const bytes = fs.readFileSync(entry.absolutePath);
    const clampedMode = clampConfigFileMode(entry.name, stats.mode & 0o7777);
    const mode = clampedMode.toString(8).padStart(4, "0");
    const destination = path.join(stagingDir, entry.storage);
    ensureDirectory(path.dirname(destination), 0o700);
    fs.writeFileSync(destination, bytes, { mode: 0o600 });
    files.push({
      name: entry.name,
      originalPath: entry.originalPath,
      scope: entry.scope,
      storage: entry.storage,
      size: bytes.length,
      sha256: sha256Buffer(bytes),
      mode,
    });
  }
  const renderedText = `${JSON.stringify(rendered, null, 2)}\n`;
  const renderedDestination = path.join(stagingDir, RENDERED_COMPOSE_STORAGE);
  ensureDirectory(path.dirname(renderedDestination), 0o700);
  fs.writeFileSync(renderedDestination, renderedText, { mode: 0o600 });
  return {
    files,
    renderedCompose: {
      storage: RENDERED_COMPOSE_STORAGE,
      size: Buffer.byteLength(renderedText),
      sha256: sha256Text(renderedText),
    },
  };
}

/**
 * Resolves a repo-relative path strictly inside `repoRoot`, rejecting any
 * traversal or symbolic link along every component from `repoRoot` down to the
 * target (including when intermediate or leaf paths do not yet exist).
 */
export function resolveContainedRepoPath(repoRoot, relativePath, label = relativePath) {
  if (!isSafeSnapshotRelativePath(relativePath)) {
    throw new Error(`Config file ${label} has an unsafe repository path: ${relativePath}`);
  }
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync(path.resolve(repoRoot));
  } catch (error) {
    throw new Error(
      `Repository root ${repoRoot} could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const segments = relativePath.split("/");
  let current = realRepoRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let stats = null;
    try {
      stats = fs.lstatSync(current);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        stats = null;
      } else {
        throw error;
      }
    }
    if (stats !== null) {
      if (stats.isSymbolicLink()) {
        throw new Error(
          `Config file ${label} restore target traverses or targets a symbolic link: ${current}`,
        );
      }
      if (i < segments.length - 1 && !stats.isDirectory()) {
        throw new Error(`Config file ${label} restore parent ${current} is not a directory.`);
      }
      if (i === segments.length - 1 && !stats.isFile()) {
        throw new Error(`Config file ${label} restore target ${current} exists but is not a regular file.`);
      }
    }
  }
  const resolved = path.resolve(current);
  if (!resolved.startsWith(`${realRepoRoot}${path.sep}`)) {
    throw new Error(`Config file ${label} would restore outside the repository: ${resolved}`);
  }
  return resolved;
}

/**
 * Resolves where a snapshot config file should be restored.
 * - `entry.name` must be in the deployment config descriptor table.
 * - Only `env` and `compose` may resolve outside the repository root, and only
 *   to the operator-supplied CLI/environment targets (`config.envFile` /
 *   `config.composeFile`)—never to an untrusted `entry.originalPath`.
 * - Every other allowlisted entry must have `scope === "repo"`, match its exact
 *   canonical repository-relative path, and resolve strictly within
 *   `config.repoRoot` without symlink escape.
 */
export function resolveConfigRestoreTarget(entry, config) {
  const descriptor = getConfigFileDescriptor(entry?.name);
  if (descriptor === null) {
    throw new Error(
      `Config file ${JSON.stringify(entry?.name)} is not in the deployment config allowlist.`,
    );
  }
  if (descriptor.scope === "operator") {
    if (entry.name === "env") {
      return path.resolve(config.envFile);
    }
    return path.resolve(config.composeFile);
  }
  if (entry.scope !== "repo") {
    throw new Error(
      `Config file ${entry.name} must not use scope ${JSON.stringify(entry.scope)}; only env and compose may restore outside the repository root.`,
    );
  }
  if (entry.originalPath !== descriptor.canonicalPath) {
    throw new Error(
      `Config file ${entry.name} has non-canonical repository path ${JSON.stringify(entry.originalPath)}; expected canonical path ${JSON.stringify(descriptor.canonicalPath)}.`,
    );
  }
  return resolveContainedRepoPath(config.repoRoot, descriptor.canonicalPath, entry.name);
}

/** Lists Caddy/other excluded volumes and data mount from rendered Compose. */
export function deploymentVolumesInfo({ rendered, dataMount, projectName }) {
  const caddyServiceVolumes = Array.isArray(rendered?.services?.caddy?.volumes)
    ? rendered.services.caddy.volumes
    : [];
  const excluded = [];
  for (const entry of caddyServiceVolumes) {
    if (entry && entry.type === "volume") {
      const declared = rendered.volumes?.[entry.source];
      const volumeName =
        typeof declared?.name === "string"
          ? declared.name
          : typeof entry.source === "string"
            ? `${projectName}_${entry.source}`
            : null;
      if (volumeName !== null && volumeName !== dataMount?.name) {
        excluded.push({
          name: volumeName,
          target: entry.target,
          reason:
            "Caddy certificate, ACME account, and autosave state are reissuable and excluded from application backups.",
        });
      }
    }
  }
  return {
    dataMount: {
      type: dataMount.type,
      ...(dataMount.type === "volume" ? { name: dataMount.name } : {}),
      source: dataMount.source,
      target: "/data",
    },
    excludedVolumes: excluded,
  };
}

// ---------------------------------------------------------------------------
// Worker config and image metadata capture
// ---------------------------------------------------------------------------

/** Reads and validates the repository wrangler config for its state layout. */
export function readWorkerConfig(wranglerPath) {
  const text = fs.readFileSync(wranglerPath, "utf8");
  return extractWorkerStateLayout(parseJsonc(text));
}

function parseImageTag(ref) {
  if (typeof ref !== "string") {
    return null;
  }
  if (ref.includes("@")) {
    return null;
  }
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  if (colon > slash) {
    return ref.slice(colon + 1);
  }
  return null;
}

function readOptionalPackageJson(repoRoot) {
  const file = path.join(repoRoot, "package.json");
  if (!fs.existsSync(file)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readDockerfileInfo(repoRoot) {
  const file = path.join(repoRoot, "docker", "production.Dockerfile");
  if (!fs.existsSync(file)) {
    return { workerdImage: null, nodeBuildImage: null };
  }
  const text = fs.readFileSync(file, "utf8");
  const workerdMatch = /^\s*FROM\s+(cloudflare\/workerd:[^\s]+)/im.exec(text);
  const nodeMatch = /^\s*FROM\s+(?:--platform=\S+\s+)?(node:[^\s]+)/im.exec(text);
  return {
    workerdImage: workerdMatch?.[1] ?? null,
    nodeBuildImage: nodeMatch?.[1] ?? null,
  };
}

function readGitInfo(repoRoot) {
  const commitResult = run("git", ["-C", repoRoot, "rev-parse", "HEAD"], { allowFailure: true });
  if (commitResult.status !== 0) {
    return null;
  }
  const commit = commitResult.stdout.trim();
  if (commit === "") {
    return null;
  }
  const statusResult = run("git", ["-C", repoRoot, "status", "--porcelain"], { allowFailure: true });
  const branchResult = run("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
    allowFailure: true,
  });
  return {
    commit,
    dirty: statusResult.status === 0 ? statusResult.stdout.trim() !== "" : null,
    branch: branchResult.status === 0 ? branchResult.stdout.trim() || null : null,
  };
}

/**
 * Captures pinned image metadata (app image id, workerd and Caddy pinned
 * versions, base image IDs, git commit) for the manifest.
 */
export function collectImageMetadata({ config, rendered, logger }) {
  const workerdService = rendered?.services?.workerd;
  const appRef = typeof workerdService?.image === "string" ? workerdService.image : null;
  if (appRef === null || appRef === "") {
    throw new Error("Rendered Compose configuration has no image reference for the workerd service.");
  }
  const appInfo = imageInfo(appRef);
  if (appInfo === null || appInfo.id === null) {
    throw new Error(
      `Production image ${JSON.stringify(appRef)} was not found locally. Pull or build it first (docker compose pull workerd, or docker compose build workerd) and start the stack before running a backup.`,
    );
  }
  const labels = appInfo.labels ?? {};
  const packageJson = readOptionalPackageJson(config.repoRoot);
  const dockerfileInfo = readDockerfileInfo(config.repoRoot);
  const workerdVersion =
    (typeof labels[WORKERD_VERSION_LABEL] === "string" && labels[WORKERD_VERSION_LABEL].length > 0
      ? labels[WORKERD_VERSION_LABEL]
      : null) ??
    (typeof packageJson?.devDependencies?.workerd === "string" ? packageJson.devDependencies.workerd : null) ??
    (typeof packageJson?.dependencies?.workerd === "string" ? packageJson.dependencies.workerd : null);
  if (workerdVersion === null) {
    throw new Error(
      `Could not determine the pinned workerd version from image label ${WORKERD_VERSION_LABEL}, package.json, or the Dockerfile.`,
    );
  }
  const workerdImageRef = dockerfileInfo.workerdImage ?? `cloudflare/workerd:${workerdVersion}`;

  const caddyRef = typeof rendered?.services?.caddy?.image === "string" ? rendered.services.caddy.image : null;
  const caddyVersion = caddyRef === null ? "not-configured" : parseImageTag(caddyRef);
  if (caddyVersion === null) {
    throw new Error(`Could not parse the pinned Caddy version from image reference ${JSON.stringify(caddyRef)}.`);
  }
  const caddyInfo = caddyRef === null ? null : imageInfo(caddyRef);

  const workerdBaseInfo = imageInfo(workerdImageRef);
  if (workerdBaseInfo === null && logger !== undefined) {
    logger.warn(`Pinned workerd base image ${workerdImageRef} is not present locally; recording its reference only.`);
  }

  return {
    app: {
      ref: appRef,
      id: appInfo.id,
      created: appInfo.created,
      labels: { [WORKERD_VERSION_LABEL]: workerdVersion },
    },
    pinned: {
      workerd: workerdVersion,
      workerdImage: workerdImageRef,
      caddy: caddyVersion,
      caddyImage: caddyRef,
      nodeBuildImage: dockerfileInfo.nodeBuildImage,
    },
    workerdBase:
      workerdBaseInfo === null
        ? null
        : {
            ref: workerdBaseInfo.ref,
            id: workerdBaseInfo.id,
            repoDigests: workerdBaseInfo.repoDigests,
          },
    caddy:
      caddyInfo === null
        ? null
        : { ref: caddyInfo.ref, id: caddyInfo.id, repoDigests: caddyInfo.repoDigests },
    git: readGitInfo(config.repoRoot),
    packageVersion: typeof packageJson?.version === "string" ? packageJson.version : null,
  };
}

/**
 * Checks that the locally available app image matches the snapshot's recorded
 * pinned image. Exact image ID match is required by default; with
 * allowImageMismatch the pinned workerd version label must still match.
 */
export function checkImageCompatibility({ manifest, imageRef, allowMismatch, logger }) {
  const recorded = manifest?.image?.app ?? {};
  const pinnedWorkerd = manifest?.image?.pinned?.workerd ?? null;
  const info = imageInfo(imageRef);
  if (info === null || info.id === null) {
    throw new Error(
      `Required image ${JSON.stringify(imageRef)} (recorded ID ${recorded.id}) is not present locally. ` +
        `Build or pull the pinned image, or tag the recorded image ID as ${imageRef}: docker tag <image-id> ${imageRef}.`,
    );
  }
  if (info.id === recorded.id) {
    return { image: info, exact: true };
  }
  const labelVersion = info.labels?.[WORKERD_VERSION_LABEL] ?? null;
  const gitCommit = manifest?.image?.git?.commit ?? null;
  const recordedWorkerd = pinnedWorkerd ?? "unknown";
  if (!allowMismatch) {
    throw new Error(
      `Image ${JSON.stringify(imageRef)} does not match the snapshot's recorded pinned image. ` +
        `Snapshot image: ${recorded.id} (workerd ${recordedWorkerd}${gitCommit ? `, commit ${gitCommit}` : ""}); local image: ${info.id} (workerd ${labelVersion ?? "unknown"}). ` +
        `Restore requires the same pinned version. Tag the recorded image (docker tag ${recorded.id} ${imageRef}), rebuild from the recorded commit, ` +
        `or rerun with CONFAB_ALLOW_IMAGE_MISMATCH=1 to accept a rebuilt image with the same pinned workerd version.`,
    );
  }
  if (labelVersion !== null && labelVersion !== recordedWorkerd) {
    throw new Error(
      `Image ${JSON.stringify(imageRef)} reports workerd ${labelVersion}, but the snapshot was taken with workerd ${recordedWorkerd}. ` +
        `Even with CONFAB_ALLOW_IMAGE_MISMATCH=1 the pinned workerd version must match.`,
    );
  }
  if (logger !== undefined) {
    logger.warn(
      `Image ${JSON.stringify(imageRef)} ID ${info.id} differs from the snapshot's recorded ID ${recorded.id}; continuing because CONFAB_ALLOW_IMAGE_MISMATCH is set (workerd ${labelVersion ?? "label unavailable"}).`,
    );
  }
  return { image: info, exact: false };
}

const GIT_COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;

/**
 * What a restore tells the operator about the build inputs, which it never
 * writes: `docker compose up -d --build` builds from the checkout. Names the
 * files whose snapshot copy differs from the checkout's (names only, never
 * content) and the commit the snapshot recorded. Null when the checkout
 * already matches the snapshot.
 */
export function buildInputNotice({ manifest, snapshotDir, repoRoot }) {
  const names = [];
  const differing = [];
  for (const entry of manifest.config.files) {
    const descriptor = getConfigFileDescriptor(entry.name);
    if (descriptor === null || !descriptor.buildInput) {
      continue;
    }
    names.push(descriptor.canonicalPath);
    const snapshotBytes = fs.readFileSync(path.join(snapshotDir, ...entry.storage.split("/")));
    let checkoutBytes = null;
    try {
      checkoutBytes = fs.readFileSync(path.join(repoRoot, ...descriptor.canonicalPath.split("/")));
    } catch (error) {
      if (!error || error.code !== "ENOENT") {
        throw error;
      }
    }
    if (checkoutBytes === null || !checkoutBytes.equals(snapshotBytes)) {
      differing.push(descriptor.canonicalPath);
    }
  }
  const recorded = manifest.image?.git ?? null;
  const recordedCommit = typeof recorded?.commit === "string" && GIT_COMMIT_PATTERN.test(recorded.commit) ? recorded.commit : null;
  const checkoutCommit = readGitInfo(repoRoot)?.commit ?? null;
  const sameCommit =
    recordedCommit !== null &&
    checkoutCommit !== null &&
    (checkoutCommit.startsWith(recordedCommit) || recordedCommit.startsWith(checkoutCommit));
  if (differing.length === 0 && (recordedCommit === null || sameCommit)) {
    return null;
  }
  const lines = [
    `The restore does not write build inputs${names.length > 0 ? ` (${names.join(", ")})` : ""}: docker compose up -d --build builds from this checkout, not from the snapshot.`,
  ];
  if (differing.length > 0) {
    lines.push(`These build inputs in ${repoRoot} differ from the snapshot's copies: ${differing.join(", ")}.`);
  }
  if (recordedCommit === null) {
    lines.push("The snapshot records no git commit, so check the differing files against the release you ran before rebuilding.");
  } else if (!sameCommit) {
    lines.push(
      `The snapshot was taken at commit ${recordedCommit}${recorded.dirty === true ? " with uncommitted changes" : ""}; ` +
        (checkoutCommit === null ? "this checkout is not a git repository." : `this checkout is at ${checkoutCommit}.`),
      `To rebuild the image the snapshot ran, first run: git -C ${shellWord(repoRoot)} checkout ${recordedCommit}`,
    );
  }
  lines.push("Until you rebuild, the restored stack runs the snapshot's image.");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Snapshot discovery, integrity verification, commit, and pruning
// ---------------------------------------------------------------------------

function snapshotPaths(backupDir, kind, id) {
  const dir = path.join(backupDir, kind, id);
  return {
    dir,
    manifestPath: path.join(dir, MANIFEST_FILE_NAME),
    dataDir: path.join(dir, DATA_DIR_NAME),
    configDir: path.join(dir, CONFIG_DIR_NAME),
  };
}

export { snapshotPaths };

/**
 * Lists valid snapshots (newest first per kind) and invalid/unrecognized
 * snapshot directories. Invalid entries are never counted for retention and
 * never pruned automatically.
 */
export function discoverSnapshots({ backupDir, logger }) {
  const snapshots = [];
  const invalid = [];
  for (const kind of SNAPSHOT_KINDS) {
    const kindDir = path.join(backupDir, kind);
    if (!fs.existsSync(kindDir)) {
      continue;
    }
    let entries;
    try {
      entries = fs.readdirSync(kindDir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`Could not list ${kindDir}: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        if (logger !== undefined) {
          logger.warn(`Ignoring unexpected file in ${kind} snapshot directory: ${path.join(kindDir, entry.name)}`);
        }
        continue;
      }
      const dir = path.join(kindDir, entry.name);
      const parsed = parseSnapshotId(entry.name);
      if (parsed === null || parsed.kind !== kind) {
        invalid.push({
          kind,
          id: entry.name,
          dir,
          problems: ["directory name does not follow the nightly-YYYY-MM-DD / weekly-YYYY-Www snapshot naming rule."],
        });
        continue;
      }
      const manifestPath = path.join(dir, MANIFEST_FILE_NAME);
      if (!fs.existsSync(manifestPath)) {
        invalid.push({ kind, id: entry.name, dir, problems: ["manifest.json is missing."] });
        continue;
      }
      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      } catch (error) {
        invalid.push({
          kind,
          id: entry.name,
          dir,
          problems: [`manifest.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`],
        });
        continue;
      }
      const validation = validateManifest(manifest, { kind, id: entry.name });
      if (!validation.ok) {
        invalid.push({ kind, id: entry.name, dir, problems: validation.problems });
        continue;
      }
      snapshots.push({
        kind,
        id: entry.name,
        dir,
        manifest,
        ...snapshotPaths(backupDir, kind, entry.name),
      });
    }
  }
  snapshots.sort((left, right) => {
    if (left.kind !== right.kind) {
      return left.kind === "nightly" ? -1 : 1;
    }
    const leftKey = left.kind === "nightly" ? left.manifest.backupDate : left.manifest.week;
    const rightKey = right.kind === "nightly" ? right.manifest.backupDate : right.manifest.week;
    return rightKey.localeCompare(leftKey);
  });
  return { snapshots, invalid };
}

/**
 * Fully verifies a snapshot before restore: manifest consistency, exact file
 * sets under data/ and config/, and every recorded size and SHA-256 hash.
 * Returns every problem found rather than throwing so operators see all issues.
 */
/** Thrown by a check that was asked to stop (`shouldStop` returned true) before it finished. */
export class StopRequested extends Error {
  constructor() {
    super("Stopped before the check finished.");
    this.name = "StopRequested";
  }
}

/** How long the checksum pass runs before it lets signal handlers and timers run. */
const INTEGRITY_PAUSE_EVERY_MS = 100;

/**
 * Checks a snapshot directory against its manifest: the exact set of files,
 * their sizes and SHA-256. `shouldStop` is asked before each file is hashed;
 * when it says true this throws StopRequested. Hashing is synchronous, so the
 * pass returns to the event loop between files at least every
 * INTEGRITY_PAUSE_EVERY_MS: a signal handler can then run and make
 * `shouldStop` true.
 */
export async function verifySnapshotIntegrity({ snapshot, shouldStop = () => false }) {
  let pausedAt = Date.now();
  const stopRequested = async () => {
    if (Date.now() - pausedAt >= INTEGRITY_PAUSE_EVERY_MS) {
      // Two turns: one setImmediate can run before the poll phase that delivers signals.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      pausedAt = Date.now();
    }
    return shouldStop();
  };
  const problems = [];
  const { dir, manifest } = snapshot;
  const validation = validateManifest(manifest, { kind: snapshot.kind, id: snapshot.id });
  if (!validation.ok) {
    return { ok: false, problems: validation.problems.map((problem) => `manifest: ${problem}`) };
  }
  // Root layout: only manifest.json, data/, and config/ are expected.
  const rootEntries = listTopLevelEntries(dir);
  const expectedRoot = new Set([MANIFEST_FILE_NAME, DATA_DIR_NAME, CONFIG_DIR_NAME]);
  for (const entry of rootEntries) {
    if (!expectedRoot.has(entry)) {
      problems.push(`unexpected entry at snapshot root: ${entry}`);
    }
  }
  for (const required of [DATA_DIR_NAME, CONFIG_DIR_NAME]) {
    if (!rootEntries.includes(required) || !fs.statSync(path.join(dir, required)).isDirectory()) {
      problems.push(`snapshot is missing the ${required}/ directory`);
    }
  }
  if (problems.length > 0 && (!fs.existsSync(snapshot.dataDir) || !fs.existsSync(snapshot.configDir))) {
    return { ok: false, problems };
  }

  // Data files: exact set + sizes + hashes.
  let actualDataFiles = [];
  try {
    actualDataFiles = listFilesRecursive(snapshot.dataDir);
  } catch (error) {
    problems.push(`could not list data/: ${error instanceof Error ? error.message : String(error)}`);
  }
  const recordedData = new Map(manifest.data.files.map((file) => [file.path, file]));
  const actualDataSet = new Set(actualDataFiles);
  for (const [filePath, file] of recordedData) {
    if (!actualDataSet.has(filePath)) {
      problems.push(`data file missing: ${filePath}`);
      continue;
    }
    const absolute = path.join(snapshot.dataDir, ...filePath.split("/"));
    const stats = fs.statSync(absolute);
    if (stats.size !== file.size) {
      problems.push(`data file size mismatch: ${filePath} (recorded ${file.size}, actual ${stats.size})`);
    }
    if (await stopRequested()) {
      throw new StopRequested();
    }
    const digest = sha256File(absolute);
    if (digest !== file.sha256) {
      problems.push(`data file checksum mismatch: ${filePath}`);
    }
  }
  for (const filePath of actualDataFiles) {
    if (!recordedData.has(filePath)) {
      problems.push(`unexpected data file not listed in manifest: ${filePath}`);
    }
  }

  // Config files: exact set + sizes + hashes.
  let actualConfigFiles = [];
  try {
    actualConfigFiles = listFilesRecursive(snapshot.configDir).map((relative) => `${CONFIG_DIR_NAME}/${relative}`);
  } catch (error) {
    problems.push(`could not list config/: ${error instanceof Error ? error.message : String(error)}`);
  }
  const recordedConfig = new Map();
  for (const file of manifest.config.files) {
    recordedConfig.set(file.storage, file);
  }
  recordedConfig.set(manifest.config.renderedCompose.storage, manifest.config.renderedCompose);
  const actualConfigSet = new Set(actualConfigFiles);
  for (const [storage, file] of recordedConfig) {
    if (!actualConfigSet.has(storage)) {
      problems.push(`config file missing: ${storage}`);
      continue;
    }
    const absolute = path.join(dir, ...storage.split("/"));
    const stats = fs.statSync(absolute);
    if (stats.size !== file.size) {
      problems.push(`config file size mismatch: ${storage} (recorded ${file.size}, actual ${stats.size})`);
    }
    if (await stopRequested()) {
      throw new StopRequested();
    }
    const digest = sha256File(absolute);
    if (digest !== file.sha256) {
      problems.push(`config file checksum mismatch: ${storage}`);
    }
  }
  for (const storage of actualConfigFiles) {
    if (!recordedConfig.has(storage)) {
      problems.push(`unexpected config file not listed in manifest: ${storage}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Creates a hidden staging directory inside the backup root. */
export function createStagingDir(backupDir, label) {
  ensureDirectory(backupDir, 0o700);
  const safeLabel = String(label).replace(/[^A-Za-z0-9._-]/g, "-");
  const stagingDir = path.join(
    backupDir,
    `${STAGING_PREFIX}${safeLabel}-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
  );
  fs.mkdirSync(stagingDir, { mode: 0o700 });
  return stagingDir;
}

/**
 * Removes stale staging/replaced directories left by an interrupted run, and
 * names any previous-configuration directory a restore left. Only called
 * after the operation lock is held, so no other backup/restore is using them.
 */
export function cleanupStaleArtifacts({ backupDir, logger }) {
  // `.replaced-<kind-id>-<pid>-<suffix>` is the displaced previous snapshot
  // created during an atomic same-date replacement. If a crash happened
  // between displacing the old snapshot and committing the new one, recover
  // the previous snapshot instead of deleting it; only remove a displaced
  // copy when the final snapshot exists.
  const displacedPattern =
    /^\.replaced-((?:nightly-\d{4}-\d{2}-\d{2})|(?:weekly-\d{4}-W\d{2}))-\d+-[0-9a-f]+$/;
  for (const entry of fs.readdirSync(backupDir, { withFileTypes: true })) {
    if (entry.name.startsWith(STAGING_PREFIX)) {
      const target = path.join(backupDir, entry.name);
      try {
        fs.rmSync(target, { recursive: true, force: true });
        if (logger !== undefined) {
          logger.info(`Removed stale partial artifact from an interrupted run: ${entry.name}`);
        }
      } catch (error) {
        if (logger !== undefined) {
          logger.warn(`Could not remove stale partial artifact ${target}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      continue;
    }
    if (entry.name.startsWith(".replaced-")) {
      const target = path.join(backupDir, entry.name);
      const match = displacedPattern.exec(entry.name);
      if (match === null) {
        if (logger !== undefined) {
          logger.warn(`Ignoring unrecognized displaced-snapshot directory ${target}; inspect and remove it manually.`);
        }
        continue;
      }
      const id = match[1];
      const kind = id.startsWith("nightly-") ? "nightly" : "weekly";
      const finalDir = path.join(backupDir, kind, id);
      try {
        if (!fs.existsSync(finalDir)) {
          ensureDirectory(path.dirname(finalDir), 0o700);
          fs.renameSync(target, finalDir);
          if (logger !== undefined) {
            logger.warn(`Recovered displaced snapshot ${kind}/${id} from an interrupted replacement.`);
          }
        } else {
          fs.rmSync(target, { recursive: true, force: true });
          if (logger !== undefined) {
            logger.info(`Removed stale displaced snapshot copy ${entry.name} (final snapshot exists).`);
          }
        }
      } catch (error) {
        if (logger !== undefined) {
          logger.warn(`Could not clean up displaced snapshot directory ${target}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  // Not removed here: only a restore that succeeded knows the configuration in place is good.
  if (logger !== undefined) {
    reportPreviousConfigDirs({ backupDir, logger });
  }
}

/**
 * Atomically commits a completed staging snapshot, replacing an existing
 * snapshot with the same id only after the new snapshot is complete. If the
 * swap fails, the previous snapshot is restored.
 */
export function commitSnapshotDirectory({ stagingDir, finalDir, backupDir, logger }) {
  const parent = path.dirname(finalDir);
  ensureDirectory(parent, 0o700);
  let displaced = null;
  if (fs.existsSync(finalDir)) {
    displaced = path.join(
      backupDir ?? path.dirname(parent),
      `.replaced-${path.basename(finalDir)}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`,
    );
    fs.renameSync(finalDir, displaced);
  }
  try {
    fs.renameSync(stagingDir, finalDir);
  } catch (error) {
    if (displaced !== null && !fs.existsSync(finalDir)) {
      try {
        fs.renameSync(displaced, finalDir);
      } catch {
        // Report the original failure; the displaced snapshot remains on disk.
      }
    }
    throw new Error(
      `Could not commit snapshot ${finalDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (displaced !== null) {
    try {
      fs.rmSync(displaced, { recursive: true, force: true });
    } catch (error) {
      if (logger !== undefined) {
        logger.warn(`Could not remove displaced previous snapshot ${displaced}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

/**
 * Clones a directory tree for weekly promotion: directories are created and
 * regular files are hard-linked when possible (same filesystem, no extra disk
 * usage), falling back to a full copy. `skip` names root-relative files to
 * leave out (the nightly manifest is rewritten for the weekly snapshot).
 */
export function cloneSnapshotTree(sourceDir, destinationDir, { skip = new Set() } = {}) {
  let linked = 0;
  let copied = 0;
  const visit = (source, destination, relativeDir) => {
    fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const relative = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
      if (relativeDir === "" && skip.has(entry.name)) {
        continue;
      }
      const sourcePath = path.join(source, entry.name);
      const destinationPath = path.join(destination, entry.name);
      if (entry.isDirectory()) {
        visit(sourcePath, destinationPath, relative);
      } else if (entry.isFile()) {
        try {
          fs.linkSync(sourcePath, destinationPath);
          linked += 1;
        } catch {
          fs.copyFileSync(sourcePath, destinationPath);
          fs.chmodSync(destinationPath, fs.statSync(sourcePath).mode & 0o7777);
          copied += 1;
        }
      } else {
        throw new Error(`Cannot clone unexpected filesystem entry ${sourcePath}`);
      }
    }
  };
  visit(sourceDir, destinationDir, "");
  return { linked, copied };
}

/**
 * Deletes snapshots selected by a retention plan. Never called when the backup
 * or promotion failed. Throws after attempting all deletions if any failed, so
 * failures are visible while already-deleted snapshots remain reported.
 */
export function pruneSnapshots({ backupDir, plan, logger }) {
  const removed = [];
  const failures = [];
  const targets = [
    ...plan.pruneNightly.map((id) => ({ kind: "nightly", id })),
    ...plan.pruneWeekly.map((id) => ({ kind: "weekly", id })),
  ];
  for (const { kind, id } of targets) {
    const target = path.join(backupDir, kind, id);
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(`${kind}/${id}`);
      if (logger !== undefined) {
        logger.info(`Pruned old snapshot ${kind}/${id}`);
      }
    } catch (error) {
      failures.push(`${kind}/${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`Retention pruning failed for: ${failures.join("; ")}`);
  }
  return removed;
}

/** The lock holder's purpose for a restore drill starts with this; the drill gives way to every other holder. */
export const DRILL_PURPOSE_PREFIX = "restore drill";
/** A backup or restore that finds a drill holding the lock touches this file to ask it to give way. */
export const DRILL_YIELD_FILE = ".drill-yield-request";
/** A yield request counts while it is this fresh: the waiter touches it every poll, so one a killed waiter left goes stale. */
const YIELD_REQUEST_FRESH_MS = 15_000;
/** How long a backup or restore waits for a drill to give way. The drill checks every second and between files. */
export const DRILL_YIELD_WAIT_MS = 5 * 60_000;
const LOCK_POLL_MS = 250;
/** How long a run waits while another takes over a dead drill's lock; that takes microseconds. */
const TAKEOVER_WAIT_MS = 10_000;

/** The lock is held by someone else; `holder` is what the lock file says, null if it could not be read. */
export class LockHeldError extends Error {
  constructor(message, { holder, holderAlive }) {
    super(message);
    this.name = "LockHeldError";
    this.holder = holder;
    this.holderAlive = holderAlive;
  }
}

/** What a lock (or takeover sentinel) file says, with its inode and exact text; null if it is missing or not a holder record. */
function readLockHolder(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, "r");
    const ino = fs.fstatSync(fd).ino;
    const text = fs.readFileSync(fd, "utf8");
    const holder = JSON.parse(text);
    return holder !== null && typeof holder === "object" && typeof holder.purpose === "string" && Number.isSafeInteger(holder.pid)
      ? { ...holder, text, ino }
      : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readTrimmed(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

/**
 * What identifies a process across pid reuse and reboots: the boot id, the
 * pid namespace, and the process's start time in clock ticks since boot
 * (/proc/<pid>/stat field 22). Null where /proc does not say.
 */
function processIdentity(pid) {
  const stat = readTrimmed(`/proc/${pid}/stat`);
  // The command name, field 2, is in parentheses and may hold spaces and parentheses itself.
  const fields = stat === null ? null : stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  let pidNamespace = null;
  try {
    pidNamespace = fs.readlinkSync("/proc/self/ns/pid");
  } catch {
    // Not Linux, or /proc is not mounted.
  }
  return {
    bootId: readTrimmed("/proc/sys/kernel/random/boot_id"),
    pidNamespace,
    processStart: fields?.[19] ?? null,
    state: fields?.[0] ?? null,
  };
}

/**
 * Whether the process a lock names still runs: "running", "gone", or null
 * when the lock does not say enough to tell (written by an older version, in
 * another pid namespace, or where /proc cannot be read). "gone" needs proof:
 * another boot, or no process with that pid and start time.
 */
function holderStatus(holder) {
  return judgeHolder(holder, processIdentity(holder.pid), () => processAlive(holder.pid));
}

/**
 * holderStatus's rule, given what /proc says about the holder's pid now
 * (`here`, processIdentity's shape) and whether a process with that pid runs.
 * A zombie (Z) or dead (X) process with the recorded start time is gone.
 */
export function judgeHolder(holder, here, alive) {
  const { bootId, pidNamespace, processStart } = holder;
  if (typeof bootId !== "string" || typeof processStart !== "string" || here.bootId === null) {
    return null;
  }
  if (bootId !== here.bootId) {
    return "gone";
  }
  if (pidNamespace !== here.pidNamespace || here.pidNamespace === null) {
    return null;
  }
  if (here.processStart === null) {
    return alive() ? null : "gone";
  }
  return here.processStart === processStart && here.state !== "Z" && here.state !== "X" ? "running" : "gone";
}

/** This process's lock record: purpose, pid, time, and processIdentity's fields. */
function lockRecord(purpose) {
  const { bootId, pidNamespace, processStart } = processIdentity(process.pid);
  return `${JSON.stringify({ purpose, pid: process.pid, startedAt: new Date().toISOString(), bootId, pidNamespace, processStart })}\n`;
}

/** Creates `file` holding `text`, whole, only if it does not exist (link(2) of a written temporary file). */
function createWhole(file, text) {
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
  try {
    fs.linkSync(temporary, file);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Removes the lock file of a drill that is proven gone, so the caller can
 * create its own. Returns false, having changed nothing, when another run is
 * taking it over right now (the caller looks again shortly).
 *
 * Takers are serialised by a sentinel named for the dead lock's inode and
 * created whole (createWhole), so it always says who made it. Only the run
 * that creates it re-reads the lock and removes it, and only if it is still
 * that very file: same inode, same text. Nothing else removes that file (its
 * drill is gone, and every other taker of it waits for the sentinel), so it
 * cannot change between that check and the unlink. A sentinel whose maker is
 * proven gone (killed mid-takeover) is passed over for the next generation.
 * Sentinels are removed only once the dead lock is gone, when every later
 * re-check fails. The path is never left empty while the lock is live.
 */
export function takeOverDeadDrillLock(lockPath, holder, logger) {
  const sentinel = (generation) => `${lockPath}.takeover-${holder.ino}-${generation}`;
  const record = lockRecord("lock takeover");
  let generation = 1;
  while (!createWhole(sentinel(generation), record)) {
    const maker = readLockHolder(sentinel(generation));
    if (maker === null || holderStatus(maker) !== "gone") {
      return false;
    }
    generation += 1;
  }
  try {
    const current = readLockHolder(lockPath);
    if (current !== null && current.ino === holder.ino && current.text === holder.text) {
      fs.unlinkSync(lockPath);
      logger?.warn(`Took over the lock of a restore drill that is no longer running (pid ${holder.pid}, started ${String(holder.startedAt)}).`);
    }
  } finally {
    for (let made = 1; made <= generation; made += 1) {
      fs.rmSync(sentinel(made), { force: true });
    }
  }
  return true;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Whether a backup or restore is asking the drill holding the lock to give way. */
export function drillYieldRequested(backupDir, now = Date.now()) {
  try {
    const age = now - fs.statSync(path.join(backupDir, DRILL_YIELD_FILE)).mtimeMs;
    return age >= -1000 && age < YIELD_REQUEST_FRESH_MS;
  } catch {
    return false;
  }
}

/**
 * Takes the backup lock, or throws LockHeldError. A backup or restore that
 * finds a live restore drill holding it asks the drill to give way and waits
 * up to `drillWaitMs` (the backup always wins: the weekly drill can run again,
 * a missed nightly cannot). A drill never waits. Anyone takes over the lock of
 * a drill that is proven gone (holderStatus); a drill changes no live state,
 * so nothing it left half done needs an operator. A killed backup's or
 * restore's lock is never taken over: live state may be mid-change.
 */
export function acquireLock({ backupDir, purpose, logger, drillWaitMs = DRILL_YIELD_WAIT_MS }) {
  ensureDirectory(backupDir, 0o700);
  const lockPath = path.join(backupDir, BACKUP_LOCK_FILE);
  const yieldPath = path.join(backupDir, DRILL_YIELD_FILE);
  const isDrill = purpose.startsWith(DRILL_PURPOSE_PREFIX);
  const started = Date.now();
  const deadline = started + drillWaitMs;
  let asked = false;
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if (!error || error.code !== "EEXIST") {
        throw error;
      }
    }
    const holder = readLockHolder(lockPath);
    if (holder === null && Date.now() - started < 1000) {
      // The holder creates the file, then writes it: give it a moment.
      sleepSync(LOCK_POLL_MS);
      continue;
    }
    const status = holder === null ? null : holderStatus(holder);
    const drillHeld = holder !== null && holder.purpose.startsWith(DRILL_PURPOSE_PREFIX);
    if (drillHeld && status === "gone") {
      if (!takeOverDeadDrillLock(lockPath, holder, logger)) {
        if (Date.now() - started > TAKEOVER_WAIT_MS) {
          throw new LockHeldError(`Another run has been taking over the lock ${lockPath} of a restore drill that is no longer running for over ${TAKEOVER_WAIT_MS / 1000} seconds; remove ${lockPath}.takeover-* once no backup, restore or drill runs.`, { holder, holderAlive: false });
        }
        sleepSync(10);
      }
      continue;
    }
    const holderAlive = holder !== null && (status === "running" || (status === null && processAlive(holder.pid)));
    const drillHolds = holderAlive && drillHeld;
    if (!isDrill && drillHolds && Date.now() < deadline) {
      fs.writeFileSync(yieldPath, `${JSON.stringify({ purpose, pid: process.pid })}\n`, { mode: 0o600 });
      if (!asked && logger !== undefined) {
        logger.info(`A restore drill (pid ${holder.pid}) holds the lock; it has been asked to give way. Waiting up to ${Math.round(drillWaitMs / 60_000)} minutes.`);
      }
      asked = true;
      sleepSync(LOCK_POLL_MS);
      continue;
    }
    if (asked) {
      fs.rmSync(yieldPath, { force: true });
    }
    const shown = holder === null ? "" : `: ${holder.text.trim()}`;
    throw new LockHeldError(
      (asked && drillHolds ? `The restore drill holding the lock did not give way within ${Math.round(drillWaitMs / 60_000)} minutes. ` : "") +
        `Another backup, restore, or restore drill appears to be running (lock ${lockPath}${shown}). ` +
        "Wait for it to finish. A backup or restore that was killed (SIGKILL, a crash, or a power loss) leaves this file behind and every later run stops here " +
        "(a killed drill's lock is taken over by the next run). " +
        "Before you remove it, check that nothing is running: `systemctl status confab-backup.service confab-backup-verify.service` shows neither active, " +
        "and `ps -o pid,lstart,args -p <pid>` with the pid above shows no node process running scripts/backup.mjs, scripts/restore.mjs, or scripts/backup-verify.mjs. " +
        "If a restore was killed, read \"Interrupted or partial restore\" in docs/deployment.md before running anything else. " +
        `Then run \`rm ${lockPath}\`.`,
      { holder, holderAlive },
    );
  }
  if (asked) {
    fs.rmSync(yieldPath, { force: true });
  }
  fs.writeFileSync(fd, lockRecord(purpose));
  fs.closeSync(fd);
  if (logger !== undefined) {
    logger.info(`Acquired operation lock ${lockPath}`);
  }
  let released = false;
  return {
    path: lockPath,
    get held() {
      return !released;
    },
    release() {
      if (released) {
        return;
      }
      released = true;
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        // Lock cleanup is best-effort; a stale lock is reported on the next run.
      }
    },
  };
}

/**
 * A restore saves the configuration files it is about to replace in a
 * directory of this name in the backup directory, so a roll-back that cannot
 * put them back leaves the operator the bytes to put back. The restore
 * removes it once the previous files are back or the restore succeeded; a
 * crash or a failed roll-back leaves it, with old secrets in it.
 */
export const PREVIOUS_CONFIG_DIR_PREFIX = ".restore-previous-config-";

/** How old a leftover previous-configuration directory is before a successful restore removes it. */
export const PREVIOUS_CONFIG_DIR_STALE_MS = 24 * 60 * 60 * 1000;

function listPreviousConfigDirs(backupDir) {
  let entries;
  try {
    entries = fs.readdirSync(backupDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(PREVIOUS_CONFIG_DIR_PREFIX))
    .map((entry) => {
      const dir = path.join(backupDir, entry.name);
      return { dir, mtimeMs: fs.statSync(dir).mtimeMs };
    });
}

/** Names each previous-configuration directory an earlier restore left, one line each. */
export function reportPreviousConfigDirs({ backupDir, logger }) {
  for (const { dir } of listPreviousConfigDirs(backupDir)) {
    logger.warn(
      `${dir} was left by a restore that crashed or could not roll back: it holds the deployment configuration files from before that restore, secrets included (index.json says where each one belongs). Remove it once the configuration in place is confirmed. A restore that succeeds removes it when it is more than a day old, so copy what you still need from it first.`,
    );
  }
}

/**
 * Removes the previous-configuration directories older than `maxAgeMs`. Run
 * after a restore succeeded, so the configuration in place is the one it
 * restored and checked.
 */
export function removeStalePreviousConfigDirs({ backupDir, logger, nowMs = Date.now(), maxAgeMs = PREVIOUS_CONFIG_DIR_STALE_MS }) {
  for (const { dir, mtimeMs } of listPreviousConfigDirs(backupDir)) {
    if (nowMs - mtimeMs < maxAgeMs) {
      continue;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      logger.info(`Removed ${dir}, the configuration from before an earlier restore, now that this restore succeeded.`);
    } catch (error) {
      logger.warn(`Could not remove ${dir}, which holds old configuration files and secrets: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export function warnIfBackupDirPermissive(backupDir, logger) {
  try {
    const mode = fs.statSync(backupDir).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      logger.warn(
        `Backup directory ${backupDir} is accessible to group/other users (mode ${mode.toString(8)}). It contains private chat data and deployment configuration; chmod 700 is recommended.`,
      );
    }
  } catch {
    // Directory existence is handled by the caller.
  }
}

/**
 * Tightens an existing backup base directory to 0700. `mkdir` only applies its
 * mode when it creates the directory, so a pre-existing loose directory would
 * otherwise stay readable by group/other. Falls back to a warning when the
 * directory cannot be changed (for example, owned by another user).
 */
export function tightenBackupDirPermissions(backupDir, logger) {
  try {
    const mode = fs.statSync(backupDir).mode & 0o777;
    if ((mode & 0o077) === 0) {
      return;
    }
    fs.chmodSync(backupDir, 0o700);
    logger.info(`Tightened backup directory ${backupDir} from mode ${mode.toString(8)} to 700.`);
  } catch {
    warnIfBackupDirPermissive(backupDir, logger);
  }
}

/**
 * Checks that the backup destination is separate from the live data volume
 * (neither inside it nor containing it on the host filesystem).
 */
export function assertBackupDestinationSeparate({ backupDir, dataMount, logger }) {
  const backupResolved = realOrResolved(backupDir);
  const dataResolved = realOrResolved(dataMount.hostPath);
  if (pathInside(dataResolved, backupResolved)) {
    throw new Error(
      `Backup destination ${backupDir} is inside the live data volume (${dataMount.hostPath}). Choose a separate host directory such as /var/backups/confab; a backup must not live inside the data it protects.`,
    );
  }
  if (pathInside(backupResolved, dataResolved)) {
    throw new Error(
      `Backup destination ${backupDir} contains the live data volume (${dataMount.hostPath}). Choose a separate host directory such as /var/backups/confab.`,
    );
  }
  if (backupResolved.startsWith("/var/lib/docker/")) {
    logger.warn(
      `Backup destination ${backupDir} is inside Docker's own storage (/var/lib/docker). Prefer different storage from the data volume for host-loss protection.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Data directory capture and validation
// ---------------------------------------------------------------------------

/** Copies the entire /data directory out of a stopped workerd container. */
export function copyDataFromContainer({ containerId, destination, timeoutMs }) {
  ensureDirectory(destination, 0o700);
  const result = docker(["cp", `${containerId}:/data/.`, destination], {
    allowFailure: true,
    timeoutMs: timeoutMs ?? COPY_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    throw new Error(
      `Failed to copy /data from stopped workerd container ${containerId}: ${trimOutput(result.stderr) || `docker cp exited ${String(result.status)}`}`,
    );
  }
  return { destination };
}

/**
 * Readies a copy of /data for a snapshot: removes every name that belongs to
 * a restore (RESTORE_RESERVED_NAMES), so the manifest, made afterwards,
 * describes exactly the data. Returns the restore state the copy showed,
 * whether a snapshot of it may be committed (RESTORE_STATES[state].backup),
 * and, when an interrupted restore waits for the operator, what to say.
 */
export function readyCopiedDataForSnapshot(dataDir, dataMount) {
  const state = restoreStateOfCopy(dataDir);
  // Stopped before its first move: the copy is empty and /data holds all of the data.
  const emptyCopy = state === "split" && fs.readdirSync(path.join(dataDir, RESTORE_SAFETY_DIR_NAME)).length === 0;
  for (const name of RESTORE_RESERVED_NAMES) {
    fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
  }
  const { pending, backup } = RESTORE_STATES[state];
  return { state, commit: backup === "commit" || emptyCopy, pending: pending ? restoreStateMessage(state, dataMount, { emptyCopy }) : null };
}

/**
 * Removes from a copy of a stopped workerd's /data each empty `<db>.sqlite-wal`
 * beside its database in the Worker's SQLite directory, and that database's
 * `-shm`. The online snapshot helper leaves that pair when it reads a database
 * workerd had closed (an idle Durable Object): a read-only connection recreates
 * both files and cannot delete them, and workerd's stop removes only the files
 * of databases it has open. An empty log holds no frame, so the database file
 * is the whole of the data. The live files are left alone: workerd removes
 * them when it next opens and closes that database. A non-empty log, a `-shm`
 * without an empty log, and a log without its database stay in the copy for
 * assertDataSnapshotValid to refuse. Returns the paths removed.
 */
export function dropEmptyWalFiles(dataDir, sqliteDir) {
  const directory = path.join(dataDir, sqliteDir);
  const stats = (name) => fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false });
  const dropped = [];
  for (const name of fs.existsSync(directory) ? fs.readdirSync(directory).sort() : []) {
    const database = /^(.+\.sqlite)-wal$/.exec(name)?.[1];
    const wal = stats(name);
    if (database === undefined || !wal?.isFile() || wal.size !== 0 || !stats(database)?.isFile()) {
      continue;
    }
    for (const side of [name, `${database}-shm`]) {
      if (stats(side)?.isFile()) {
        fs.rmSync(path.join(directory, side));
        dropped.push(`${sqliteDir}/${side}`);
      }
    }
  }
  return dropped;
}

/** Hashes and records every file in a copied data directory. */
export function collectDataManifest(dataDir) {
  requireDirectory(dataDir, "Copied data directory");
  const topLevel = listTopLevelEntries(dataDir);
  const relativeFiles = listFilesRecursive(dataDir);
  const files = [];
  let totalBytes = 0;
  let walFiles = 0;
  let shmFiles = 0;
  for (const relative of relativeFiles) {
    const absolute = path.join(dataDir, ...relative.split("/"));
    const stats = fs.statSync(absolute);
    if (!stats.isFile()) {
      throw new Error(`Unexpected non-regular file in copied data: ${relative}`);
    }
    const digest = sha256File(absolute);
    files.push({ path: relative, size: stats.size, sha256: digest });
    totalBytes += stats.size;
    if (/\.sqlite-wal$/.test(relative)) {
      walFiles += 1;
    }
    if (/\.sqlite-shm$/.test(relative)) {
      shmFiles += 1;
    }
  }
  return {
    topLevel,
    files,
    fileCount: files.length,
    totalBytes,
    walFiles,
    shmFiles,
  };
}

/**
 * Verifies that copied data looks like a quiesced Confab data directory for
 * the expected Worker name and state layout: both SQLite and local R2 present,
 * no remaining SQLite WAL/SHM files.
 */
export function assertDataSnapshotValid({ dataManifest, workerLayout }) {
  const problems = [];
  if (dataManifest.walFiles > 0 || dataManifest.shmFiles > 0) {
    problems.push(
      `${dataManifest.walFiles} SQLite WAL and ${dataManifest.shmFiles} SHM file(s) remain in the copied data; workerd may not have checkpointed cleanly.`,
    );
  }
  if (!dataManifest.topLevel.includes(workerLayout.sqliteDir)) {
    problems.push(`copied data is missing ${workerLayout.sqliteDir}/ (Worker ${workerLayout.name} / DO ${workerLayout.durableObjectClass}).`);
  }
  if (!dataManifest.topLevel.includes(workerLayout.r2Dir)) {
    problems.push(`copied data is missing ${workerLayout.r2Dir}/ (local R2 binding ${workerLayout.r2Binding}).`);
  }
  const sqliteFiles = dataManifest.files.filter(
    (file) => file.path.startsWith(`${workerLayout.sqliteDir}/`) && file.path.endsWith(".sqlite"),
  );
  if (sqliteFiles.length === 0) {
    problems.push(`copied data contains no SQLite database under ${workerLayout.sqliteDir}/.`);
  }
  const r2Files = dataManifest.files.filter((file) => file.path.startsWith(`${workerLayout.r2Dir}/`));
  if (r2Files.length === 0) {
    problems.push(`copied data contains no local R2 files under ${workerLayout.r2Dir}/.`);
  }
  if (problems.length > 0) {
    throw new Error(`Copied data directory is not a valid quiesced snapshot:\n- ${problems.join("\n- ")}`);
  }
  return { sqliteFiles: sqliteFiles.length, r2Files: r2Files.length };
}

// ---------------------------------------------------------------------------
// Restore data helper (short-lived root container on the pinned Caddy image)
// ---------------------------------------------------------------------------

// ---- The restore's states in the data volume ------------------------------
//
// One table for the swap, its rollback, the finish, both operator commands
// (--discard-safety-copy, --roll-back-to-safety-copy) and the nightly backup.
// The state follows from the phase marker /data/.confab-restore-phase and
// from whether the safety copy /data/.confab-restore-old exists:
//
// | state    | marker  | copy    | /data holds                         | the copy holds          | roll back             | discard   | backup         |
// | idle     | none    | absent  | the live data                       | -                       | nothing               | nothing   | commits        |
// | leftover | aside,  | absent  | complete data: from before the      | -                       | clean up              | clean up  | commits        |
// |          | swapped |         | restore (aside), or the restore's,  |                         |                       |           |                |
// |          |         |         | verified (swapped)                  |                         |                       |           |                |
// | split    | aside   | present | part of the data from before        | the rest of it          | move the copy back    | refuses   | refuses (*)    |
// | partial  | partial | present | an incomplete copy of the snapshot  | all of the data from    | delete /data, then    | refuses   | refuses        |
// |          |         |         |                                     | before the restore      | as for split          |           |                |
// | swapped  | swapped | present | the snapshot, never verified, and   | all of the data from    | marker undoing, then  | finishes  | commits, fails |
// |          |         |         | whatever chat wrote since           | before the restore      | as for undoing        |           |                |
// | undoing  | undoing | present | the restored data, or part of it    | all of the data from    | move /data into       | refuses   | refuses        |
// |          |         |         | (the rest is in .confab-restore-    | before the restore      | .confab-restore-done, |           |                |
// |          |         |         | done)                               |                         | then as for split     |           |                |
// | legacy   | none    | present | unknown: an older version recorded no phase, so the copy may   | refuses               | refuses   | commits, fails |
// |          |         |         | hold all of the previous data, part of it, or part deleted     |                       |           |                |
// | unknown  | anything else                                                                    | refuses               | refuses   | refuses        |
//
// "Refuses" changes nothing and says what each side holds. A restore starts
// only from idle or leftover. "Commits, fails": the nightly snapshot holds
// /data without the restore's names and the run exits non-zero
// (safety_copy_pending); in split, partial, undoing and unknown /data is
// incomplete, so no snapshot is committed. (*) A split whose copy is still
// empty (stopped before the first move) has all of the data in /data: commits,
// fails.
//
// The swap: idle -> marker aside -> each entry of /data renamed into the copy
// (split) -> marker partial -> the snapshot copied in and chowned (partial)
// -> marker swapped (swapped). Finishing, once health passed: the copy is
// renamed to .confab-restore-done, which is the commit (leftover), then the
// marker and that directory are removed (idle).
// The roll-back from swapped: marker undoing, .confab-restore-done made and
// the next marker (aside) written to its temporary file, all before the first
// move (undoing) -> each entry of /data renamed into .confab-restore-done ->
// that marker renamed into place (split). From partial: each entry of /data,
// an incomplete copy of a snapshot that is still whole, deleted -> marker
// aside (split). From split: each entry of the copy renamed back -> the empty
// copy removed (leftover) -> the marker and .confab-restore-done removed
// (idle).
//
// Why a crash anywhere is recoverable without loss: an entry moves by
// rename(2) within one file system, so it is in exactly one place, and a move
// never overwrites (an entry already at the target stops the move). Before a
// marker changes, `sync -f` makes every earlier move or deletion durable, and
// the new marker is written to a new file, synced and renamed into place, so
// after a crash the marker never claims more than the moves made. Within a
// phase any subset of its moves may have happened, and that phase's recovery
// handles every subset: in partial, a crash after some or all of the
// incomplete copy was deleted reads as partial again, and deleting the rest
// and writing the marker can run again. Only the incomplete copy is deleted
// before what replaces it is complete: the restored data only after the
// previous data is back, the previous data only by the finish's rename after
// health passed. Every step can run again.
//
// A full disk: moves, deletions and renames need no free space. The roll-back
// from partial deletes the incomplete copy before it writes anything, so its
// only write (the marker) comes after space was freed. The roll-back from
// swapped writes its marker, its directory and its next marker before anything
// moves: if there is no room even for those, it stops with /data unchanged
// (the restored data, complete) and the restore leaves chat stopped and says
// so; the restored data is never deleted to make room. The restore's
// free-space check keeps a margin for these.
// Entries with the reserved names inside a snapshot are never restored.
const RESTORE_STATE_PRELUDE = `
set -eu
SAFETY=/data/${RESTORE_SAFETY_DIR_NAME}
DONE=/data/${RESTORE_DONE_DIR_NAME}
PHASE=/data/${RESTORE_PHASE_FILE_NAME}
reserved() {
  case "$1" in
    ${RESTORE_RESERVED_NAMES.join("|")}) return 0 ;;
  esac
  return 1
}
move_entries() {
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name=\${entry##*/}
    reserved "$name" && continue
    if [ -e "$2/$name" ] || [ -L "$2/$name" ]; then
      echo "Both $1 and $2 hold $name; nothing was moved over it." >&2
      return 1
    fi
    mv "$entry" "$2/$name" || return 1
  done
}
remove_entries() {
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    reserved "\${entry##*/}" && continue
    rm -rf "$entry" || return 1
  done
}
phase() {
  if [ -e "$PHASE" ]; then cat "$PHASE"; else echo none; fi
}
commit_phase() {
  sync -f /data && mv "$PHASE.new" "$PHASE" && sync -f /data
}
# busybox printf says nothing when a write fails (ENOSPC included), so this says what failed and how much room is left.
write_marker() {
  printf '%s\\n' "$1" > "$PHASE.new" && return
  echo "Could not write the restore's phase marker ($1) to $PHASE.new; the file system that holds /data has $(stat -f -c '%a blocks of %S bytes' /data) free." >&2
  return 1
}
set_phase() {
  write_marker "$1" && commit_phase
}
clear_phase() {
  sync -f /data && rm -f "$PHASE" "$PHASE.new" && sync -f /data
}
state() {
  current=$(phase)
  if [ -d "$SAFETY" ] && [ ! -L "$SAFETY" ]; then
    case "$current" in
      none) echo legacy ;; aside) echo split ;; partial) echo partial ;; swapped) echo swapped ;; undoing) echo undoing ;; *) echo unknown ;;
    esac
  elif [ -e "$SAFETY" ] || [ -L "$SAFETY" ]; then
    echo unknown
  else
    case "$current" in
      none) echo idle ;; aside|swapped) echo leftover ;; *) echo unknown ;;
    esac
  fi
}
clean_up() {
  clear_phase && rm -rf "$DONE"
}
roll_back() {
  case "$(state)" in
    idle|leftover) return ;;
    swapped) set_phase undoing || return 1 ;;
    undoing|split|partial) ;;
    *) echo "restore-state-refused $(state)"; return 3 ;;
  esac
  case "$(phase)" in
    undoing) mkdir -p "$DONE" && write_marker aside && move_entries /data "$DONE" && commit_phase || return 1 ;;
    partial) remove_entries /data && set_phase aside || return 1 ;;
  esac
  move_entries "$SAFETY" /data && sync -f /data && rmdir "$SAFETY"
}
finish() {
  case "$(state)" in
    idle|leftover) clean_up; return ;;
    swapped) rm -rf "$DONE" && mv "$SAFETY" "$DONE" && clean_up ;;
    *) echo "restore-state-refused $(state)"; return 3 ;;
  esac
}
`;

/** The data volume's restore states (see the table above): what a refusal says each side holds, and what each command does. */
export const RESTORE_STATES = Object.freeze({
  idle: { pending: false, backup: "commit", data: "the live data", copy: null },
  leftover: { pending: false, backup: "commit", data: "complete data", copy: null },
  split: {
    pending: true,
    backup: "refuse",
    stopped: "while moving the data from before it aside",
    data: "part of the data from before that restore",
    copy: "the rest of it; no snapshot data had been copied yet",
  },
  partial: {
    pending: true,
    backup: "refuse",
    stopped: "while copying the snapshot in (or a roll-back stopped while deleting that copy)",
    data: "an incomplete copy of the snapshot",
    copy: "all of the data from before that restore",
  },
  swapped: {
    pending: true,
    backup: "commit",
    stopped: "after the snapshot was copied in, before it was verified",
    data: "the snapshot's data, which that restore never verified, and anything chat wrote after it came back",
    copy: "all of the data from before that restore",
  },
  undoing: {
    pending: true,
    backup: "refuse",
    stopped: "while its roll-back was moving the restored data aside",
    data: `the restored data or part of it (the rest is in ${RESTORE_DONE_DIR_NAME})`,
    copy: "all of the data from before that restore",
  },
  legacy: {
    pending: true,
    backup: "commit",
    stopped: "under an older version, which recorded no phase",
    data: "what that restore left: this version cannot tell whether that is complete",
    copy: "all of the data from before that restore, or part of it (the rest still in /data), or what an interrupted clean-up had not yet deleted",
  },
  unknown: {
    pending: true,
    backup: "refuse",
    stopped: "and left a phase marker this version does not recognise with it",
    data: "data in a state this version cannot tell",
    copy: "an unknown part of the data",
  },
});

/** The restore state a copy of /data shows (the same rule as the helper's state()), read from the copy itself. */
export function restoreStateOfCopy(dataDir) {
  let marker = "none";
  try {
    // $(cat) drops trailing newlines and nothing else.
    marker = fs.readFileSync(path.join(dataDir, RESTORE_PHASE_FILE_NAME), "utf8").replace(/\n+$/, "");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      marker = "unreadable";
    }
  }
  let copy = "absent";
  try {
    copy = fs.lstatSync(path.join(dataDir, RESTORE_SAFETY_DIR_NAME)).isDirectory() ? "dir" : "other";
  } catch {
    // absent
  }
  const byMarker =
    copy === "dir"
      ? { none: "legacy", aside: "split", partial: "partial", swapped: "swapped", undoing: "undoing" }
      : copy === "absent"
        ? { none: "idle", aside: "leftover", swapped: "leftover" }
        : {};
  return Object.hasOwn(byMarker, marker) ? byMarker[marker] : "unknown";
}

/** What an interrupted restore left, what each side holds, and the way forward, for a state whose `pending` is true. */
export function restoreStateMessage(state, dataMount, { emptyCopy = false } = {}) {
  const where = dataMount.type === "volume" ? `the data volume ${dataMount.name}` : `the data directory ${dataMount.hostPath}`;
  if (emptyCopy) {
    return (
      `An interrupted restore left an empty ${RESTORE_SAFETY_DIR_NAME} in ${where}, so /data holds all of the data. Nothing was changed. Run:\n` +
      `  node scripts/restore.mjs --roll-back-to-safety-copy  remove the empty safety copy, the phase marker, and ${RESTORE_DONE_DIR_NAME} if an earlier roll-back left it (it holds only restored data that roll-back moved aside); the data in /data is not moved or deleted\n` +
      'See "Interrupted or partial restore" in docs/deployment.md.'
    );
  }
  const info = RESTORE_STATES[state];
  const facts =
    `An interrupted restore left ${RESTORE_SAFETY_DIR_NAME} in ${where}. It stopped ${info.stopped}: ` +
    `/data holds ${info.data}, and ${RESTORE_SAFETY_DIR_NAME} holds ${info.copy}. Nothing was changed. `;
  if (state === "swapped") {
    return (
      `${facts}Decide which data to keep, then run one of:\n` +
      "  node scripts/restore.mjs --discard-safety-copy       keep the current data and delete the safety copy\n" +
      "  node scripts/restore.mjs --roll-back-to-safety-copy  put the safety copy back, replacing the current data\n" +
      'See "Interrupted or partial restore" in docs/deployment.md.'
    );
  }
  if (state === "split" || state === "partial" || state === "undoing") {
    const rollBack = {
      split: "move the rest of the data back; nothing is deleted",
      partial: "delete the incomplete copy, then put the data from before that restore back",
      undoing: "finish moving the restored data aside, put the data from before that restore back, then delete the restored data",
    }[state];
    return (
      `${facts}/data is not complete, so it cannot be kept. Run:\n` +
      `  node scripts/restore.mjs --roll-back-to-safety-copy  ${rollBack}\n` +
      'See "Interrupted or partial restore" in docs/deployment.md.'
    );
  }
  return (
    `${facts}Neither --discard-safety-copy nor --roll-back-to-safety-copy acts on it, because either could lose data. ` +
    'Follow "A safety copy this version cannot read" in docs/deployment.md.'
  );
}

/**
 * Why a backup fails when workerd is already stopped with a non-zero exit
 * code, so it cannot be stopped gracefully. On a volume that may be
 * incomplete (a state whose backup refuses, or legacy) that is the
 * interrupted restore, and starting workerd is never the advice.
 */
export function stoppedWorkerdFailure(state, dataMount, exitCode) {
  if (RESTORE_STATES[state].backup === "refuse" || state === "legacy") {
    return {
      code: "safety_copy_pending",
      message: `${restoreStateMessage(state, dataMount)} No snapshot was created: /data ${state === "legacy" ? "may not be" : "is not"} complete. Do not start workerd before you resolve it.`,
    };
  }
  return {
    code: "stop_failed",
    message:
      `workerd is not running and its previous exit code was ${exitCode}, which suggests it did not stop gracefully. ` +
      "Start the service, confirm health, and rerun the backup so it can be stopped gracefully; no snapshot was created and prior snapshots are untouched.",
  };
}

const RESTORE_DATA_SCRIPT = `${RESTORE_STATE_PRELUDE}
case "$(state)" in
  idle|leftover) clean_up ;;
  *) echo "restore-data-refused-safety-copy $(state)"; exit 3 ;;
esac
fail() {
  echo "$1; rolling back the previous data directory." >&2
  { roll_back && clean_up; } || echo "The rollback did not finish." >&2
  exit 1
}
set_phase aside
mkdir "$SAFETY"
move_entries /data "$SAFETY" || fail "Moving the previous data directory aside failed"
set_phase partial || fail "Recording the restore's phase failed"
for entry in /restore/${DATA_DIR_NAME}/* /restore/${DATA_DIR_NAME}/.[!.]* /restore/${DATA_DIR_NAME}/..?*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  reserved "\${entry##*/}" && continue
  cp -a "$entry" /data/ || fail "Copying snapshot data failed"
done
{ chown -R 65532:65532 /data && chmod -R u+rwX /data; } || fail "Setting restored ownership (65532:65532) failed"
set_phase swapped || fail "Recording the restore's phase failed"
echo "restore-data-ok"
`;

const ROLLBACK_DATA_SCRIPT = `${RESTORE_STATE_PRELUDE}
roll_back && clean_up && echo "rollback-data-ok"
`;

// The roll-back without the clean-up: /data is left leftover (complete, no safety copy).
const ROLLBACK_KEEP_MARKER_SCRIPT = `${RESTORE_STATE_PRELUDE}
roll_back && echo "rollback-data-ok"
`;

// Commits a verified restore, or --discard-safety-copy: the rename is the commit.
const FINISH_DATA_SCRIPT = `${RESTORE_STATE_PRELUDE}
finish && echo "finish-data-ok"
`;

const RESTORE_STATE_SCRIPT = `${RESTORE_STATE_PRELUDE}
echo "restore-state $(state)"
echo "data-space $(stat -f -c '%a %S' /data)"
echo "restore-phase $(phase | tr -c 'a-z\\n' '?' | head -n 1) $(stat -c %Y "$PHASE" 2> /dev/null || echo 0)"
`;

/** The helper scripts, for the Docker test that stops each at every step: each starts with `prelude`. */
export const RESTORE_DATA_SCRIPTS = Object.freeze({
  prelude: RESTORE_STATE_PRELUDE,
  swap: RESTORE_DATA_SCRIPT,
  rollBack: ROLLBACK_DATA_SCRIPT,
  finish: FINISH_DATA_SCRIPT,
  state: RESTORE_STATE_SCRIPT,
});

const INSPECT_DATA_SCRIPT = `
set -eu
printf 'ROOT %s\\n' "$(stat -c '%u:%g' /data)"
ls -A /data | while IFS= read -r entry; do printf 'TOP %s\\n' "$entry"; done
find /data -mindepth 1 -exec stat -c 'OWN %u:%g %n' {} +
`;

function dataMountArgs(dataMount, extraMounts = []) {
  const args = [];
  if (dataMount.type === "volume") {
    args.push("--mount", `type=volume,source=${dataMount.name},target=/data,volume-nocopy`);
  } else if (dataMount.type === "bind") {
    if (!path.isAbsolute(dataMount.hostPath)) {
      throw new Error(`Bind data mount source must be an absolute path: ${String(dataMount.hostPath)}`);
    }
    args.push("-v", `${dataMount.hostPath}:/data`);
  } else {
    throw new Error(`Unsupported data mount type ${JSON.stringify(dataMount.type)}.`);
  }
  for (const extra of extraMounts) {
    args.push(extra);
  }
  return args;
}

/** The data helper label's value: which data volume or directory a helper works on, so one install never touches another's helpers. */
export function dataHelperLabel(dataMount) {
  const target = dataMount.type === "volume" ? `volume:${dataMount.name}` : `bind:${sha256Text(path.resolve(dataMount.hostPath)).slice(0, 32)}`;
  return `${DATA_HELPER_LABEL}=${target}`;
}

/**
 * Runs a short-lived root shell helper container (no network) against /data.
 * The timeout is real: the CLI is killed with SIGKILL and the named container
 * removed. A gentler signal is forwarded to the shell, which as PID 1 may
 * ignore it, and the CLI would then wait for the container to exit. `timedOut` says the helper was stopped, so whatever it
 * was doing may be half done. Throws if the container cannot be removed.
 */
export function runDataHelper({ dataMount, helperImage, extraMounts = [], script, timeoutMs = 300_000 }) {
  const name = `confab-data-helper-${crypto.randomBytes(6).toString("hex")}`;
  const args = [
    "run",
    "--rm",
    "--name",
    name,
    "--label",
    dataHelperLabel(dataMount),
    "--network",
    "none",
    "--user",
    "0:0",
    ...dataMountArgs(dataMount, extraMounts),
    "--entrypoint",
    "/bin/sh",
    helperImage,
    "-c",
    script,
  ];
  const result = docker(args, { allowFailure: true, timeoutMs, killSignal: "SIGKILL" });
  const timedOut = result.error?.code === "ETIMEDOUT";
  if (timedOut) {
    docker(["rm", "-f", name], { allowFailure: true, timeoutMs: 60_000 });
    if (docker(["ps", "-aq", "--filter", `name=^${name}$`], { allowFailure: true }).stdout.trim() !== "") {
      throw new Error(`The data helper ${name} timed out after ${timeoutMs}ms and could not be removed; it may still be changing /data. Remove it (docker rm -f ${name}) before anything else.`);
    }
  }
  return { ...result, timedOut };
}

/** A restore refused to start: an interrupted restore left its safety copy. Nothing was changed. */
export class SafetyCopyPresentError extends Error {
  constructor(dataMount, state) {
    super(restoreStateMessage(state, dataMount));
    this.name = "SafetyCopyPresentError";
    this.state = state;
  }
}

/** The restore state of /data (RESTORE_STATES). */
export function readRestoreState({ dataMount, helperImage }) {
  return inspectRestoreState({ dataMount, helperImage }).state;
}

/**
 * The restore state of /data, the free bytes and block size of the file
 * system that holds it, and the phase marker's text (null when it is not
 * plain lowercase letters) and modification time in ms (0 with no marker).
 */
export function inspectRestoreState({ dataMount, helperImage }) {
  const result = runDataHelper({ dataMount, helperImage, script: RESTORE_STATE_SCRIPT, timeoutMs: 120_000 });
  const state = /^restore-state (\w+)$/m.exec(result.stdout)?.[1];
  const space = /^data-space (\d+) (\d+)$/m.exec(result.stdout);
  const phase = /^restore-phase (\S*) (\d+)$/m.exec(result.stdout);
  if (result.status === 0 && state !== undefined && Object.hasOwn(RESTORE_STATES, state) && space !== null) {
    const unit = Number(space[2]);
    return { state, free: Number(space[1]) * unit, unit, phase: /^[a-z]+$/.test(phase?.[1] ?? "") ? phase[1] : null, phaseMtimeMs: Number(phase?.[2] ?? 0) * 1000 };
  }
  throw new Error(`Could not read the restore state of /data: ${trimOutput(result.stderr) || `helper exited ${String(result.status)}`}`);
}

/** Units of margin a restore keeps free beyond the snapshot: directories, the restore's markers, and what chat writes meanwhile. */
export const RESTORE_SPACE_MARGIN_UNITS = 16384;

/**
 * The room a snapshot's data needs in the file system that holds /data, beside
 * the current data, which stays until the restore is verified: its bytes, two
 * allocation units a file (a part-used last block, a directory), and the margin.
 */
export function restoreSpaceNeeded({ totalBytes, fileCount, unit }) {
  return totalBytes + (2 * fileCount + RESTORE_SPACE_MARGIN_UNITS) * unit;
}

/**
 * Finishes a swapped restore: renames the safety copy to .confab-restore-done
 * (the commit) and deletes it; in idle or leftover only removes leftovers.
 * Refuses every other state, having changed nothing. /data is never touched.
 */
export function finishDataRestore({ dataMount, helperImage }) {
  const result = runDataHelper({ dataMount, helperImage, script: FINISH_DATA_SCRIPT, timeoutMs: 3_600_000 });
  if (result.status !== 0 || !result.stdout.includes("finish-data-ok")) {
    const refused = /^restore-state-refused (\w+)$/m.exec(result.stdout)?.[1];
    throw new Error(
      refused !== undefined && Object.hasOwn(RESTORE_STATES, refused)
        ? restoreStateMessage(refused, dataMount)
        : `Could not remove the safety copy.\n${trimOutput(result.stderr) || trimOutput(result.stdout) || `helper exited ${String(result.status)}`}`,
    );
  }
}

/**
 * Replaces /data contents with the snapshot data inside a transactional helper:
 * the previous contents move to a hidden safety directory, the snapshot is
 * copied in, and ownership becomes 65532:65532. A failure inside the helper
 * rolls back before it exits; any failure here (a timeout included) may leave
 * the swap half done, so the caller rolls back with rollbackDataRestore.
 * Throws SafetyCopyPresentError, having changed nothing, unless /data is idle
 * or holds only a finished restore's leftovers (RESTORE_STATES).
 */
export function restoreDataTransaction({ dataMount, helperImage, snapshotDir, logger, timeoutMs = 3_600_000 }) {
  requireDirectory(snapshotDir, "Snapshot directory");
  const result = runDataHelper({
    dataMount,
    helperImage,
    extraMounts: ["-v", `${snapshotDir}:/restore:ro`],
    script: RESTORE_DATA_SCRIPT,
    timeoutMs,
  });
  const refused = /^restore-data-refused-safety-copy (\w+)$/m.exec(result.stdout)?.[1];
  if (result.status === 3 && refused !== undefined && Object.hasOwn(RESTORE_STATES, refused)) {
    throw new SafetyCopyPresentError(dataMount, refused);
  }
  if (result.timedOut) {
    throw new Error(`Restoring data into /data did not finish within ${Math.round(timeoutMs / 1000)}s; the helper was stopped.`);
  }
  if (result.status !== 0 || !result.stdout.includes("restore-data-ok")) {
    throw new Error(
      `Restoring data into /data failed.\n${trimOutput(result.stderr) || trimOutput(result.stdout) || `helper exited ${String(result.status)}`}`,
    );
  }
  logger?.info("Restored snapshot data into /data with ownership 65532:65532 (previous data staged for rollback)");
}

/**
 * Removes data helper containers a killed docker client left behind (Created
 * or Exited, holding this install's data volume or directory), and throws if
 * one is still running: a restore's helper may still be changing /data, or a
 * killed backup's online snapshot helper still reading it. Called under the
 * backup lock, before anything live changes.
 */
export function clearLeftoverDataHelpers(dataMount) {
  const label = dataHelperLabel(dataMount);
  const listed = docker(["ps", "-a", "--filter", `label=${label}`, "--format", "{{.ID}}\t{{.State}}"]).stdout;
  const leftovers = [];
  for (const line of listed.split(/\r?\n/)) {
    const [id, state] = line.trim().split("\t");
    if (id === undefined || id === "") {
      continue;
    }
    if (state === "running" || state === "restarting") {
      throw new Error(
        `A data helper container (${id}) is still running against /data: a restore's helper, or the online snapshot helper of a backup that was killed. Wait for it to exit (docker ps --filter label=${label}); no live state was changed.`,
      );
    }
    leftovers.push(id);
  }
  if (leftovers.length > 0) {
    docker(["rm", "-f", ...leftovers]);
  }
  return leftovers.length;
}

/** The named volumes Docker holds for a Compose project. */
export function listProjectVolumes(projectName) {
  assertValidComposeProjectName(projectName);
  return docker(["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`])
    .stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The networks Docker holds for a Compose project. */
export function listProjectNetworks(projectName) {
  assertValidComposeProjectName(projectName);
  return docker(["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`])
    .stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The Compose services of a project whose container is running now. */
export function runningServices(projectName) {
  assertValidComposeProjectName(projectName);
  const result = docker([
    "ps",
    "--filter",
    `label=com.docker.compose.project=${projectName}`,
    "--filter",
    "status=running",
    "--format",
    '{{.Label "com.docker.compose.service"}}',
  ]);
  return [...new Set(result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0))].sort();
}

/**
 * Rolls /data back to the data from before the restore, from any state a
 * restore can be in (RESTORE_STATES); repeatable. Refuses legacy and unknown,
 * having changed nothing. With `keepLeftover`, /data is left leftover (the
 * data complete, the marker and .confab-restore-done still there) for
 * finishDataRestore to clean up.
 */
export function rollbackDataRestore({ dataMount, helperImage, logger, keepLeftover = false }) {
  clearLeftoverDataHelpers(dataMount);
  const result = runDataHelper({ dataMount, helperImage, script: keepLeftover ? ROLLBACK_KEEP_MARKER_SCRIPT : ROLLBACK_DATA_SCRIPT, timeoutMs: 3_600_000 });
  if (result.status !== 0 || !result.stdout.includes("rollback-data-ok")) {
    const refused = /^restore-state-refused (\w+)$/m.exec(result.stdout)?.[1];
    throw new Error(
      refused !== undefined && Object.hasOwn(RESTORE_STATES, refused)
        ? restoreStateMessage(refused, dataMount)
        : `Could not roll back /data from the restore safety directory.\n${trimOutput(result.stderr) || trimOutput(result.stdout)}`,
    );
  }
  if (logger !== undefined) {
    logger.info("Rolled the data directory back to its pre-restore contents");
  }
}

/** Commits a restore verified healthy: removes the safety copy and the phase marker. */
export function finalizeDataRestore({ dataMount, helperImage, logger }) {
  try {
    finishDataRestore({ dataMount, helperImage });
  } catch (error) {
    throw new Error(`Restored data is healthy, but the temporary pre-restore data directory could not be removed.\n${formatError(error)}`);
  }
  if (logger !== undefined) {
    logger.info("Removed the temporary pre-restore data safety directory");
  }
}

/**
 * Inspects /data ownership and layout through the helper container. Returns
 * top-level entries, any entries not owned by 65532:65532, and whether the
 * restore safety directory remains.
 */
export function inspectDataOwnership({ dataMount, helperImage }) {
  const result = runDataHelper({ dataMount, helperImage, script: INSPECT_DATA_SCRIPT, timeoutMs: 3_600_000 });
  if (result.status !== 0) {
    throw new Error(
      `Could not inspect /data ownership: ${trimOutput(result.stderr) || trimOutput(result.stdout)}`,
    );
  }
  const topLevel = [];
  const offenders = [];
  let checked = 0;
  let rootOwner = null;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith("ROOT ")) {
      rootOwner = line.slice(5);
    } else if (line.startsWith("TOP ")) {
      topLevel.push(line.slice(4));
    } else if (line.startsWith("OWN ")) {
      const rest = line.slice(4);
      const space = rest.indexOf(" ");
      if (space === -1) {
        continue;
      }
      const owner = rest.slice(0, space);
      const filePath = rest.slice(space + 1);
      checked += 1;
      if (owner !== "65532:65532") {
        offenders.push({ path: filePath, owner });
      }
    }
  }
  topLevel.sort();
  if (rootOwner !== "65532:65532") {
    offenders.unshift({ path: "/data", owner: rootOwner ?? "unknown" });
  }
  return {
    topLevel,
    checked,
    offenders,
    rootOwner,
    safetyDirPresent: topLevel.some((entry) => RESTORE_RESERVED_NAMES.includes(entry)),
    ok: offenders.length === 0 && !topLevel.some((entry) => RESTORE_RESERVED_NAMES.includes(entry)),
  };
}

/** Returns separated stdout, stderr, and combined logs for a container. */
export function getContainerLogs(containerId, options = {}) {
  const result = docker(["logs", containerId], options);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    combined: `${result.stdout}\n${result.stderr}`,
  };
}

/** Returns a short tail of a container's logs for operator diagnostics. */
export function containerLogTail(containerId, { tail = 20, maxLength = 2_000 } = {}) {
  const result = docker(["logs", "--tail", String(tail), containerId], { allowFailure: true });
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  return combined.length > maxLength ? `…${combined.slice(-maxLength)}` : combined;
}

// ---------------------------------------------------------------------------
// Snapshot selection helper for --list / restore
// ---------------------------------------------------------------------------

/** Compares two snapshot entries for display ordering (newest nightly first). */
export function sortSnapshotsForDisplay(snapshots) {
  return [...snapshots].sort((left, right) => {
    if (left.kind !== right.kind) {
      return left.kind === "nightly" ? -1 : 1;
    }
    const leftKey = left.kind === "nightly" ? left.manifest.backupDate : left.manifest.week;
    const rightKey = right.kind === "nightly" ? right.manifest.backupDate : right.manifest.week;
    return rightKey.localeCompare(leftKey);
  });
}
