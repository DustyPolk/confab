// The host side of an online snapshot: the settings that choose it, the rules
// that decide whether it may run, the short-lived helper container that reads
// the live data from outside workerd, and what the host checks before it
// believes the helper. The helper itself is scripts/online-snapshot-helper.mjs.
// Shape and reasons: docs/deployment.md, "Online backups"; docs/adr/0009.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BackupFailure, ONLINE_FAILURE_CODES } from "./backup-status.mjs";
import { KNOWN_CONTRACT_VERSIONS, PINNED_IMAGES, RESTORE_RESERVED_NAMES, captureProblems, printable } from "./backup.mjs";
import * as ops from "./ops.mjs";
import { IMAGE_CHECK_LIMIT_MS, ensureResticImage } from "./restic.mjs";

export const HELPER_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "online-snapshot-helper.mjs");

/** The account workerd, and so the helper, runs as: only it may write the wal-index beside the databases. */
export const DATA_OWNER = Object.freeze({ uid: 65532, gid: 65532 });

export const DEFAULT_ONLINE_BUDGET_SECONDS = 3600;
const MAX_ONLINE_BUDGET_SECONDS = 86_400;
/** How long past its budget the helper container may run before it is removed: the checks on the snapshot, and Docker's own time. */
const HELPER_MARGIN_MS = 120_000;
/** The longest the online attempt can take before the run falls back: the image check and pull, the helper's budget, and its margin. */
export function onlinePhaseLimitMs(settings) {
  return settings.mode === "online" ? IMAGE_CHECK_LIMIT_MS + settings.budgetSeconds * 1000 + HELPER_MARGIN_MS : 0;
}

const MAX_HELPER_OUTPUT_BYTES = 1024 * 1024;
const IMAGE_REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.\/:@+-]{0,511}$/;

/** Restore states in which workerd may be serving while /data holds one complete copy of the data. */
const ONLINE_RESTORE_STATES = Object.freeze(["idle", "leftover"]);

// ---- Settings -------------------------------------------------------------

/**
 * Reads the operator's choice of capture method from the environment (and the
 * `--mode` option). A value that is not recognised never stops the nightly
 * snapshot: it is reported in `problems`, and the run uses the stop-and-copy
 * method, which is what every release before the online snapshot did.
 *
 * @returns {{ settings: { mode: "online" | "quiesced", fallback: "quiesced" | "fail", budgetSeconds: number, helperImage: string }, problems: string[] }}
 */
export function parseOnlineSettings(env, { modeOption = null } = {}) {
  const problems = [];
  const text = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
  let mode = "online";
  const rawMode = modeOption ?? text(env.CONFAB_BACKUP_MODE);
  if (rawMode !== null) {
    if (rawMode === "online" || rawMode === "quiesced") {
      mode = rawMode;
    } else {
      mode = "quiesced";
      problems.push(`CONFAB_BACKUP_MODE must be online or quiesced; ${JSON.stringify(printable(rawMode))} is neither, so this run uses the stop-and-copy method.`);
    }
  }
  let fallback = "quiesced";
  const rawFallback = text(env.CONFAB_BACKUP_ONLINE_FALLBACK);
  if (rawFallback !== null) {
    if (rawFallback === "quiesced" || rawFallback === "fail") {
      fallback = rawFallback;
    } else {
      problems.push(`CONFAB_BACKUP_ONLINE_FALLBACK must be quiesced or fail; ${JSON.stringify(printable(rawFallback))} is neither, so it is quiesced.`);
    }
  }
  let budgetSeconds = DEFAULT_ONLINE_BUDGET_SECONDS;
  const rawBudget = text(env.CONFAB_BACKUP_ONLINE_BUDGET_SECONDS);
  if (rawBudget !== null) {
    if (/^\d{1,6}$/.test(rawBudget) && Number(rawBudget) >= 1 && Number(rawBudget) <= MAX_ONLINE_BUDGET_SECONDS) {
      budgetSeconds = Number(rawBudget);
    } else {
      problems.push(`CONFAB_BACKUP_ONLINE_BUDGET_SECONDS must be a whole number from 1 to ${MAX_ONLINE_BUDGET_SECONDS}; ${JSON.stringify(printable(rawBudget))} is not, so it is ${DEFAULT_ONLINE_BUDGET_SECONDS}.`);
    }
  }
  let helperImage = PINNED_IMAGES.nodeBuild;
  const rawImage = text(env.CONFAB_SNAPSHOT_HELPER_IMAGE);
  if (rawImage !== null) {
    if (IMAGE_REFERENCE_PATTERN.test(rawImage)) {
      helperImage = rawImage;
    } else {
      problems.push(`CONFAB_SNAPSHOT_HELPER_IMAGE is not an image reference, so it is ${PINNED_IMAGES.nodeBuild}.`);
    }
  }
  return { settings: { mode, fallback, budgetSeconds, helperImage }, problems };
}

