// Runs restic for one backup destination in a short-lived, locked-down
// container. The argument lists, the docker run line, and the mapping from a
// failed run to a failure code are pure and live in restic-commands.mjs; this
// file is the shell: it reads the secret files, starts the container, and
// returns closed results.
//
// restic's stdout and stderr, and anything a remote repository sends, are
// untrusted. They go through the command's reader and the failure-text
// classifier and are never printed, logged, or put in an error. The only
// ops.docker calls here pass allowFailure, so no failure message can quote a
// command's output.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { FAILURE_HINTS } from "./backup-status.mjs";
import { checkSecretFileStats, parseCredentials } from "./destination-config.mjs";
import {
  RESTIC_EXIT,
  buildDockerRunArgs,
  classifyFailureText,
  compareSnapshotListing,
  expectedSnapshotFiles,
  failureCodeForRestic,
  resticCommands,
} from "./restic-commands.mjs";
import * as ops from "./ops.mjs";

/** restic retries an unreachable repository or refused keys for 15 minutes; the first probe is cut off sooner. */
export const PROBE_TIMEOUT_MS = 45_000;
const RESTIC_CACHE_DIR_NAME = ".restic-cache";
/** Only this much of stdout is read for failure text; restic writes its errors to stderr. */
const STDOUT_CLASSIFY_BYTES = 4096;
/** A partial line longer than this is classified and dropped, so a run's output never piles up in memory. */
const MAX_LINE_BYTES = 1024 * 1024;

/** Why a secret file may not be used (missing, a link, its mode or owner, empty), or null. Never names a value. */
export function secretFileProblem(file, uid) {
  let stats;
  try {
    stats = fs.lstatSync(file);
  } catch {
    return "does not exist or cannot be read";
  }
  const problem = checkSecretFileStats(
    { isFile: stats.isFile(), isSymbolicLink: stats.isSymbolicLink(), mode: stats.mode, uid: stats.uid },
    { uid },
  );
  if (problem !== null) {
    return problem;
  }
  return stats.size === 0 ? "is empty" : null;
}

function jsonObjectProblem(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? null : "is not a JSON object";
  } catch {
    return "is not a JSON object (a service-account key file from the Google Cloud console)";
  }
}

/**
 * Checks a destination's password file, credentials file, and Google
 * credentials file, and reads the credentials. Problems name the destination
 * and the file's role, never a path or a value.
 *
 * @returns {{ credentials: Record<string, string> | null, problems: string[] }}
 */
export function loadSecrets(destination, { uid = process.getuid() } = {}) {
  const problems = [];
  const passwordProblem = secretFileProblem(destination.passwordFile, uid);
  if (passwordProblem !== null) {
    problems.push(`${destination.id}: the password file ${passwordProblem}`);
  }
  if (destination.googleCredentialsFile !== null) {
    const keyProblem = secretFileProblem(destination.googleCredentialsFile, uid) ?? jsonObjectProblem(destination.googleCredentialsFile);
    if (keyProblem !== null) {
      problems.push(`${destination.id}: the Google credentials file ${keyProblem}`);
    }
  }
  let credentials = null;
  if (destination.credentialsFile !== null) {
    const fileProblem = secretFileProblem(destination.credentialsFile, uid);
    if (fileProblem !== null) {
      problems.push(`${destination.id}: the credentials file ${fileProblem}`);
    } else {
      const parsed = parseCredentials(fs.readFileSync(destination.credentialsFile, "utf8"));
      for (const problem of parsed.problems) {
        problems.push(`${destination.id}: the credentials file: ${problem}`);
      }
      credentials = Object.fromEntries(parsed.entries);
    }
  }
  return { credentials, problems };
}

/** The restic cache for one destination, mode 0700, inside the backup directory. */
export function ensureCacheDir(backupDir, destination) {
  const dir = path.join(backupDir, RESTIC_CACHE_DIR_NAME, destination.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(backupDir, RESTIC_CACHE_DIR_NAME), 0o700);
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Calls `onLine` for each complete line of a stream; a line over `maxLineBytes` is passed on cut short. */
function eachLine(stream, onLine, maxLineBytes = MAX_LINE_BYTES) {
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    pending += chunk;
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      onLine(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
    if (pending.length > maxLineBytes) {
      onLine(pending);
      pending = "";
    }
  });
  stream.on("end", () => {
    if (pending !== "") {
      onLine(pending);
    }
  });
}

function removeContainer(name) {
  ops.docker(["rm", "-f", name], { allowFailure: true, timeoutMs: 60_000 });
}

/** How long restic gets to cancel and drop its repository lock before its container is removed. */
const STOP_GRACE_MS = 10_000;

