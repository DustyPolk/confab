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

function secretFileProblem(file, uid) {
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

/**
 * Checks a destination's password file and credentials file and reads the
 * credentials. Problems name the destination and the file's role, never a path
 * or a value.
 *
 * @returns {{ credentials: Record<string, string> | null, problems: string[] }}
 */
export function loadSecrets(destination, { uid = process.getuid() } = {}) {
  const problems = [];
  const passwordProblem = secretFileProblem(destination.passwordFile, uid);
  if (passwordProblem !== null) {
    problems.push(`${destination.id}: the password file ${passwordProblem}`);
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

/** Calls `onLine` for each complete line of a stream; a line over MAX_LINE_BYTES is passed on cut short. */
function eachLine(stream, onLine) {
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
    if (pending.length > MAX_LINE_BYTES) {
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

/**
 * Runs one restic command in its container. stdout goes to `onLine` a line at
 * a time; stderr and the head of stdout are read only for a failure hint.
 * `credentials` is what loadSecrets returned: its values go to the docker
 * client's environment, and the container receives them by name (`-e KEY`), so
 * none is in an argument.
 *
 * @returns {Promise<{ exitCode: number | null, timedOut: boolean, failureHint: "auth" | "network" | null }>}
 */
export function runRestic({
  destination,
  resticArgs,
  image,
  cacheDir,
  snapshotDir = null,
  credentials,
  timeoutMs,
  onLine,
  spawnProcess = spawn,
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
    credentialKeys: credentials === null ? [] : Object.keys(credentials),
  });
  return new Promise((resolve) => {
    let hint = null;
    const classify = (text) => {
      if (hint !== "auth") {
        hint = classifyFailureText(text) ?? hint;
      }
    };
    let timedOut = false;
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
      onLine(line);
    });
    eachLine(child.stderr, classify);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    let settled = false;
    const finish = (exitCode) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      // A timeout stops the docker client; make sure the container is gone too.
      removeContainer(name);
      const failed = timedOut || exitCode !== RESTIC_EXIT.ok;
      resolve({ exitCode, timedOut, failureHint: failed ? hint : null });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(typeof code === "number" ? code : null));
  });
}

/**
 * Binds the things every restic run for one destination shares. `run` is
 * runRestic unless a test passes its own with the same contract.
 */
export function openResticSession({ destination, image, backupDir, credentials, snapshotDir = null, run = runRestic }) {
  const cacheDir = ensureCacheDir(backupDir, destination);
  return {
    destination,
    run: (command, { mount = false, timeoutMs }) => {
      const reader = command.reader();
      return run({
        destination,
        resticArgs: command.args,
        image,
        cacheDir,
        snapshotDir: mount ? snapshotDir : null,
        credentials,
        timeoutMs,
        onLine: reader.line,
      }).then((result) => ({ result, value: reader.value() }));
    },
  };
}

/**
 * Runs one command and says whether it worked: exit 0, not cut off, and output
 * that holds what the command must report.
 *
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, failureCode: string, exitCode: number | null }>}
 */
export async function runStep(session, command, options) {
  const { result, value } = await session.run(command, options);
  if (result.exitCode === RESTIC_EXIT.ok && !result.timedOut && value !== null) {
    return { ok: true, value };
  }
  return { ok: false, failureCode: failureCodeForRestic(result, command.stage), exitCode: result.exitCode };
}

/**
 * Sends one committed snapshot to one destination and checks it: probe the
 * repository, back up, compare the uploaded listing with the manifest, read a
 * subset of the data back, then apply retention. Never throws for a restic or
 * repository failure; returns the attempt for status.json. Log lines hold
 * fixed text, the destination ID, and validated numbers only.
 */
export async function uploadToDestination({
  session,
  manifest,
  manifestSize,
  projectName,
  mode,
  weekday,
  timeoutMs,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  logger,
}) {
  const { destination } = session;
  const started = Date.now();
  let verifiedAt = null;
  const finish = (failureCode, uploaded = null) => {
    const durationMs = Date.now() - started;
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

  const probe = await runStep(session, resticCommands.probe(destination), { timeoutMs: probeTimeoutMs });
  if (!probe.ok) {
    return finish(probe.failureCode);
  }
  const backup = await runStep(
    session,
    resticCommands.backup(destination, {
      projectName,
      snapshotId: manifest.id,
      schemaVersion: manifest.schemaVersion,
      mode,
      createdAt: manifest.createdAt,
    }),
    { mount: true, timeoutMs },
  );
  if (!backup.ok) {
    return finish(backup.failureCode);
  }
  const uploaded = backup.value;

  const listing = await runStep(session, resticCommands.list(destination, { resticSnapshot: uploaded.resticSnapshot }), { timeoutMs });
  if (!listing.ok) {
    return finish(listing.failureCode);
  }
  const compared = compareSnapshotListing(expectedSnapshotFiles(manifest, manifestSize), listing.value);
  if (!compared.ok) {
    logger.error(`Destination ${destination.id}: the uploaded snapshot differs from the local one (${compared.problems.join(", ")}).`);
    return finish("verify_failed");
  }
  if (destination.verifyPercent > 0) {
    const check = await runStep(session, resticCommands.check(destination), { timeoutMs });
    if (!check.ok) {
      return finish(check.failureCode);
    }
  }
  verifiedAt = new Date().toISOString();

  const forget = await runStep(session, resticCommands.forget(destination, { projectName, weekday }), { timeoutMs });
  if (!forget.ok) {
    return finish(forget.failureCode);
  }
  return finish(null, uploaded);
}
