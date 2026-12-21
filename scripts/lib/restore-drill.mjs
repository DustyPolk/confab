// The restore drill's fetch and check (scripts/backup-verify.mjs), and how it
// notices a backup or restore asking it to give way.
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
