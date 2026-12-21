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
import * as ops from "./lib/ops.mjs";
import { withFetchedSnapshot } from "./lib/remote-fetch.mjs";
import { sanitizeBlock } from "./lib/remote-restore.mjs";
import { runForDestination } from "./lib/remote-run.mjs";
import { prepareSnapshotForRestore } from "./lib/restore-preflight.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logger = ops.createLogger("backup-verify");

/** The drill gave way to a backup or restore (EX_TEMPFAIL); the unit counts it as success. */
const GAVE_WAY_EXIT_CODE = 75;
const YIELD_POLL_MS = 1000;

const HELP = `Restore drill: prove the newest snapshot in a backup destination restores.

Usage:
  node scripts/backup-verify.mjs --destination <ID>

Downloads the newest snapshot from destination <ID> (set in CONFAB_DESTINATIONS),
checks it exactly as a restore does before it changes anything, removes it, and
records the outcome under "drills" in status.json. Changes no live state.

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

const GAVE_WAY = { ok: false, code: "gave_way", message: "a backup or restore asked for the lock" };

/**
 * Watches for a backup or restore asking the drill to give way: polled every
 * second, and by `requested()` itself. `signal` aborts once a request is seen.
 */
function watchForYieldRequest(backupDir) {
  const controller = new AbortController();
  const requested = () => {
    if (!controller.signal.aborted && ops.drillYieldRequested(backupDir)) {
      controller.abort("yield");
    }
    return controller.signal.aborted;
  };
  const timer = setInterval(requested, YIELD_POLL_MS);
  return { signal: controller.signal, requested, stop: () => clearInterval(timer) };
}

/**
 * Fetches and checks the newest snapshot. `signal` aborts on a stop signal
 * or a yield request; the checksum pass also stops before its next file for
 * either.
 */
async function drill({ config, destination, openSession, signal }) {
  try {
    return await withFetchedSnapshot(
      { openSession, destination, requestedId: null, backupDir: config.backupDir, signal, logger },
      async ({ snapshotDir, info }) => {
        await prepareSnapshotForRestore({ config, info, snapshotDir, logger, shouldStop: () => signal.aborted });
        return info.id;
      },
    );
  } catch (error) {
    // The snapshot came from a repository someone else may control: nothing it says is printed raw.
    return { ok: false, code: signal.aborted ? "interrupted" : "snapshot_invalid", message: sanitizeBlock(ops.formatError(error)) };
  }
}

/** Records the outcome under the lock (not when the drill gave way), and says if the destination looks rolled back. */
function settle({ lock, value, config, id }) {
  if (value.code === "gave_way") {
    return;
  }
  const { recorded, lastUploaded } = recordDrill({
    lock,
    backupDir: config.backupDir,
    id,
    outcome: value.ok ? "ok" : "failed",
    failureCode: value.ok ? null : value.code,
    snapshotId: value.ok ? value.value : null,
    logger,
  });
  if (!recorded) {
    logger.warn(`status.json does not exist yet (no backup has run), so this drill's outcome was not recorded there.`);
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
        settle: ({ lock, value }) => settle({ lock, value: gaveWayOr(value), config, id }),
      },
      ({ destination, openSession, signal }) => drill({ config, destination, openSession, signal }),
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
