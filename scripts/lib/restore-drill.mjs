// The restore drill's fetch and check (scripts/backup-verify.mjs), how it
// records and posts its outcome, and how it notices a backup or restore asking
// it to give way.
import { recordDrill } from "./backup-run.mjs";
import * as ops from "./ops.mjs";
import { withFetchedSnapshot } from "./remote-fetch.mjs";
import { sanitizeBlock } from "./remote-restore.mjs";
import { prepareSnapshotForRestore } from "./restore-preflight.mjs";

const YIELD_POLL_MS = 1000;

export const GAVE_WAY = Object.freeze({ ok: false, code: "gave_way", message: "a backup or restore asked for the lock" });

/**
 * Watches for a backup or restore asking the drill to give way: polled every
 * second, and by `requested()` itself. `signal` aborts once a request is seen.
 */
export function watchForYieldRequest(backupDir) {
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
 * or a yield request; the checksum pass stops before its next file for
 * either.
 */
export async function drill({ config, destination, openSession, signal, logger }) {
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

/**
 * Records the outcome under the lock (not when the drill gave way), posts it
 * whether or not status.json could be written, and says if the destination
 * looks rolled back. `post` gets the status and that it is this drill's.
 * Throws when a drill that passed has nowhere to say so.
 */
export async function settleDrill({ lock, value, backupDir, id, logger, post }) {
  if (value.code === "gave_way") {
    return;
  }
  const { recorded, refused, lastUploaded, status } = recordDrill({
    lock,
    backupDir,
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
    await post({ status, drill: id });
  }
  if (refused && value.ok) {
    throw new Error("The drill passed, but its outcome could not be recorded or posted (see above).");
  }
  if (value.ok && lastUploaded !== null && value.value < lastUploaded) {
    logger.warn(
      `The newest snapshot in ${id} is ${value.value}, older than ${lastUploaded}, which the last backup recorded uploading there: ` +
        "the destination may have been rolled back or its newer snapshots deleted.",
    );
  }
}