// ---- Whether to try --------------------------------------------------------

/**
 * The capture method for this run, before anything is stopped or copied.
 * `online: false` with a `code` is a reason the online method is declined
 * (recorded in status.json as the fallback); without a `code` the method was
 * not asked for or has nothing to do (workerd is not running).
 *
 * @returns {{ online: true } | { online: false, code: string | null, reason: string }}
 */
export function planCapture({ mode, workerdRunning, restoreState }) {
  if (mode === "quiesced") {
    return { online: false, code: null, reason: "CONFAB_BACKUP_MODE is quiesced" };
  }
  if (!workerdRunning) {
    return { online: false, code: null, reason: "workerd is not running, so nothing is served that a stop could interrupt" };
  }
  if (!ONLINE_RESTORE_STATES.includes(restoreState)) {
    return {
      online: false,
      code: "online_impossible",
      reason: `an interrupted restore left /data in the state ${restoreState}; the stop-and-copy method has the rules for that (docs/deployment.md, "Interrupted or partial restore"), and the online snapshot does not decide them`,
    };
  }
  return { online: true };
}

/** What to do about a declined or failed online attempt: take the snapshot the old way, or stop. */
export function fallbackDecision({ fallback, code, interrupted }) {
  if (interrupted) {
    return "interrupted";
  }
  return fallback === "fail" || code === undefined ? "fail" : "quiesced";
}

// ---- workerd must not restart during the copy ---------------------------

/** What identifies one run of the workerd container, from `docker inspect`. */
export function workerdIdentity(info) {
  return {
    id: String(info?.Id ?? ""),
    startedAt: String(info?.State?.StartedAt ?? ""),
    restartCount: Number(info?.RestartCount ?? 0),
    running: info?.State?.Running === true,
  };
}

/** Why `after` is not the workerd run `before` was, or null when it is the same one still running. */
export function workerdChange(before, after) {
  if (!after.running) {
    return "workerd is not running any more";
  }
  if (before.id !== after.id) {
    return "the workerd container was replaced";
  }
  if (before.startedAt !== after.startedAt || before.restartCount !== after.restartCount) {
    return "workerd restarted";
  }
  return null;
}

// ---- The helper container ------------------------------------------------

function bindSource(value, label) {
  if (!path.isAbsolute(value) || /[:,\n]/.test(value)) {
    throw new BackupFailure("online_impossible", `${label} ${JSON.stringify(printable(value))} is not an absolute path without ':' or ',', so it cannot be passed to docker run.`);
  }
  return value;
}

/**
 * The `docker run` arguments of the helper. The data is mounted read-only
 * except the Worker's SQLite directory, which SQLite needs to write (the
 * wal-index, `-shm`, that every WAL reader updates; a read-only mount makes the
 * open fail, see docs/deployment.md, "Online backups"). The helper has no
 * network, no capabilities, a read-only root file system, and the account
 * workerd runs as; it writes only to `outDir`.
 */
export function helperDockerArgs({ name, dataMount, sqliteDir, outDir, helperImage, helperScript = HELPER_SCRIPT, config }) {
  const mounts =
    dataMount.type === "volume"
      ? [
          "--mount", `type=volume,source=${dataMount.name},target=/data,volume-nocopy,readonly`,
          "--mount", `type=volume,source=${dataMount.name},target=/data/${sqliteDir},volume-subpath=${sqliteDir},volume-nocopy`,
        ]
      : ["-v", `${bindSource(dataMount.hostPath, "The data directory")}:/data:ro`, "-v", `${bindSource(path.join(dataMount.hostPath, sqliteDir), "The SQLite directory")}:/data/${sqliteDir}`];
  return [
    "run", "--rm", "--pull", "never", "--name", name,
    "--label", ops.dataHelperLabel(dataMount),
    "--network", "none",
    "--user", `${DATA_OWNER.uid}:${DATA_OWNER.gid}`,
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64",
    ...mounts,
    "-v", `${bindSource(outDir, "The staging directory")}:/out`,
    "-v", `${bindSource(helperScript, "The helper script")}:/helper/online-snapshot-helper.mjs:ro`,
    "-e", "TMPDIR=/out/.sqlite-tmp",
    "-e", `CONFAB_ONLINE_SNAPSHOT_CONFIG=${JSON.stringify(config)}`,
    "--entrypoint", "node",
    helperImage, "--no-warnings", "/helper/online-snapshot-helper.mjs",
  ];
}

