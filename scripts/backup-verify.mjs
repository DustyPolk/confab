#!/usr/bin/env node
// The restore drill: proves the newest snapshot in one backup destination can
// be restored, without changing anything live.
//
// Usage: node scripts/backup-verify.mjs --destination <ID>   (pnpm backup:verify)
//
// Under the backup lock, it downloads the destination's newest snapshot into a
// staging directory and runs it through exactly the checks a restore makes
// before it touches anything: the manifest, every file's size and SHA-256, the
// Worker layout, the configuration targets, and the Compose files. On success it
// removes the staging directory and records the time as lastVerifiedAt for the
// destination in status.json. On failure it records nothing (status.json has
// no field for a drill failure yet), prints why, and exits non-zero, so the
// systemd unit fails and `systemctl status`, the journal, and OnFailure= show
// it. It does not stop workerd, write configuration, read the live /data, or
// need the app image.
//
// What it proves and what it does not: docs/deployment.md, "Restore drill".
import path from "node:path";
import { fileURLToPath } from "node:url";

import { recordDrillPassed, signalExitCode } from "./lib/backup-run.mjs";
import * as ops from "./lib/ops.mjs";
import { withFetchedSnapshot } from "./lib/remote-fetch.mjs";
import { sanitizeBlock } from "./lib/remote-restore.mjs";
import { runForDestination } from "./lib/remote-run.mjs";
import { prepareSnapshotForRestore } from "./lib/restore-preflight.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logger = ops.createLogger("backup-verify");

const HELP = `Restore drill: prove the newest snapshot in a backup destination restores.

Usage:
  node scripts/backup-verify.mjs --destination <ID>

Downloads the newest snapshot from destination <ID> (set in CONFAB_DESTINATIONS),
checks it exactly as a restore does before it changes anything, removes it, and
records lastVerifiedAt in status.json. Changes no live state. Exits non-zero if
the snapshot cannot be fetched or does not pass.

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

  const { value, interruptedBy } = await runForDestination(
    { config, id, purpose: `restore drill ${id}`, logger },
    async ({ destination, openSession, signal, lock }) => {
      let fetched;
      try {
        fetched = await withFetchedSnapshot(
          { openSession, destination, requestedId: null, backupDir: config.backupDir, signal, logger },
          async ({ snapshotDir, info }) => {
            prepareSnapshotForRestore({ config, info, snapshotDir, logger });
            return info.id;
          },
        );
      } catch (error) {
        // The snapshot came from a repository someone else may control: nothing it says is printed raw.
        return { ok: false, code: signal.aborted ? "interrupted" : "snapshot_invalid", message: sanitizeBlock(ops.formatError(error)) };
      }
      if (fetched.ok) {
        recordPass({ lock, config, id, snapshotId: fetched.value });
      }
      return fetched;
    },
  );
  if (!value.ok) {
    logger.error(`Restore drill for ${id} failed (${value.code}): ${value.message}`);
    process.exitCode = interruptedBy === null ? 1 : signalExitCode(interruptedBy);
    return;
  }
  logger.info(`Restore drill passed: ${value.value} from destination ${id} downloaded and passed every check a restore makes. No live state was changed.`);
}

/** Writes lastVerifiedAt, and says if the destination looks rolled back. The staged copy is already removed. */
function recordPass({ lock, config, id, snapshotId }) {
  const { recorded, lastUploaded } = recordDrillPassed({ lock, backupDir: config.backupDir, id, logger });
  if (!recorded) {
    logger.warn(`status.json has no entry for destination ${id} (no backup has recorded one), so lastVerifiedAt was not written.`);
  }
  if (lastUploaded !== null && snapshotId < lastUploaded) {
    logger.warn(
      `The newest snapshot in ${id} is ${snapshotId}, older than ${lastUploaded}, which the last backup recorded uploading there: ` +
        "the destination may have been rolled back or its newer snapshots deleted.",
    );
  }
}

main().catch((error) => {
  logger.error(ops.formatError(error));
  process.exitCode = 1;
});
