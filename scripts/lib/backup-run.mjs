// The shell around one backup run's destinations: the backup lock and what a
// signal does while it is held, the destination settings, the uploads,
// status.json, and the ping. scripts/backup.mjs takes the local snapshot in
// between; scripts/test-backup-remote.mjs drives the same functions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { STATUS_FILE_NAME, buildStatus, parseStatus, pingUrlFor } from "./backup-status.mjs";
import { parseDestinations } from "./destination-config.mjs";
import * as ops from "./ops.mjs";
import { ensureResticImage, loadSecrets, openResticSession, uploadToDestination } from "./restic.mjs";

const PING_TIMEOUT_MS = 10_000;

/** The exit status for a run a signal stopped: 128 plus the signal number (130 for SIGINT, 143 for SIGTERM). */
export function signalExitCode(signal) {
  return 128 + (os.constants.signals[signal] ?? 0);
}

/**
 * Holds the backup lock for `body`. SIGINT and SIGTERM abort the signal passed
 * to `body`, which stops at its next step; the lock is released in every path
 * but SIGKILL. The handlers come off only after the release, because with no
 * handler a signal ends the process at once, lock and all.
 *
 * @returns {Promise<{ value: unknown, interruptedBy: string | null }>}
 */
export async function withBackupLock({ backupDir, purpose, logger }, body) {
  const lock = ops.acquireLock({ backupDir, purpose, logger });
  const controller = new AbortController();
  const onSignal = (signal) => {
    if (!controller.signal.aborted) {
      logger.warn(`Received ${signal}; stopping the run, recording status.json, and releasing the lock.`);
      controller.abort(signal);
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const value = await body({ lock, signal: controller.signal });
    return { value, interruptedBy: controller.signal.aborted ? controller.signal.reason : null };
  } finally {
    lock.release();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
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
 * Parses the destination settings and, with `withSecrets`, checks every
 * destination's secret files. A local repository is compared with the live
 * data volume, the checkout, the backup directory, and Docker's storage by
 * real path, so a symlink cannot carry it inside one. Problems name settings
 * and files, never values.
 *
 * @returns {{ ok: true, settings: { destinations: object[], resticImage: string, credentials: Map<string, Record<string, string> | null> } }
 *   | { ok: false, problems: string[] }}
 */
export function loadDestinationSettings({ config, dataMount, env = process.env, withSecrets = true }) {
  const parsed = parseDestinations(env, {
    forbiddenRoots: [config.backupDir, config.repoRoot, dataMount.hostPath],
    realPath: ops.realOrResolved,
    defaultResticImage: ops.PINNED_IMAGES.restic,
  });
  if (!parsed.ok) {
    return parsed;
  }
  const problems = [];
  const credentials = new Map();
  for (const destination of withSecrets ? parsed.settings.destinations : []) {
    const loaded = loadSecrets(destination);
    problems.push(...loaded.problems);
    credentials.set(destination.id, loaded.credentials);
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, settings: { ...parsed.settings, credentials } };
}

/**
 * Uploads a committed snapshot to each destination in order. A destination's
 * failure never stops the next; an aborted `signal` stops the running
 * destination (recorded as interrupted) and starts no other.
 */
export async function uploadAll({ settings, backupDir, snapshot, projectName, weekday, signal, logger, run, ensureImage = ensureResticImage }) {
  const manifestSize = fs.statSync(path.join(snapshot.dir, "manifest.json")).size;
  const failAll = (failureCode) =>
    settings.destinations.map((destination) => ({ id: destination.id, outcome: "failed", failureCode, snapshotId: snapshot.manifest.id, durationMs: 0, verifiedAt: null }));
  if (settings.destinations.length > 0 && !(await ensureImage({ image: settings.resticImage, signal, logger }))) {
    if (signal.aborted) {
      return [];
    }
    logger.error(`The restic image ${settings.resticImage} is not on this host and could not be pulled; every destination failed with image_unavailable.`);
    return failAll("image_unavailable");
  }
  const attempts = [];
  for (const destination of settings.destinations) {
    if (signal.aborted) {
      break;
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
      attempts.push({ id: destination.id, outcome: "failed", failureCode: "unknown", snapshotId: snapshot.manifest.id, durationMs: 0, verifiedAt: null });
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

function readStatus(backupDir) {
  try {
    return parseStatus(fs.readFileSync(path.join(backupDir, STATUS_FILE_NAME), "utf8"));
  } catch {
    return null;
  }
}

/** The destination IDs the last status.json lists, for a run whose settings are unusable. */
export function previouslyConfiguredIds(backupDir) {
  return Object.keys(readStatus(backupDir)?.destinations ?? {});
}

/**
 * Reads status.json, folds this run in, and writes it back atomically. Only
 * the holder of the backup lock may do this, so two runs never interleave the
 * read and the write. A failure to write is logged and never fails the run.
 */
export function recordStatus({ lock, backupDir, configuredIds, local, attempts, logger }) {
  if (!lock.held) {
    throw new Error("Internal error: status.json is written only while the backup lock is held.");
  }
  try {
    const status = buildStatus({ previous: readStatus(backupDir), now: new Date().toISOString(), local, attempts, configuredIds });
    ops.writeJsonFile(path.join(backupDir, STATUS_FILE_NAME), status, 0o600);
  } catch (error) {
    logger.warn(`Could not write ${STATUS_FILE_NAME}: ${ops.formatError(error)}`);
  }
}

/**
 * Uploads the committed snapshot and records the run in status.json, all
 * under the lock. Returns the attempts.
 */
export async function uploadAndRecord({ lock, signal, settings, backupDir, snapshot, local, projectName, weekday, logger, run, ensureImage }) {
  const attempts = await uploadAll({ settings, backupDir, snapshot, projectName, weekday, signal, logger, run, ensureImage });
  recordStatus({ lock, backupDir, configuredIds: settings.destinations.map((destination) => destination.id), local, attempts, logger });
  return attempts;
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
