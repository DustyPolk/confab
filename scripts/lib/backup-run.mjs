// The shell around one backup run's destinations: the backup lock and what a
// signal does while it is held, the destination settings, the uploads,
// status.json, and the ping. scripts/backup.mjs takes the local snapshot in
// between; scripts/test-backup-remote.mjs drives the same functions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { printable } from "./backup.mjs";
import { MAX_STATUS_DESTINATIONS, STATUS_FILE_NAME, buildStatus, parseStatus, pingUrlFor, recordDrillRun } from "./backup-status.mjs";
import { parseDestinations, parseSystemdTimespan } from "./destination-config.mjs";
import { onlinePhaseLimitMs } from "./online-snapshot.mjs";
import * as ops from "./ops.mjs";
import { ensureResticImage, loadSecrets, openResticSession, uploadToDestination } from "./restic.mjs";
import { statusPostRunLimitMs } from "./status-post.mjs";

/** The longest the dead-man's-switch ping may take. */
export const PING_TIMEOUT_MS = 10_000;

/** How long a restart may take to report a running container when no health URL is set. */
export const RUNNING_WAIT_MS = 15_000;
/** Preflight, hashing the copy, the commit, pruning, and the ping: no timeout of their own, so a margin. */
const LOCAL_MARGIN_MS = 10 * 60_000;

/** How long a restarted workerd gets to report healthy, or running when there is no health URL. */
export function restartWaitMs(config) {
  return config.healthUrl !== null ? config.healthTimeoutMs : RUNNING_WAIT_MS;
}

/**
 * The longest the run may take apart from its destinations: the online attempt
 * (when it is asked for, and it fails only at its limit), then the stop, the
 * copy, the restart and its health wait, a margin, and the status post.
 */
export function localPhaseLimitMs({ config, graceSeconds, settings, env }) {
  const stopMs = (graceSeconds + 30) * 1000;
  return onlinePhaseLimitMs(settings) + stopMs + config.copyTimeoutMs + restartWaitMs(config) + LOCAL_MARGIN_MS + statusPostRunLimitMs(env);
}

/**
 * The signals that stop a run cleanly. SIGHUP is a dropped SSH session or a
 * closed terminal; SIGQUIT is Ctrl-\\. SIGPIPE is not here: Node ignores it,
 * and a write to a closed pipe fails with EPIPE instead, which the logger
 * swallows (ops.createLogger).
 */
export const STOP_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]);

/** The exit status for a run a signal stopped: 128 plus the signal number (129 SIGHUP, 130 SIGINT, 131 SIGQUIT, 143 SIGTERM). */
export function signalExitCode(signal) {
  return 128 + (os.constants.signals[signal] ?? 0);
}

/**
 * Lets a signal that arrived while synchronous code ran (a spawnSync docker
 * call blocks the event loop) reach its handler. Node runs signal handlers in
 * the loop's poll phase; one setImmediate can run before that phase when this
 * is reached from a poll-phase callback, the second cannot.
 */
export async function deliverPendingSignals() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Runs `body` with each of STOP_SIGNALS aborting the signal it is given, so
 * it stops at its next step instead of the process ending with its resources
 * held. The handlers come off only after `body` returns, because with no
 * handler a signal ends the process at once. `notice` says what happens now;
 * a function is asked at each signal, and every signal is logged, so a second
 * Ctrl-C is answered too. `interruptedBy` is the first signal.
 *
 * @returns {Promise<{ value: unknown, interruptedBy: string | null }>}
 */
export async function withStopSignals({ logger, notice = "stopping the run" }, body) {
  const controller = new AbortController();
  const onSignal = (signal) => {
    logger.warn(`Received ${signal}; ${typeof notice === "function" ? notice() : notice}.`);
    if (!controller.signal.aborted) {
      controller.abort(signal);
    }
  };
  for (const name of STOP_SIGNALS) {
    process.on(name, onSignal);
  }
  let value;
  try {
    value = await body({ signal: controller.signal });
  } finally {
    await deliverPendingSignals();
    for (const name of STOP_SIGNALS) {
      process.off(name, onSignal);
    }
  }
  return { value, interruptedBy: controller.signal.aborted ? controller.signal.reason : null };
}