/**
 * Runs one restic command in its container. stdout goes to `onLine` a line at
 * a time; stderr and the head of stdout are read only for a failure hint.
 * `credentials` is what loadSecrets returned: its values go to the docker
 * client's environment, and the container receives them by name (`-e KEY`), so
 * none is in an argument.
 *
 * At `timeoutMs`, or when `signal` aborts, the docker client gets SIGTERM,
 * which it forwards to restic (docker run proxies signals by default);
 * restic cancels and removes its repository lock. A container still there
 * after `stopGraceMs`, or after any run the client did not finish, is
 * removed by name (`docker rm -f`).
 *
 * A reader's `line` may return `false` to stop the run (a command whose output
 * is over its size limit); the result's `stoppedBy` is then "output_limit".
 *
 * @returns {Promise<{ exitCode: number | null, stoppedBy: "timeout" | "signal" | "output_limit" | null, failureHint: "auth" | "network" | null }>}
 */
export function runRestic({
  destination,
  resticArgs,
  image,
  cacheDir,
  snapshotDir = null,
  credentials,
  timeoutMs,
  signal = null,
  onLine,
  onErrorLine = null,
  restoreDir = null,
  maxLineBytes = MAX_LINE_BYTES,
  spawnProcess = spawn,
  removeContainerNamed = removeContainer,
  stopGraceMs = STOP_GRACE_MS,
}) {
  const name = `confab-restic-${crypto.randomBytes(6).toString("hex")}`;
  const args = buildDockerRunArgs(destination, {
    image,
    name,
    uid: process.getuid(),
    gid: process.getgid(),
    resticArgs,
    cacheDir,
    snapshotDir,
    restoreDir,
    credentialKeys: credentials === null ? [] : Object.keys(credentials),
  });
  return new Promise((resolve) => {
    let hint = null;
    const classify = (text) => {
      if (hint !== "auth") {
        hint = classifyFailureText(text) ?? hint;
      }
    };
    const child = spawnProcess("docker", args, {
      env: { ...process.env, ...(credentials ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdoutRead = 0;
    eachLine(child.stdout, (line) => {
      if (stdoutRead < STDOUT_CLASSIFY_BYTES) {
        classify(line.slice(0, STDOUT_CLASSIFY_BYTES - stdoutRead));
        stdoutRead += line.length + 1;
      }
      // A reader that has what it needs, or has seen too much, answers false: the run is stopped.
      if (onLine(line) === false) {
        stop("output_limit");
      }
    }, maxLineBytes);
    eachLine(child.stderr, (line) => {
      classify(line);
      onErrorLine?.(line);
    });

    let stoppedBy = null;
    let graceTimer = null;
    const stop = (reason) => {
      if (stoppedBy !== null) {
        return;
      }
      stoppedBy = reason;
      child.kill("SIGTERM");
      graceTimer = setTimeout(() => {
        removeContainerNamed(name);
        child.kill("SIGKILL");
      }, stopGraceMs);
    };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const onAbort = () => stop("signal");
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    let settled = false;
    const finish = (exitCode) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      if (stoppedBy !== null || exitCode === null) {
        removeContainerNamed(name);
      }
      const failed = stoppedBy !== null || exitCode !== RESTIC_EXIT.ok;
      resolve({ exitCode, stoppedBy, failureHint: failed ? hint : null });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(typeof code === "number" ? code : null));
  });
}

const IMAGE_INSPECT_TIMEOUT_MS = 60_000;
const IMAGE_PULL_TIMEOUT_MS = 600_000;
/** The longest ensureResticImage may take: the inspect, then a pull. */
export const IMAGE_CHECK_LIMIT_MS = IMAGE_INSPECT_TIMEOUT_MS + IMAGE_PULL_TIMEOUT_MS;

/** Runs one docker command with no output kept; resolves its exit code, or null if it was stopped. */
function dockerExitCode(args, { timeoutMs, signal, spawnProcess }) {
  return new Promise((resolve) => {
    const child = spawnProcess("docker", args, { stdio: "ignore" });
    const stop = () => child.kill("SIGTERM");
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    const finish = (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(code);
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(typeof code === "number" ? code : null));
  });
}

/**
 * Makes sure the pinned restic image is on this host, pulling it if not,
 * before any destination's probe starts: a first pull must not count against
 * the probe's limit. Every restic run then uses `--pull never`.
 */
export async function ensureResticImage({ image, signal = null, logger, timeoutMs = IMAGE_PULL_TIMEOUT_MS, spawnProcess = spawn }) {
  if ((await dockerExitCode(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: IMAGE_INSPECT_TIMEOUT_MS, signal, spawnProcess })) === 0) {
    return true;
  }
  if (signal?.aborted) {
    return false;
  }
  logger.info(`Pulling the pinned image ${image}.`);
  return (await dockerExitCode(["pull", image], { timeoutMs, signal, spawnProcess })) === 0;
}

/**
 * Binds the things every restic run for one destination shares. `run` is
 * runRestic unless a test passes its own with the same contract.
 */
export function openResticSession({ destination, image, backupDir, credentials, snapshotDir = null, restoreDir = null, run = runRestic }) {
  const cacheDir = ensureCacheDir(backupDir, destination);
  return {
    destination,
    run: (command, { mount = false, mountRestore = false, timeoutMs, signal = null }) => {
      const reader = command.reader();
      return run({
        destination,
        resticArgs: command.args,
        image,
        cacheDir,
        snapshotDir: mount ? snapshotDir : null,
        restoreDir: mountRestore ? restoreDir : null,
        credentials,
        timeoutMs,
        signal,
        onLine: reader.line,
        ...(reader.errorLine === undefined ? {} : { onErrorLine: reader.errorLine }),
        ...(command.maxLineBytes === undefined ? {} : { maxLineBytes: command.maxLineBytes }),
      }).then((result) => ({ result, value: reader.value() }));
    },
  };
}

/**
 * Runs one command and says whether it worked: exit 0, not stopped, and output
 * that holds what the command must report.
 *
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, failureCode: string, exitCode: number | null }>}
 */
export async function runStep(session, command, options) {
  const { result, value } = await session.run(command, options);
  const exitAccepted = result.exitCode === RESTIC_EXIT.ok || command.acceptsExit?.(result, value) === true;
  if (exitAccepted && result.stoppedBy === null && value !== null) {
    return { ok: true, value };
  }
  return { ok: false, failureCode: failureCodeForRestic(result, command.stage), exitCode: result.exitCode, stoppedBy: result.stoppedBy };
}

/**
 * Makes the function that runs one step of a destination's work inside what
 * is left of its wall-clock budget. A step that starts after the signal
 * aborted or the budget ran out fails without running: `interrupted` or
 * `budget_exceeded`. `limitMs` caps one step (the probe).
 */
export function makeStepRunner({ session, signal = null, budgetMs, now = Date.now }) {
  const deadline = now() + budgetMs;
  return (command, { mount = false, mountRestore = false, limitMs = Infinity } = {}) => {
    if (signal?.aborted) {
      return { ok: false, failureCode: "interrupted", exitCode: null, stoppedBy: "signal" };
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      return { ok: false, failureCode: "budget_exceeded", exitCode: null, stoppedBy: "timeout" };
    }
    return runStep(session, command, { mount, mountRestore, timeoutMs: Math.min(remaining, limitMs), signal });
  };
}

/**
 * Sends one committed snapshot to one destination and checks it: probe the
 * repository, back up, compare the uploaded listing with the manifest, read a
 * subset of the data back, then apply retention. The whole attempt has one
 * wall-clock budget, the destination's `budgetMs`: each step may use what is
 * left of it, and the probe at most `probeTimeoutMs`. When `signal` aborts,
 * the running step stops and no later step starts. Never throws for a restic
 * or repository failure; returns the attempt for status.json. Log lines hold
 * fixed text, the destination ID, and validated numbers only.
 */
export async function uploadToDestination({
  session,
  manifest,
  manifestSize,
  projectName,
  mode,
  weekday,
  signal = null,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  logger,
  now = Date.now,
}) {
  const { destination } = session;
  const started = now();
  let verifiedAt = null;
  const finish = (failureCode, uploaded = null) => {
    const durationMs = now() - started;
    if (failureCode === null) {
      logger.info(`Destination ${destination.id}: ${manifest.id} uploaded and verified in ${durationMs}ms.`);
      return { id: destination.id, outcome: "ok", snapshotId: manifest.id, durationMs, ...uploaded, verifiedAt };
    }
    logger.error(
      `Destination ${destination.id}: failed with ${failureCode}: ${FAILURE_HINTS[failureCode]}. ` +
        "The local snapshot is committed and the other destinations still run.",
    );
    return { id: destination.id, outcome: "failed", failureCode, snapshotId: manifest.id, durationMs, verifiedAt };
  };
  const step = makeStepRunner({ session, signal, budgetMs: destination.budgetMs, now });

  const probe = await step(resticCommands.probe(destination), { limitMs: probeTimeoutMs });
  if (!probe.ok) {
    return finish(probe.failureCode);
  }
  const backup = await step(
    resticCommands.backup(destination, {
      projectName,
      snapshotId: manifest.id,
      schemaVersion: manifest.schemaVersion,
      mode,
      createdAt: manifest.createdAt,
    }),
    { mount: true },
  );
  if (!backup.ok) {
    return finish(backup.failureCode);
  }
  const uploaded = backup.value;

  const listing = await step(resticCommands.list(destination, { resticSnapshot: uploaded.resticSnapshot }));
  if (!listing.ok) {
    return finish(listing.failureCode);
  }
  const compared = compareSnapshotListing(expectedSnapshotFiles(manifest, manifestSize), listing.value);
  if (!compared.ok) {
    logger.error(`Destination ${destination.id}: the uploaded snapshot differs from the local one (${compared.problems.join(", ")}).`);
    return finish("verify_failed");
  }
  // Only a data read-back counts as verified; at 0 percent lastVerifiedAt keeps its last value.
  if (destination.verifyPercent > 0) {
    const check = await step(resticCommands.check(destination));
    if (!check.ok) {
      return finish(check.failureCode);
    }
    verifiedAt = new Date(now()).toISOString();
  }

  const forget = await step(resticCommands.forget(destination, { projectName, weekday }));
  if (!forget.ok) {
    return finish(forget.failureCode);
  }
  return finish(null, uploaded);
}