/**
 * Runs the helper container to the end, or removes it at `timeoutMs` or when
 * `signal` aborts (docker rm -f: the helper is PID 1 and ignores SIGTERM, and
 * killing a read-only SQLite reader needs no shutdown). `input`, if any, is
 * its standard input (`args` must then say --interactive). Resolves with what
 * it printed and why it was stopped, if it was.
 *
 * @returns {Promise<{ exitCode: number | null, stdout: string, stderr: string, stoppedBy: "timeout" | "signal" | "output_limit" | null }>}
 */
export function runHelperContainer({ args, name, timeoutMs, signal = null, input = null, spawnProcess = spawn, removeContainerNamed = (target) => ops.docker(["rm", "-f", target], { allowFailure: true, timeoutMs: 60_000 }) }) {
  return new Promise((resolve) => {
    const child = spawnProcess("docker", args, { stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] });
    if (input !== null) {
      // A client that ends before it has read everything says why by its exit; the broken pipe adds nothing.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    let stdout = "";
    let stderr = "";
    let stoppedBy = null;
    const stop = (reason) => {
      if (stoppedBy === null) {
        stoppedBy = reason;
        removeContainerNamed(name);
        // A client that outlives its container (a daemon that stopped answering) must not hold the run past its limit.
        child.kill?.("SIGKILL");
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > MAX_HELPER_OUTPUT_BYTES) {
        stop("output_limit");
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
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
      signal?.removeEventListener("abort", onAbort);
      // The client can end first, with the container still there: remove it by name in every path that was not a normal exit.
      if (stoppedBy !== null || exitCode === null) {
        removeContainerNamed(name);
      }
      resolve({ exitCode, stdout, stderr, stoppedBy });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(typeof code === "number" ? code : null));
  });
}

// ---- What the helper reported --------------------------------------------

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isPositive = (value) => Number.isSafeInteger(value) && value > 0;
const isIso = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value);

/**
 * Turns the helper's output into a verdict. The report is data from a
 * container: its shape is checked before any field is used, a code that is
 * not in the closed table becomes online_impossible, and its text is printed
 * only through `printable`.
 *
 * @returns {{ ok: true, report: object } | { ok: false, code: string, message: string }}
 */
export function interpretHelperResult({ exitCode, stdout, stderr = "", stoppedBy }) {
  const refuse = (message, code = "online_impossible") => ({ ok: false, code, message: printable(message) });
  if (stoppedBy === "timeout") {
    return refuse("The online snapshot helper did not finish within the online budget and was removed.", "online_budget_exceeded");
  }
  if (stoppedBy === "output_limit") {
    return refuse("The online snapshot helper printed more than it should have and was removed.");
  }
  const lines = stdout.split("\n").filter((line) => line.trim() !== "");
  let value;
  try {
    value = JSON.parse(lines.at(-1) ?? "");
  } catch {
    const tail = stderr.trim().split("\n").at(-1) ?? "";
    return refuse(`The online snapshot helper exited ${String(exitCode)} without a report${tail === "" ? "" : `: ${tail.slice(0, 200)}`}.`);
  }
  if (value === null || typeof value !== "object") {
    return refuse("The online snapshot helper's report is not an object.");
  }
  if (value.ok === false) {
    const code = ONLINE_FAILURE_CODES.includes(value.code) ? value.code : "online_impossible";
    return refuse(typeof value.message === "string" ? value.message.slice(0, 1500) : "The online snapshot helper failed without saying why.", code);
  }
  if (exitCode !== 0) {
    return refuse(`The online snapshot helper reported success but exited ${String(exitCode)}.`);
  }
  const shapeProblems = reportShapeProblems(value);
  return shapeProblems.length === 0 ? { ok: true, report: value } : refuse(`The online snapshot helper's report is malformed: ${shapeProblems.join(" ")}`);
}