/**
 * Holds the backup lock for `body`, which stops at its next step on any of
 * STOP_SIGNALS. The lock is released in every path but SIGKILL, and before
 * the handlers come off. A lock that cannot be taken throws before any
 * handler is installed.
 *
 * @returns {Promise<{ value: unknown, interruptedBy: string | null }>}
 */
export async function withBackupLock({ backupDir, purpose, logger, notice = "stopping the run, recording status.json, and releasing the lock" }, body) {
  const lock = ops.acquireLock({ backupDir, purpose, logger });
  return withStopSignals({ logger, notice }, async ({ signal }) => {
    try {
      return await body({ lock, signal });
    } finally {
      lock.release();
    }
  });
}

/**
 * Finds a Compose project's workerd container and its /data mount, the way
 * every script that must keep away from the live data volume does.
 */
export function findWorkerd(projectName) {
  const container = ops.findServiceContainer(projectName, "workerd");
  if (container === null) {
    throw new Error(
      `No workerd container found for Compose project ${JSON.stringify(projectName)}. Start the production stack (docker compose up -d) first.`,
    );
  }
  return { container, dataMount: ops.containerDataMount(container.info) };
}

/** Renders the Compose project, then finds its workerd container and /data mount. */
export function locateWorkerd(config) {
  const { rendered, projectName } = ops.renderCompose(config);
  return { rendered, projectName, ...findWorkerd(projectName) };
}

/**
 * Where the live data volume is, for the settings loader's containment check,
 * on a host that may have no stack: a restore on a fresh host has no workerd
 * container yet. With one, its /data mount's host path is a forbidden root,
 * as for the backup. Without one, the volume the restore will create is a
 * named Docker volume (the restore refuses a Compose file that says
 * otherwise), so Docker's storage root is forbidden, and the loader already
 * forbids /var/lib/docker for a root that moved. `findContainer` and
 * `dockerRoot` are replaced in tests.
 *
 * @returns {{ dataMount: { hostPath: string } | null, extraRoots: string[] }}
 */
export function locateDataRoots(config, { findContainer = ops.findServiceContainer, dockerRoot = ops.dockerRootDir } = {}) {
  let dataMount = null;
  const projectName = config.projectOverride ?? ops.composeProjectNameInPlace(config);
  if (projectName !== null) {
    try {
      const container = findContainer(projectName, "workerd");
      dataMount = container === null ? null : ops.containerDataMount(container.info);
    } catch {
      dataMount = null;
    }
  }
  const root = dockerRoot();
  return { dataMount, extraRoots: root === null ? [] : [root] };
}

/**
 * Parses the destination settings and, with `withSecrets`, checks every
 * destination's secret files. A local repository is compared with the live
 * data volume, the checkout, the backup directory, and Docker's storage by
 * real path, so a symlink cannot carry it inside one. Problems name settings
 * and files, never values. A destination whose own settings or secret files
 * are wrong is rejected alone (parseDestinations says which problems are
 * whose).
 *
 * @returns {{ ok: true, settings: { destinations: object[], resticImage: string, credentials: Map<string, Record<string, string> | null> }, rejected: { id: string, problems: string[] }[], namedIds: string[] }
 *   | { ok: false, problems: string[], namedIds: string[] }}
 */
export function loadDestinationSettings({ config, dataMount, extraRoots = [], env = process.env, withSecrets = true, only = null }) {
  const parsed = parseDestinations(env, {
    only,
    forbiddenRoots: [config.backupDir, config.repoRoot, ...(dataMount === null ? [] : [dataMount.hostPath]), ...extraRoots],
    realPath: ops.realOrResolved,
    defaultResticImage: ops.PINNED_IMAGES.restic,
  });
  if (!parsed.ok) {
    return parsed;
  }
  const destinations = [];
  const rejected = [...parsed.rejected];
  const credentials = new Map();
  for (const destination of parsed.settings.destinations) {
    const loaded = withSecrets ? loadSecrets(destination) : { credentials: null, problems: [] };
    if (loaded.problems.length > 0) {
      rejected.push({ id: destination.id, problems: loaded.problems });
    } else {
      destinations.push(destination);
      credentials.set(destination.id, loaded.credentials);
    }
  }
  const order = (id) => parsed.namedIds.indexOf(id);
  rejected.sort((a, b) => order(a.id) - order(b.id));
  return { ok: true, settings: { ...parsed.settings, destinations, credentials }, rejected, namedIds: parsed.namedIds };
}

