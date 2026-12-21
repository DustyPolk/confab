#!/usr/bin/env node
// The restore drill: proves the newest snapshot in one backup destination can
// be restored, without changing anything live.
//
// Usage: node scripts/backup-verify.mjs --destination <ID>   (pnpm backup:verify)
//
// Under the backup lock, it downloads the destination's newest snapshot into a
// staging directory and runs it through exactly the checks a restore makes
// before it touches anything: the manifest, every file's size and SHA-256, the
// Worker layout, the configuration targets, and the Compose files. It removes
// the staging directory and records the outcome in status.json's `drills`
// entry for the destination: when it ran, whether it passed, the failure code,
// and when it last passed. A failure also exits non-zero, so the systemd unit
// fails and `systemctl status`, the journal, and OnFailure= show it. It does not
// stop workerd, write configuration, read the live /data, or need the app image.
//
// The backup always wins: a backup or restore that needs the lock asks a
// running drill to give way, and the drill stops at its next step (the image
// pull, the download, or the next file of the checksum pass), removes its
// staging directory, records nothing, and exits 75 (EX_TEMPFAIL). A drill that
// finds the lock held by a running backup or restore exits 75 the same way.
// The unit treats 75 as success, so giving way never pages. A drill killed
// with SIGKILL leaves its lock, which the next backup, restore, or drill
// takes over (ops.acquireLock).
//
// What it proves and what it does not: docs/deployment.md, "Restore drill".
import path from "node:path";
import { fileURLToPath } from "node:url";

import { recordDrill, signalExitCode } from "./lib/backup-run.mjs";
import { parseOnlineSettings } from "./lib/online-snapshot.mjs";
import { postBackupStatus } from "./lib/status-post.mjs";
import * as ops from "./lib/ops.mjs";
import { runForDestination } from "./lib/remote-run.mjs";
import { GAVE_WAY, drill, watchForYieldRequest } from "./lib/restore-drill.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logger = ops.createLogger("backup-verify");

/** The drill gave way to a backup or restore (EX_TEMPFAIL); the unit counts it as success. */
const GAVE_WAY_EXIT_CODE = 75;

const HELP = `Restore drill: prove the newest snapshot in a backup destination restores.

Usage:
  node scripts/backup-verify.mjs --destination <ID>

Downloads the newest snapshot from destination <ID> (set in CONFAB_DESTINATIONS),
checks it exactly as a restore does before it changes anything, removes it, and
records the outcome under "drills" in status.json, and posts status.json to the
Workspace when CONFAB_BACKUP_STATUS_TOKEN_FILE is set. Changes no live state.

Exit status: 0 passed; 75 gave way to a backup or restore that needed the lock
(nothing recorded; run it again later); any other non-zero value failed.

Environment: CONFAB_BACKUP_DIR, CONFAB_DESTINATIONS and CONFAB_DEST_<ID>_* as for the backup.
`;

function parseArgs(argv) {
  const options = { help: false, destination: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--destination" || arg.startsWith("--destination=")) {
      const value = arg === "--destination" ? argv[(index += 1)] : arg.slice("--destination=".length);
      if (value === undefined || value === "" || options.destination !== undefined) {
        throw new Error("Pass --destination <ID> once.");
      }
      options.destination = value;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg.slice(0, 40))}. Run with --help for usage.`);
    }
  }
  return options;
}

/**
 * Records the outcome under the lock (not when the drill gave way), posts the
 * status to the Workspace, and says if the destination looks rolled back.
 */
async function settle({ lock, value, signal, config, id }) {
  if (value.code === "gave_way") {
    return;
  }
  const { recorded, lastUploaded, status } = recordDrill({
    lock,
    backupDir: config.backupDir,
    id,
    outcome: value.ok ? "ok" : "failed",
    failureCode: value.ok ? null : value.code,
    snapshotId: value.ok ? value.value : null,
    logger,
  });
  if (!recorded) {
    logger.warn("This drill's outcome was not recorded in status.json: there is no readable one yet (no backup has run), or it could not be written (see above).");
  }
  if (status !== null) {
    await postBackupStatus({
      env: process.env,
      status,
      project: () => ops.renderCompose(config),
      image: parseOnlineSettings(process.env).settings.helperImage,
      signal,
      logger,
    });
  }
  if (value.ok && lastUploaded !== null && value.value < lastUploaded) {
    logger.warn(
      `The newest snapshot in ${id} is ${value.value}, older than ${lastUploaded}, which the last backup recorded uploading there: ` +
        "the destination may have been rolled back or its newer snapshots deleted.",
    );
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (options.destination === undefined) {
    throw new Error("Pass --destination <ID>. Run with --help for usage.");
  }
  const id = options.destination;
  const config = ops.resolveOpsConfig({ defaultRepoRoot: REPO_ROOT });
  ops.assertDockerAvailable();

  const yieldWatch = watchForYieldRequest(config.backupDir);
  // Whatever stopped a drill that a backup or restore asked to give way, it gave way.
  const gaveWayOr = (value) => (!value.ok && yieldWatch.requested() ? GAVE_WAY : value);
  let outcome;
  try {
    outcome = await runForDestination(
      {
        config,
        id,
        purpose: `${ops.DRILL_PURPOSE_PREFIX} ${id}`,
        logger,
        notice: "stopping the drill, recording it as interrupted, and releasing the lock",
        stop: yieldWatch.signal,
        settle: ({ lock, value, signal }) => settle({ lock, value: gaveWayOr(value), signal, config, id }),
      },
      ({ destination, openSession, signal }) => drill({ config, destination, openSession, signal, logger }),
    );
  } catch (error) {
    if (error instanceof ops.LockHeldError && error.holderAlive) {
      logger.info(
        `Restore drill for ${id} gave way: the lock is held by ${JSON.stringify(error.holder.purpose)} (pid ${error.holder.pid}). ` +
          "Nothing was recorded; the next scheduled drill runs again.",
      );
      process.exitCode = GAVE_WAY_EXIT_CODE;
      return;
    }
    throw error;
  } finally {
    yieldWatch.stop();
  }
  const { interruptedBy } = outcome;
  const value = gaveWayOr(outcome.value);
  if (value.code === "gave_way") {
    logger.info(
      `Restore drill for ${id} gave way to a backup or restore that needed the lock: it stopped, removed its staging directory, and released the lock. ` +
        "Nothing was recorded; the next scheduled drill runs again.",
    );
    process.exitCode = GAVE_WAY_EXIT_CODE;
    return;
  }
  if (!value.ok) {
    logger.error(`Restore drill for ${id} failed (${value.code}): ${value.message}`);
    process.exitCode = interruptedBy === null ? 1 : signalExitCode(interruptedBy);
    return;
  }
  logger.info(`Restore drill passed: ${value.value} from destination ${id} downloaded and passed every check a restore makes. No live state was changed.`);
}

main().catch((error) => {
  logger.error(ops.formatError(error));
  process.exitCode = 1;
});