function reportShapeProblems(report) {
  const problems = [];
  const need = (condition, text) => condition || problems.push(text);
  need(report.ok === true, "ok is not true.");
  need(KNOWN_CONTRACT_VERSIONS.includes(report.contractVersion), "contractVersion is not one this script knows.");
  for (const field of ["r2DeleteGraceSeconds", "liveGraceSecondsAfterCopy", "budgetSeconds"]) {
    need(isPositive(report[field]), `${field} is not a positive integer.`);
  }
  for (const field of ["sqliteSnapshotStartedAt", "r2CopyFinishedAt"]) {
    need(isIso(report[field]), `${field} is not a timestamp.`);
  }
  need(isCount(report.copyElapsedMs), "copyElapsedMs is not a count.");
  need(isCount(report.fileCount) && isCount(report.totalBytes), "fileCount or totalBytes is not a count.");
  need(isCount(report.objectFilesNotCopied), "objectFilesNotCopied is not a count.");
  need(
    Array.isArray(report.sqliteFiles) && report.sqliteFiles.length > 0 &&
      report.sqliteFiles.every((file) => file !== null && typeof file === "object" && typeof file.path === "string" && file.integrityCheck === "ok" && Object.keys(file).length === 2),
    "sqliteFiles is not a non-empty list of checked databases.",
  );
  const objects = report.objects;
  need(
    objects !== null && typeof objects === "object" && ["required", "requiredMissingLegacy", "optionalCopied", "optionalMissing"].every((key) => isCount(objects[key])),
    "objects does not hold four counts.",
  );
  need(Array.isArray(report.legacyMissingAttachmentIds) && report.legacyMissingAttachmentIds.every((id) => typeof id === "string"), "legacyMissingAttachmentIds is not a list of ids.");
  return problems;
}

/** The manifest's online `capture` from a helper report that passed interpretHelperResult. */
export function captureFromReport(report) {
  return {
    mode: "online",
    contractVersion: report.contractVersion,
    r2DeleteGraceSeconds: report.r2DeleteGraceSeconds,
    liveGraceSecondsAfterCopy: report.liveGraceSecondsAfterCopy,
    sqliteSnapshotStartedAt: report.sqliteSnapshotStartedAt,
    r2CopyFinishedAt: report.r2CopyFinishedAt,
    copyElapsedMs: report.copyElapsedMs,
    budgetSeconds: report.budgetSeconds,
    sqliteFiles: report.sqliteFiles.map(({ path: file }) => ({ path: file, integrityCheck: "ok" })),
    objects: { ...report.objects },
    sqliteWalFiles: 0,
    sqliteShmFiles: 0,
  };
}

/** What the host found in the staging tree, compared with what the helper said it wrote. Returns the problems. */
export function stagingProblems({ report, dataManifest, workerLayout }) {
  const problems = [];
  if (dataManifest.fileCount !== report.fileCount || dataManifest.totalBytes !== report.totalBytes) {
    problems.push(`The staging directory holds ${dataManifest.fileCount} files and ${dataManifest.totalBytes} bytes; the helper reported ${report.fileCount} and ${report.totalBytes}.`);
  }
  const allowed = new Set([workerLayout.sqliteDir, workerLayout.r2Dir, "cache"]);
  for (const entry of dataManifest.topLevel) {
    if (!allowed.has(entry)) {
      problems.push(`The staging directory has the unexpected top-level entry ${JSON.stringify(printable(entry))}.`);
    }
  }
  const databases = dataManifest.files.filter((file) => file.path.endsWith(".sqlite")).map((file) => file.path).sort();
  const reported = report.sqliteFiles.map((file) => file.path).sort();
  if (JSON.stringify(databases) !== JSON.stringify(reported)) {
    problems.push("The databases in the staging directory are not the ones the helper reported as checked.");
  }
  return problems;
}

/**
 * Judges the staging tree and the capture the helper produced, as the commit
 * would: the files must pass the snapshot checks, match the report, and the
 * capture must be one the manifest accepts. Returns the data manifest, or
 * throws online_check_failed, which falls back like any online failure.
 */
export function checkOnlineStaging({ report, capture, dataDir, workerLayout }) {
  let dataManifest;
  let problems;
  try {
    dataManifest = ops.collectDataManifest(dataDir);
    ops.assertDataSnapshotValid({ dataManifest, workerLayout });
    problems = [...stagingProblems({ report, dataManifest, workerLayout }), ...captureProblems(capture)];
  } catch (error) {
    problems = [ops.formatError(error)];
  }
  if (problems.length > 0) {
    throw new BackupFailure("online_check_failed", `The online snapshot does not hold up against what the helper reported: ${problems.join(" ")}`);
  }
  return dataManifest;
}

// ---- The orchestration --------------------------------------------------------

/**
 * Takes the online snapshot into `dataDir` (an empty staging directory) while
 * workerd runs. Leaves `dataDir` owned by this account, whatever happens.
 * Returns the capture and the data manifest of the checked staging tree, or throws a
 * BackupFailure whose code is one of ONLINE_FAILURE_CODES; the caller discards
 * `dataDir` and, unless the run is online-only, takes the snapshot the old way.
 */
