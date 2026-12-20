// Runs restic for one backup destination in a short-lived, locked-down
// container. The argument lists, the docker run line, and the mapping from a
// result to a failure code are pure and live in destinations.mjs; this file is
// the shell: it reads the secret files, starts the container, and returns a
// closed ResticResult.
//
// restic's stdout and stderr, and anything a remote repository sends, are
// untrusted. They are parsed into the fields of ResticResult and are never
// printed, logged, or put in an error. This file never calls ops.run or
// ops.docker, whose failure messages quote a command's output.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  FAILURE_HINTS,
  RESTIC_CACHE_DIR_NAME,
  buildDockerRunArgs,
  checkSecretFileStats,
  classifyFailureText,
  compareSnapshotListing,
  expectedSnapshotFiles,
  failureCodeForRestic,
  parseCredentials,
  parseResticStdout,
  resticCommands,
  shouldPrune,
} from "./destinations.mjs";

/** restic retries an unreachable repository or refused keys for 15 minutes; the first probe is cut off sooner. */
export const PROBE_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;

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

/**
 * Runs one restic command and returns a ResticResult. `credentials` is what
 * loadSecrets returned: its values go to the docker client's environment, and
 * the container receives them by name (`-e KEY`), so none is in an argument.
 */
export function runRestic({ destination, resticArgs, image, cacheDir, snapshotDir = null, credentials, timeoutMs }) {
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
  const run = spawnSync("docker", args, {
    encoding: "utf8",
    env: { ...process.env, ...(credentials ?? {}) },
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // A timeout stops the docker client; make sure the container is gone too.
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 60_000 });
  const timedOut = run.error?.code === "ETIMEDOUT";
  const exitCode = typeof run.status === "number" ? run.status : null;
  const stdout = typeof run.stdout === "string" ? run.stdout : "";
  const stderr = typeof run.stderr === "string" ? run.stderr : "";
  const failed = timedOut || exitCode !== 0;
  return {
    exitCode,
    timedOut,
    failureHint: failed ? classifyFailureText(`${stderr}\n${stdout.slice(0, 4096)}`) : null,
    ...parseResticStdout(stdout),
  };
}

/**
 * Sends one committed snapshot to one destination and checks it: probe the
 * repository, back up, compare the uploaded listing with the manifest, read a
 * subset of the data back, then apply retention. Never throws for a restic or
 * repository failure; returns the attempt for status.json. Log lines hold
 * fixed text, the destination ID, and validated numbers only.
 *
 * @returns {{ id: string, outcome: "ok" | "failed", failureCode: string | null, snapshotId: string,
 *   bytes: number | null, durationMs: number, resticSnapshot: string | null, verifiedAt: string | null }}
 */
export function uploadToDestination({
  destination,
  credentials,
  image,
  backupDir,
  snapshotDir,
  manifest,
  manifestSize,
  projectName,
  weekday,
  timeoutMs,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  logger,
}) {
  const started = Date.now();
  const attempt = {
    id: destination.id,
    outcome: "failed",
    failureCode: null,
    snapshotId: manifest.id,
    bytes: null,
    durationMs: 0,
    resticSnapshot: null,
    verifiedAt: null,
  };
  const finish = (failureCode) => {
    attempt.durationMs = Date.now() - started;
    if (failureCode === null) {
      attempt.outcome = "ok";
      logger.info(`Destination ${destination.id}: ${manifest.id} uploaded and verified in ${attempt.durationMs}ms.`);
    } else {
      attempt.failureCode = failureCode;
      logger.error(
        `Destination ${destination.id}: failed with ${failureCode}: ${FAILURE_HINTS[failureCode]}. ` +
          "The local snapshot is committed and the other destinations still run.",
      );
    }
    return attempt;
  };

  let cacheDir;
  try {
    cacheDir = ensureCacheDir(backupDir, destination);
  } catch {
    return finish("unknown");
  }
  const step = (resticArgs, { mount = false, timeout = timeoutMs } = {}) => {
    const result = runRestic({
      destination,
      resticArgs,
      image,
      cacheDir,
      snapshotDir: mount ? snapshotDir : null,
      credentials,
      timeoutMs: timeout,
    });
    return { result, ok: result.exitCode === 0 && !result.timedOut };
  };

  const probe = step(resticCommands.probe(destination), { timeout: probeTimeoutMs });
  if (!probe.ok) {
    return finish(failureCodeForRestic(probe.result, "probe"));
  }
  const backup = step(
    resticCommands.backup(destination, {
      projectName,
      snapshotId: manifest.id,
      schemaVersion: manifest.schemaVersion,
      mode: "quiesced",
      createdAt: manifest.createdAt,
    }),
    { mount: true },
  );
  if (!backup.ok || backup.result.snapshotId === null) {
    return finish(failureCodeForRestic(backup.result, "backup"));
  }
  attempt.resticSnapshot = backup.result.snapshotId;
  attempt.bytes = backup.result.dataAdded;

  const listing = step(resticCommands.list(destination, { resticSnapshot: backup.result.snapshotId }));
  if (!listing.ok || listing.result.files === null) {
    return finish(failureCodeForRestic(listing.result, "verify"));
  }
  const compared = compareSnapshotListing(expectedSnapshotFiles(manifest, manifestSize), listing.result.files);
  if (!compared.ok) {
    logger.error(`Destination ${destination.id}: the uploaded snapshot differs from the local one (${compared.problems.join(", ")}).`);
    return finish("verify_failed");
  }
  if (destination.verifyPercent > 0) {
    const check = step(resticCommands.check(destination));
    if (!check.ok) {
      return finish(failureCodeForRestic(check.result, "verify"));
    }
  }
  attempt.verifiedAt = new Date().toISOString();

  const forget = step(resticCommands.forget(destination, { projectName, prune: shouldPrune(destination, weekday) }));
  if (!forget.ok) {
    return finish(failureCodeForRestic(forget.result, "retention"));
  }
  return finish(null);
}