/**
 * Decides what the run does with each listed destination, given what
 * loadDestinationSettings returned. A destination whose own settings are
 * wrong gets a config_invalid attempt and the others still upload; a problem
 * that belongs to no one destination gives every destination that can be
 * named a config_invalid attempt, and none uploads. Either way the local
 * snapshot is still taken. `previousIds` are the destinations the last
 * status.json lists; when the settings are unusable their entries are kept.
 *
 * @returns {{ settings: object, refused: object[], configuredIds: string[], problems: string[], unusable: boolean }}
 */
export function planDestinations(loaded, { snapshotId, previousIds }) {
  const refuse = (id) => ({ id, outcome: "failed", failureCode: "config_invalid", snapshotId, durationMs: 0, verifiedAt: null });
  if (!loaded.ok) {
    return {
      settings: { destinations: [], resticImage: ops.PINNED_IMAGES.restic, credentials: new Map() },
      refused: loaded.namedIds.map(refuse),
      // status.json holds the first MAX_STATUS_DESTINATIONS: the named IDs with a history first, then the other named ones.
      configuredIds: [...new Set([...loaded.namedIds.filter((id) => previousIds.includes(id)), ...loaded.namedIds, ...previousIds])],
      unusable: true,
      problems: [
        `The backup destination settings are invalid, so no destination uploads this run; the local snapshot is still taken:\n- ${loaded.problems.join("\n- ")}`,
      ],
    };
  }
  return {
    settings: loaded.settings,
    refused: loaded.rejected.map(({ id }) => refuse(id)),
    configuredIds: loaded.namedIds,
    unusable: false,
    problems: loaded.rejected.map(
      ({ id, problems }) => `Destination ${id} does not upload this run (config_invalid); the local snapshot and the other destinations still run:\n- ${problems.join("\n- ")}`,
    ),
  };
}

/**
 * Uploads a committed snapshot to each destination in order. A destination's
 * failure never stops the next. An aborted `signal` stops the running
 * destination and starts no other: that one and every destination not yet
 * attempted are recorded as interrupted. Returns one attempt per destination.
 */
export async function uploadAll({ settings, backupDir, snapshot, projectName, weekday, signal, logger, run, ensureImage = ensureResticImage }) {
  const manifestSize = fs.statSync(path.join(snapshot.dir, "manifest.json")).size;
  const failed = (destination, failureCode) => ({ id: destination.id, outcome: "failed", failureCode, snapshotId: snapshot.manifest.id, durationMs: 0, verifiedAt: null });
  if (settings.destinations.length > 0 && !(await ensureImage({ image: settings.resticImage, signal, logger }))) {
    if (signal.aborted) {
      return settings.destinations.map((destination) => failed(destination, "interrupted"));
    }
    logger.error(`The restic image ${settings.resticImage} is not on this host and could not be pulled; every destination failed with image_unavailable.`);
    return settings.destinations.map((destination) => failed(destination, "image_unavailable"));
  }
  const attempts = [];
  for (const destination of settings.destinations) {
    if (signal.aborted) {
      attempts.push(failed(destination, "interrupted"));
      continue;
    }
    let session;
    try {
      session = openResticSession({
        destination,
        image: settings.resticImage,
        backupDir,
        credentials: settings.credentials.get(destination.id) ?? null,
        snapshotDir: snapshot.dir,
        run,
      });
    } catch {
      logger.error(`Destination ${destination.id}: its restic cache directory could not be prepared; failed with unknown.`);
      attempts.push(failed(destination, "unknown"));
      continue;
    }
    attempts.push(
      await uploadToDestination({
        session,
        manifest: snapshot.manifest,
        manifestSize,
        projectName,
        mode: snapshot.mode,
        weekday,
        signal,
        logger,
      }),
    );
  }
  return attempts;
}