export async function captureOnline({ chownImage, settings, workerLayout, workerdContainerId, dataMount, dataDir, signal, logger, spawnProcess = spawn, inspect = ops.inspectContainer, now = Date.now }) {
  const failure = (code, message) => new BackupFailure(code, message);
  const image = settings.helperImage;
  // A clean host may hold the pinned image only as a build stage that BuildKit did not keep, so it is pulled once, here, before the budget starts.
  if (!(await ensureResticImage({ image, signal, logger, spawnProcess }))) {
    throw failure("online_impossible", signal?.aborted ? "Stopped by a signal before the helper image was checked." : `The snapshot helper image ${image} is not on this host and could not be pulled. Pull it (docker pull ${image}) or set CONFAB_SNAPSHOT_HELPER_IMAGE.`);
  }
  try {
    ops.clearLeftoverDataHelpers(dataMount);
  } catch (error) {
    throw failure("online_impossible", ops.formatError(error));
  }
  const before = workerdIdentity(inspect(workerdContainerId));
  if (!before.running) {
    throw failure("online_impossible", "workerd is not running.");
  }

  const operator = { uid: process.getuid(), gid: process.getgid() };
  const name = `confab-online-snapshot-${crypto.randomBytes(6).toString("hex")}`;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o755 });
  fs.chmodSync(dataDir, 0o755);
  let run;
  const startedAt = now();
  try {
    try {
      ops.setFileOwner(dataDir, DATA_OWNER, { helperImage: chownImage });
    } catch (error) {
      throw failure("online_impossible", `The staging directory could not be given to the helper's account: ${ops.formatError(error)}`);
    }
    const args = helperDockerArgs({
      name,
      dataMount,
      sqliteDir: workerLayout.sqliteDir,
      outDir: dataDir,
      helperImage: image,
      config: {
        dataDir: "/data",
        outDir: "/out",
        sqliteDir: workerLayout.sqliteDir,
        r2Dir: workerLayout.r2Dir,
        r2Bucket: workerLayout.r2Bucket,
        reservedNames: [...RESTORE_RESERVED_NAMES],
        knownContractVersions: [...KNOWN_CONTRACT_VERSIONS],
        budgetSeconds: settings.budgetSeconds,
      },
    });
    logger.info(`Taking an online snapshot with ${image} (budget ${settings.budgetSeconds} s); workerd keeps serving.`);
    run = await runHelperContainer({ args, name, timeoutMs: settings.budgetSeconds * 1000 + HELPER_MARGIN_MS, signal, spawnProcess });
    if (run.stoppedBy === "signal") {
      throw failure("online_impossible", "Stopped by a signal while the online snapshot ran.");
    }
    // The tree must hold only regular files and directories before anything is changed in it.
    ops.listFilesRecursive(dataDir);
  } catch (error) {
    throw error instanceof BackupFailure ? error : failure("online_impossible", ops.formatError(error));
  } finally {
    try {
      ops.chownTree(dataDir, operator, { helperImage: chownImage });
      fs.chmodSync(dataDir, 0o700);
    } catch (error) {
      logger.error(`The staging directory could not be given back to this account (${ops.formatError(error)}); the next run's clean-up may not be able to remove ${dataDir}.`);
    }
  }

  const after = workerdIdentity(inspect(workerdContainerId));
  const changed = workerdChange(before, after);
  if (changed !== null) {
    throw failure("online_impossible", `${changed} while the online snapshot ran, so the grace that protected the copy may have changed. Nothing was committed.`);
  }
  const verdict = interpretHelperResult(run);
  if (!verdict.ok) {
    throw failure(verdict.code, verdict.message);
  }
  const { report } = verdict;
  for (const id of report.legacyMissingAttachmentIds) {
    logger.warn(`Attachment ${printable(id)} was attached before the backup contract existed and its file is missing; it was most likely lost to the old upload flow, and the snapshot goes without it.`);
  }
  if (report.objectFilesNotCopied > 0) {
    logger.info(`${report.objectFilesNotCopied} stored file(s) on disk are not referenced by the snapshot's database (uploaded after it, or waiting out the delete grace) and were not copied.`);
  }
  const capture = captureFromReport(report);
  const dataManifest = checkOnlineStaging({ report, capture, dataDir, workerLayout });
  logger.info(`Online snapshot done in ${now() - startedAt} ms (database copy to end of file copy ${report.copyElapsedMs} ms; grace ${report.r2DeleteGraceSeconds} s).`);
  return { capture, dataManifest };
}