/**
 * The one writer of status.json. A status its own parser refuses is not
 * written: the next run could not read it and would drop all history. The run
 * then fails (reportRun, and the drill's settle), because nothing tells anyone
 * how it went. A file that cannot be written is logged and fails nothing.
 *
 * @returns {{ written: boolean, status: object | null }} `status` is this run's own even when the file could not be written; null when the parser refuses it
 */
function writeStatus({ backupDir, status, logger }) {
  if (parseStatus(JSON.stringify(status)) === null) {
    logger.error(`This run's status is not one that ${STATUS_FILE_NAME} can hold, so the file keeps the last run's. This is a bug in the backup scripts.`);
    return { written: false, status: null };
  }
  try {
    ops.writeJsonFile(path.join(backupDir, STATUS_FILE_NAME), status, 0o600);
    return { written: true, status };
  } catch (error) {
    logger.warn(`Could not write ${STATUS_FILE_NAME}, so it still holds an earlier run's status: ${ops.formatError(error)}`);
    return { written: false, status };
  }
}

/** Says which entries status.json had no room for. The IDs can come from an older file, so they are printed as data. */
export function warnDropped(logger) {
  return (kind, ids) =>
    logger.warn(`${STATUS_FILE_NAME} holds at most ${MAX_STATUS_DESTINATIONS} ${kind}, so it leaves out, with their history: ${ids.slice(0, 32).map((id) => printable(id).slice(0, 32)).join(", ")}${ids.length > 32 ? `, and ${ids.length - 32} more` : ""}.`);
}

function readStatus(backupDir, onDropped) {
  try {
    return parseStatus(fs.readFileSync(path.join(backupDir, STATUS_FILE_NAME), "utf8"), onDropped);
  } catch {
    return null;
  }
}

/**
 * Records a restore drill's outcome for destination `id` in status.json's
 * `drills`, under the held backup lock. Returns the snapshot id status.json
 * last recorded uploading to the destination (null if none), whether the file
 * was written, and the status with this drill in it, written or not. `status`
 * is null with no readable status.json (no backup has run), because there is
 * nothing to record on, and when the parser refuses it, which is `refused`.
 */
export function recordDrill({ lock, backupDir, id, outcome, failureCode = null, snapshotId = null, logger }) {
  if (!lock.held) {
    throw new Error("Internal error: status.json is written only while the backup lock is held.");
  }
  const onDropped = warnDropped(logger);
  const previous = readStatus(backupDir, onDropped);
  const next = recordDrillRun({ previous, now: new Date().toISOString(), id, outcome, failureCode, snapshotId, onDropped });
  const lastUploaded = previous?.destinations?.[id]?.snapshotId ?? null;
  const { written, status } = next === null ? { written: false, status: null } : writeStatus({ backupDir, status: next, logger });
  return { recorded: written, refused: next !== null && status === null, lastUploaded, status };
}

/** The destination IDs the last status.json lists, for a run whose settings are unusable. */
export function previouslyConfiguredIds(backupDir) {
  return Object.keys(readStatus(backupDir)?.destinations ?? {});
}

/**
 * Reads status.json, folds this run in, and writes it back atomically. Only
 * the holder of the backup lock may do this, so two runs never interleave the
 * read and the write. A failure to write is logged and never fails the run.
 * Returns this run's status, written or not, or null when the parser refuses it (see writeStatus).
 */
export function recordStatus({ lock, backupDir, configuredIds, local, attempts, problems, logger }) {
  if (!lock.held) {
    throw new Error("Internal error: status.json is written only while the backup lock is held.");
  }
  const onDropped = warnDropped(logger);
  const status = buildStatus({ previous: readStatus(backupDir, onDropped), now: new Date().toISOString(), local, attempts, configuredIds, problems, onDropped });
  return writeStatus({ backupDir, status, logger }).status;
}

/**
 * Runs `body` under the held lock and then hands `post` the status this run
 * produced, in every path. `body` gets `record`, recordStatus for this run,
 * which it calls once; when it throws before that, `unrecorded(error)` says
 * what to record. What is posted is never read back from status.json, which
 * holds an earlier run's status when this run could not write it. A run whose
 * status was refused, so that it is neither written nor posted, throws.
 */
export async function reportRun({ lock, backupDir, logger, unrecorded, post }, body) {
  let recorded = false;
  let status = null;
  const record = (facts) => {
    recorded = true;
    status = recordStatus({ lock, backupDir, logger, ...facts });
  };
  try {
    const value = await body({ record });
    if (recorded && status === null) {
      throw new Error(`This run's status could not be recorded or posted (see above), so ${STATUS_FILE_NAME} still shows an earlier run. A snapshot this run committed is kept.`);
    }
    return value;
  } catch (error) {
    if (!recorded) {
      record(unrecorded(error));
    }
    throw error;
  } finally {
    if (status !== null) {
      await post(status);
    }
  }
}

/**
 * Uploads the committed snapshot and records the run in status.json, all
 * under the lock. `refused` are attempts already decided for destinations
 * that do not upload this run (config_invalid); they are recorded with the
 * rest. `configuredIds` defaults to the attempts' IDs, and `record` to
 * recordStatus. Returns every attempt.
 */
export async function uploadAndRecord({
  lock, signal, settings, refused = [], configuredIds, backupDir, snapshot, local, problems, projectName, weekday, logger, run, ensureImage,
  record = (facts) => recordStatus({ lock, backupDir, logger, ...facts }),
}) {
  const uploaded = await uploadAll({ settings, backupDir, snapshot, projectName, weekday, signal, logger, run, ensureImage });
  const attempts = [...uploaded, ...refused];
  record({ configuredIds: configuredIds ?? attempts.map((attempt) => attempt.id), local, attempts, problems });
  return attempts;
}

/**
 * The unit's TimeoutStartSec and TimeoutStopSec in milliseconds when this
 * process is a systemd system service's main invocation, or null (a manual
 * run, or anything that cannot be read). The unit comes from /proc/self/cgroup,
 * and its InvocationID must match ours, so a terminal that inherited
 * INVOCATION_ID from a user service is not mistaken for the backup unit.
 *
 * @returns {{ startMs: number | null, stopMs: number | null } | null}
 */
export function systemdTimeouts({ env = process.env } = {}) {
  if (env.INVOCATION_ID === undefined) {
    return null;
  }
  let unit;
  try {
    unit = /\/([A-Za-z0-9:_.@-]+\.service)\s*$/m.exec(fs.readFileSync("/proc/self/cgroup", "utf8"))?.[1];
  } catch {
    return null;
  }
  if (unit === undefined) {
    return null;
  }
  const shown = ops.run("systemctl", ["show", "-p", "InvocationID", "-p", "TimeoutStartUSec", "-p", "TimeoutStopUSec", "--", unit], { allowFailure: true, timeoutMs: 10_000 });
  const values = Object.fromEntries(shown.stdout.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  if (shown.status !== 0 || values.InvocationID !== env.INVOCATION_ID) {
    return null;
  }
  return { startMs: parseSystemdTimespan(values.TimeoutStartUSec ?? ""), stopMs: parseSystemdTimespan(values.TimeoutStopUSec ?? "") };
}

/**
 * Sends the dead-man's-switch ping: the URL on success, `<URL>/fail`
 * otherwise. Never fails the run. The URL is a secret and is never logged.
 */
export async function sendPing(url, outcome, logger) {
  try {
    const response = await ops.fetchUrl(pingUrlFor(url, outcome), { timeoutMs: PING_TIMEOUT_MS });
    if (response.status < 200 || response.status > 299) {
      logger.warn(`The ping URL answered HTTP ${response.status}; check CONFAB_BACKUP_PING_URL. The URL is a secret and is not shown.`);
    }
  } catch {
    logger.warn("The ping URL could not be reached; the URL is a secret and is not shown.");
  }
}
