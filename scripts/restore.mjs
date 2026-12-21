#!/usr/bin/env node
// Host-side restore for the self-hosted Confab production stack.
//
// What it does (see docs/deployment.md, "Backups, restore, and upgrades"):
//   1. Verifies the selected snapshot completely (manifest, exact data/config
//      file sets, sizes, and SHA-256 checksums) before touching any live state.
//   2. Checks that the snapshot's recorded pinned app image is present locally
//      and that restored Compose uses it (exact image ID by default; override
//      with --allow-image-mismatch only for a rebuilt image with the same
//      pinned workerd version). Also checks the pinned Caddy image.
//   3. Restores deployment configuration files (never the build inputs, which
//      it compares with the checkout's and reports), then stops workerd gracefully,
//      swaps /data contents for the snapshot's data directory (staging the
//      previous data inside the volume), sets UID/GID 65532 ownership, and
//      starts the same pinned version with the restored Compose configuration.
//   4. Waits for health when CONFAB_HEALTH_URL is set, checks the running
//      image ID, verifies /data ownership, and removes the temporary
//      pre-restore data copy.
//   5. On a failure after data replacement, rolls /data, configuration, and the
//      previous stack back and exits non-zero. On any preflight failure nothing
//      live is changed.
//
// Usage:
//   node scripts/restore.mjs --list
//   node scripts/restore.mjs --snapshot nightly-2026-12-13
//   CONFAB_RESTORE_SNAPSHOT=weekly-2026-W50 node scripts/restore.mjs
//
// Configuration environment variables match scripts/backup.mjs:
//   CONFAB_BACKUP_DIR, CONFAB_PROJECT, CONFAB_COMPOSE_FILE,
//   CONFAB_ENV_FILE, CONFAB_HEALTH_URL, CONFAB_HEALTH_CA,
//   CONFAB_HEALTH_TIMEOUT_SECONDS, CONFAB_HELPER_IMAGE,
//   CONFAB_ALLOW_IMAGE_MISMATCH=1.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PINNED_IMAGES,
  RESTORE_DONE_DIR_NAME,
  RESTORE_RESERVED_NAMES,
  RESTORE_SAFETY_DIR_NAME,
  getConfigFileDescriptor,
  parseSnapshotId,
  printable,
  snapshotRelativePath,
  validateConfigFileMode,
} from "./lib/backup.mjs";
import { validateComposeConfig } from "./lib/compose.mjs";
import * as ops from "./lib/ops.mjs";
import { deliverPendingSignals, locateWorkerd, signalExitCode, withBackupLock } from "./lib/backup-run.mjs";
import { listDestination, withFetchedSnapshot } from "./lib/remote-fetch.mjs";
import { sanitizeBlock, sanitizeText } from "./lib/remote-restore.mjs";
import { runForDestination } from "./lib/remote-run.mjs";
import { prepareSnapshotForRestore, restoredEnvOwner } from "./lib/restore-preflight.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const logger = ops.createLogger("restore");

const HELP = `Restore a Confab snapshot (data, deployment configuration, pinned image).

Usage:
  node scripts/restore.mjs --list
  node scripts/restore.mjs --snapshot <nightly-YYYY-MM-DD | weekly-YYYY-Www>
  CONFAB_RESTORE_SNAPSHOT=<id> node scripts/restore.mjs
  node scripts/restore.mjs --from <DESTINATION> --list
  node scripts/restore.mjs --from <DESTINATION> --snapshot <nightly-YYYY-MM-DD>
  node scripts/restore.mjs --discard-safety-copy
  node scripts/restore.mjs --roll-back-to-safety-copy

Options:
  --list                  List snapshots in the backup directory (or, with --from, in the destination)
  --snapshot <id>         Snapshot id to restore
  --from <ID>             Restore from backup destination <ID> (set in CONFAB_DESTINATIONS) instead of
                          the local backup directory. The snapshot is downloaded, checked exactly as a
                          local one is, and restored only if it passes. Only nightly ids are in a
                          destination.
  --allow-image-mismatch  Accept a local app image whose ID differs from the
                          snapshot's recorded image if its pinned workerd
                          version matches (for rebuilt images)
  --skip-free-space-check Restore even if the snapshot does not seem to fit beside
                          the current data. A copy that runs out of space is
                          rolled back.
  --discard-safety-copy   After an interrupted restore that copied the snapshot in:
                          keep the current /data and delete the safety copy
                          (.confab-restore-old). workerd is not touched.
  --roll-back-to-safety-copy
                          After an interrupted restore, wherever it stopped: put
                          the data from before it back. workerd is stopped if it
                          runs and started again afterwards.
  --discard-writes-to-incomplete-data
                          With --roll-back-to-safety-copy, after workerd was
                          started on incomplete data: roll back anyway. See
                          "Chat was started on an incomplete volume" in
                          docs/deployment.md first.
  -h, --help              Show this help

Environment:
  CONFAB_BACKUP_DIR     Backup destination (default /var/backups/confab)
  CONFAB_PROJECT        Compose project (default: name: in the compose.yaml in place, else the snapshot's)
  CONFAB_COMPOSE_FILE   Compose file target, named compose.yaml (default <repo>/compose.yaml)
  CONFAB_ENV_FILE       Env file target (default <repo>/env/production.env)
  CONFAB_HEALTH_URL     /api/health URL to poll after starting workerd
  CONFAB_HEALTH_CA      CA bundle for an internal-CA health URL
  CONFAB_HEALTH_TIMEOUT_SECONDS  Health wait (default 60)
  CONFAB_HELPER_IMAGE   Image with /bin/sh used for /data ownership restore
  CONFAB_ALLOW_IMAGE_MISMATCH=1  Same as --allow-image-mismatch

The restore requires the snapshot's recorded pinned app image (confab:production)
and pinned Caddy image to be available locally. Configuration is restored to
the paths selected by CONFAB_COMPOSE_FILE and CONFAB_ENV_FILE, and the Caddyfile
returns to docker/Caddyfile. The build inputs a snapshot carries (Dockerfile,
wrangler.jsonc, package.json, pnpm-lock.yaml, scripts/build.mjs) are never
written; the restore names those that differ from the checkout's and the
commit to check out before rebuilding. The whole data
directory (SQLite and local R2 together) is restored with 65532:65532 ownership.
`;

function parseArgs(argv) {
  const options = {
    help: false,
    list: false,
    snapshot: undefined,
    from: undefined,
    allowImageMismatch: false,
    skipFreeSpaceCheck: false,
    discardWrites: false,
    safetyCopy: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--list") {
      options.list = true;
    } else if (arg === "--from" || arg.startsWith("--from=")) {
      const value = arg === "--from" ? argv[(index += 1)] : arg.slice("--from=".length);
      if (value === undefined || value === "") {
        throw new Error("--from requires a destination ID.");
      }
      if (options.from !== undefined) {
        throw new Error("Pass --from only once.");
      }
      options.from = value;
    } else if (arg === "--allow-image-mismatch") {
      options.allowImageMismatch = true;
    } else if (arg === "--skip-free-space-check") {
      options.skipFreeSpaceCheck = true;
    } else if (arg === "--discard-writes-to-incomplete-data") {
      options.discardWrites = true;
    } else if (arg === "--discard-safety-copy" || arg === "--roll-back-to-safety-copy") {
      if (options.safetyCopy !== null) {
        throw new Error("Pass only one of --discard-safety-copy and --roll-back-to-safety-copy.");
      }
      options.safetyCopy = arg === "--discard-safety-copy" ? "discard" : "roll-back";
    } else if (arg === "--snapshot") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("--snapshot requires a snapshot id.");
      }
      if (options.snapshot !== undefined) {
        throw new Error("Pass the snapshot id only once.");
      }
      options.snapshot = value;
      index += 1;
    } else if (arg.startsWith("--snapshot=")) {
      if (options.snapshot !== undefined) {
        throw new Error("Pass the snapshot id only once.");
      }
      options.snapshot = arg.slice("--snapshot=".length);
    } else if (!arg.startsWith("-")) {
      if (options.snapshot !== undefined) {
        throw new Error("Pass the snapshot id only once.");
      }
      options.snapshot = arg;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}. Run with --help for usage.`);
    }
  }
  return options;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/** Writes each line of `text` made printable: --list shows directory names and manifest values. */
function writeLines(stream, text) {
  stream.write(`${text.split("\n").map((line) => printable(line)).join("\n")}\n`);
}

function listSnapshots(config) {
  if (!fs.existsSync(config.backupDir)) {
    writeLines(process.stdout, `No snapshots found: backup directory ${config.backupDir} does not exist.`);
    return;
  }
  const discovery = ops.discoverSnapshots({ backupDir: config.backupDir, logger });
  for (const invalid of discovery.invalid) {
    writeLines(
      process.stderr,
      `warning: ignoring invalid or unrecognized snapshot directory ${invalid.dir}: ${invalid.problems.join("; ")}`,
    );
  }
  if (discovery.snapshots.length === 0) {
    writeLines(process.stdout, `No complete snapshots found under ${config.backupDir}.`);
    return;
  }
  writeLines(process.stdout, `Snapshots in ${config.backupDir} (newest first per kind):\n`);
  writeLines(
    process.stdout,
    `  ${"KIND".padEnd(7)} ${"SNAPSHOT".padEnd(22)} ${"BACKUP DATE".padEnd(11)} ${"WEEK".padEnd(8)} ${"DATA".padEnd(23)} ${"WORKERD".padEnd(13)} CREATED`,
  );
  for (const snapshot of discovery.snapshots) {
    const manifest = snapshot.manifest;
    const data = `${manifest.data.fileCount} files/${formatBytes(manifest.data.totalBytes)}`;
    const promoted = manifest.promotedFrom === null ? "" : `  (promoted from ${manifest.promotedFrom})`;
    writeLines(
      process.stdout,
      `  ${snapshot.kind.padEnd(7)} ${snapshot.id.padEnd(22)} ${manifest.backupDate.padEnd(11)} ${manifest.week.padEnd(8)} ${data.padEnd(23)} ${String(manifest.image.pinned.workerd).padEnd(13)} ${manifest.createdAt}${promoted}`,
    );
  }
  writeLines(process.stdout, `\nRestore with: node scripts/restore.mjs --snapshot <id>`);
}

/**
 * Prints one line the moment a terminal signal (Ctrl-C, a dropped SSH
 * session) reaches the process group, while node itself is blocked in a
 * synchronous docker step and cannot run its handler until the step ends.
 * Exits when its stdin closes, so it never outlives the restore.
 */
const SIGNAL_ECHO_SCRIPT = `
let said = false;
for (const name of ${JSON.stringify(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"])}) {
  process.on(name, () => {
    if (!said) {
      said = true;
      process.stderr.write("[restore] warning: " + name + " received; stop requested: finishing the current step, then the restore runs to its end or rolls back, and exits.\\n");
    }
  });
}
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.resume();
`;

/**
 * Where a restore is, for what a signal does and what is said about it:
 * `before` its first live change (a signal stops it), `live` from the first
 * live change until its rollback or its verification and cleanup finish (a
 * signal is noted and the restore runs to its end, since stopping halfway is
 * what leaves chat down), and `done` after. `signalStage` is the stage the
 * first signal arrived in. While live, a child in the process group echoes a
 * terminal signal at once (SIGNAL_ECHO_SCRIPT).
 */
function createTransaction() {
  let echo = null;
  const transaction = {
    stage: "before",
    signalStage: null,
    watch(signal) {
      signal.addEventListener("abort", () => {
        transaction.signalStage = transaction.stage;
      }, { once: true });
    },
    goLive() {
      transaction.stage = "live";
      echo = spawn(process.execPath, ["-e", SIGNAL_ECHO_SCRIPT], { stdio: ["pipe", "ignore", "inherit"] });
      echo.on("error", () => {});
      echo.unref();
    },
    finish() {
      transaction.stage = "done";
      echo?.stdin.end();
      echo?.kill("SIGKILL");
      echo = null;
    },
    notice: () =>
      transaction.stage === "live"
        ? "the restore is changing live state and cannot stop halfway: it finishes (or rolls back) first, then exits"
        : "stopping before anything live is changed, and releasing the lock",
  };
  return transaction;
}

/**
 * Says how a restore ended and sets the exit status: 0, 1 for a failure, or
 * 128 plus the signal number when a signal arrived (stopping the restore
 * before any live change, or noted while it finished).
 */
function reportRestore({ value, interruptedBy, transaction }) {
  if (!value.ok) {
    logger.error(value.message);
  }
  if (interruptedBy === null) {
    if (!value.ok) {
      process.exitCode = 1;
    }
    return;
  }
  if (transaction.signalStage === "live") {
    logger.warn(
      value.ok
        ? `Received ${interruptedBy} while the restore was changing live state. It cannot stop halfway, so it ran to its end: the restore is complete and verified.`
        : `Received ${interruptedBy} while the restore was changing live state; it finished its rollback first (see above).`,
    );
  } else if (transaction.signalStage === "done") {
    logger.warn(`Received ${interruptedBy} after the restore had finished; the restore is complete.`);
  }
  process.exitCode = signalExitCode(interruptedBy);
}

/** Runs `run` and returns `{ ok: true, value }` or `{ ok: false, message }`; `sanitize` cleans the message. */
async function attempt(run, sanitize = (text) => text) {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, message: sanitize(ops.formatError(error)) };
  }
}

/**
 * The record, in the backup directory, that a restore's roll-back could not
 * put the data back and left the stack stopped (/data may be full, so it is
 * not kept there). It lists the services to wait for; --roll-back-to-safety-copy
 * brings the stack up after it puts the data back, as that roll-back would have.
 */
const CHAT_STOPPED_FILE = ".restore-left-chat-stopped";

/** Writes a file whole and durably: a new file, synced, renamed into place, and its directory synced. */
function writeDurably(file, data, mode) {
  const fd = fs.openSync(`${file}.new`, "w", mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(`${file}.new`, file);
  const dir = fs.openSync(path.dirname(file), "r");
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
}

/** Writes the record whole and durably. */
function recordChatStopped(config, services) {
  writeDurably(path.join(config.backupDir, CHAT_STOPPED_FILE), `${JSON.stringify({ services })}\n`, 0o600);
}

/** The services the record lists, or null with no record. */
function readChatStopped(config) {
  try {
    const { services } = JSON.parse(fs.readFileSync(path.join(config.backupDir, CHAT_STOPPED_FILE), "utf8"));
    return Array.isArray(services) && services.every((service) => typeof service === "string") ? services : ["workerd"];
  } catch (error) {
    return error?.code === "ENOENT" ? null : ["workerd"];
  }
}

function clearChatStopped(config) {
  fs.rmSync(path.join(config.backupDir, CHAT_STOPPED_FILE), { force: true });
}

/**
 * A restore saves the configuration files it is about to replace in a
 * directory of this name in the backup directory, so a roll-back that cannot
 * put them back leaves the operator the bytes to put back. The restore
 * removes the directory once the previous files are back or the restore
 * succeeded.
 */
const PREVIOUS_CONFIG_DIR_PREFIX = ".restore-previous-config-";

/**
 * Restores one snapshot. `snapshotDir` is where it is (default: the backup
 * directory's own copy); a snapshot fetched from a destination is passed
 * here, so it goes through exactly this code. The caller holds the backup
 * lock; `signal` stops the restore before it changes anything live, and
 * `transaction` (createTransaction) records where it is.
 */
async function restoreSnapshot({ config, info, snapshotDir: snapshotDirOverride = null, signal, transaction }) {
  const snapshotDir = snapshotDirOverride ?? path.join(config.backupDir, snapshotRelativePath(info.kind, info.id));
  const {
    manifest,
    restoredEntries,
    readSnapshotFile,
    projectName,
    snapshotRendered,
    snapshotCaddyImage,
    recordedCaddyImage,
    emailOverride,
    snapshotHandRun,
  } = await prepareSnapshotForRestore({ config, info, snapshotDir, logger, shouldStop: () => signal.aborted });

  // ---- Preflight: local Docker, pinned images, helper image -----------------
  ops.assertDockerAvailable();
  ops.assertProjectIsThisInstall(config, projectName, "; no live state was changed");
  let imageCheck = ops.checkImageCompatibility({
    manifest,
    imageRef: manifest.image.app.ref,
    allowMismatch: config.allowImageMismatch,
    logger,
  });
  if (snapshotCaddyImage !== null) {
    const caddyInfo = ops.imageInfo(snapshotCaddyImage);
    if (caddyInfo === null || caddyInfo.id === null) {
      throw new Error(
        `Pinned Caddy image ${snapshotCaddyImage} is not present locally. Pull it (docker pull ${snapshotCaddyImage}) before restoring; no live state was changed.`,
      );
    }
    if (manifest.image.caddy?.id && caddyInfo.id !== manifest.image.caddy.id) {
      logger.warn(
        `Local Caddy image ${snapshotCaddyImage} (${caddyInfo.id}) differs from the snapshot's recorded ${manifest.image.caddy.id}; Caddy certificate state is reissuable and excluded from the backup.`,
      );
    }
  }
  let helperImage =
    config.helperImageOverride ??
    snapshotCaddyImage ??
    (recordedCaddyImage ?? PINNED_IMAGES.caddy);
  if (helperImage === null || helperImage === "not-configured") {
    helperImage = PINNED_IMAGES.caddy;
  }
  if (ops.imageInfo(helperImage) === null) {
    throw new Error(
      `Helper image ${helperImage} is not present locally; it is required to restore /data ownership. Pull it or set CONFAB_HELPER_IMAGE.`,
    );
  }
  const buildInputNotice = ops.buildInputNotice({ manifest, snapshotDir, repoRoot: config.repoRoot });
  if (buildInputNotice !== null) {
    logger.warn(buildInputNotice);
  }
  logger.info(
    `Pinned image preflight passed: ${manifest.image.app.ref} (${imageCheck.image.id}, workerd ${manifest.image.pinned.workerd}); helper image ${helperImage}`,
  );

  ops.warnIfBackupDirPermissive(config.backupDir, logger);

  if (projectName !== manifest.deployment.projectName) {
    logger.info(
      `Using Compose project ${JSON.stringify(projectName)} (snapshot recorded ${JSON.stringify(manifest.deployment.projectName)}).`,
    );
  }

  // Transaction state
  const previousConfig = new Map();
  let previousConfigDir = null;
  let configTouched = false;
  let swapStarted = false;
  let stoppedByScript = false;
  let priorWorkerd = null;
  let priorWasRunning = false;
  let priorRunning = [];
  let volumesBefore = [];
  let containersBefore = [];
  let networksBefore = [];
  let resourcesCreated = false;
  let dataMount = null;
  let healthVerified = false;
  let failure = null;
  let summary = null;

  const targetFor = (entry) => ops.resolveConfigRestoreTarget(entry, config);

  const savePreviousConfig = () => {
    for (const entry of restoredEntries) {
      const target = targetFor(entry);
      if (previousConfig.has(target)) {
        throw new Error(
          `Two snapshot configuration files map to the same restore target ${target}; refusing to restore.`,
        );
      }
      let stats = null;
      try {
        stats = fs.lstatSync(target);
      } catch (error) {
        if (error && error.code === "ENOENT") {
          stats = null;
        } else {
          throw error;
        }
      }
      if (stats !== null) {
        if (!stats.isFile()) {
          throw new Error(`Restore target ${target} exists but is not a regular file.`);
        }
        previousConfig.set(target, {
          name: entry.name,
          existed: true,
          bytes: fs.readFileSync(target),
          mode: stats.mode & 0o7777,
          uid: stats.uid,
          gid: stats.gid,
        });
      } else {
        previousConfig.set(target, { name: entry.name, existed: false, bytes: null, mode: null, uid: null, gid: null });
      }
    }
  };

  /** Saves the previous configuration files, durably, before the restore changes any of them. */
  const keepPreviousConfig = () => {
    const dir = path.join(config.backupDir, `${PREVIOUS_CONFIG_DIR_PREFIX}${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      const files = [];
      let count = 0;
      for (const [target, previous] of previousConfig) {
        count += 1;
        const savedAs = previous.existed ? `${String(count).padStart(2, "0")}-${previous.name.replace(/[^A-Za-z0-9._-]/g, "_")}` : null;
        if (savedAs !== null) {
          writeDurably(path.join(dir, savedAs), previous.bytes, 0o600);
        }
        files.push({ target, existed: previous.existed, savedAs, mode: previous.mode, uid: previous.uid, gid: previous.gid });
      }
      writeDurably(path.join(dir, "index.json"), `${JSON.stringify({ files }, null, 2)}\n`, 0o600);
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error(
        `Could not save the previous configuration files in ${config.backupDir} before the restore changes them: ${ops.formatError(error)} No live state was changed.`,
      );
    }
    previousConfigDir = dir;
  };

  const dropPreviousConfig = () => {
    if (previousConfigDir === null) {
      return;
    }
    try {
      fs.rmSync(previousConfigDir, { recursive: true, force: true });
      previousConfigDir = null;
    } catch (error) {
      logger.warn(`Could not remove ${previousConfigDir}, which holds the previous configuration files: ${ops.formatError(error)}`);
    }
  };

  const restorePreviousConfig = () => {
    const errors = [];
    for (const [target, previous] of previousConfig) {
      try {
        if (previous.existed) {
          ops.writeFileAtomic(target, previous.bytes, previous.mode, {
            owner: { uid: previous.uid, gid: previous.gid },
            helperImage,
          });
        } else if (fs.existsSync(target)) {
          fs.rmSync(target, { force: true });
          logger.info(`Removed newly created configuration file ${target} during rollback.`);
        }
      } catch (error) {
        errors.push(`${target}: ${ops.formatError(error)}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(
        `Failed to roll back configuration files: ${errors.join("; ")}` +
          (previousConfigDir === null ? "" : `. The previous files are saved in ${previousConfigDir}; index.json there says where each one belongs.`),
      );
    }
    dropPreviousConfig();
  };

  const writeRestoredConfig = () => {
    // Mark configuration as touched before the first write so any partial
    // failure restores previous files and deletes newly created files.
    configTouched = true;
    for (const entry of restoredEntries) {
      const target = targetFor(entry);
      const bytes = readSnapshotFile(entry);
      if (bytes.length !== entry.size || ops.sha256Buffer(bytes) !== entry.sha256) {
        throw new Error(
          `Configuration file ${entry.name} changed after integrity verification; refusing to restore.`,
        );
      }
      const modeCheck = validateConfigFileMode(entry.name, entry.mode);
      if (!modeCheck.ok || modeCheck.mode === null) {
        throw new Error(
          `Configuration file ${entry.name} mode ${JSON.stringify(entry.mode)} is unsafe: ${modeCheck.problems.join(" ")}`,
        );
      }
      // A restored file keeps the owner it had, so the operator can still edit
      // it; the env file also gets group 65532 so workerd can read it.
      const previous = previousConfig.get(target);
      let owner = previous.existed ? { uid: previous.uid, gid: previous.gid } : null;
      if (entry.name === "env") {
        owner = restoredEnvOwner(previous.existed ? previous.uid : null);
      }
      try {
        ops.writeFileAtomic(target, bytes, modeCheck.mode, { owner, helperImage });
      } catch (error) {
        throw new Error(
          entry.name === "env"
            ? `Could not write the restored env file ${target} with group 65532, which workerd needs to read it: ${ops.formatError(error)}`
            : `Could not restore ${target}: ${ops.formatError(error)}`,
        );
      }
    }
  };

  const rollbackRestore = async () => {
    // 1. Stop any restored running workerd gracefully.
    try {
      const current = ops.findServiceContainer(projectName, "workerd");
      if (current !== null && current.state.running) {
        const graceSeconds = ops.graceSecondsFromRendered(snapshotRendered);
        ops.stopContainerGracefully({
          containerId: current.id,
          graceSeconds,
          config,
          projectName,
          logger,
        });
      }
    } catch (error) {
      logger.warn(`Could not stop the restored workerd cleanly before rollback: ${ops.formatError(error)}`);
    }
    // 2. Move the pre-restore data back from the safety directory.
    let dataRolledBack = false;
    try {
      ops.rollbackDataRestore({ dataMount, helperImage, logger });
      dataRolledBack = true;
    } catch (error) {
      logger.error(`CRITICAL: could not roll back /data: ${ops.formatError(error)}`);
    }
    // 3. With no previous workerd, remove what the restore created now:
    // Compose needs the restored env file, which step 4 deletes on a new host.
    let removed = null;
    if (priorWorkerd === null) {
      removed = removeCreatedResources();
    }
    // 4. Restore previous configuration files.
    let configRestored = false;
    try {
      restorePreviousConfig();
      configRestored = true;
    } catch (error) {
      logger.error(`Could not restore previous configuration files: ${ops.formatError(error)}`);
    }
    // 5. Bring the previous stack back when one existed and the data is back,
    // and say it is back only once every service that ran before runs again
    // and health passes. Without the data, chat stays stopped: it would serve,
    // and write to, data that is not the data from before.
    if (priorWorkerd !== null && !dataRolledBack) {
      let recorded = null;
      try {
        recordChatStopped(config, [...new Set([...priorRunning, "workerd"])].sort());
      } catch (error) {
        recorded = ops.formatError(error);
      }
      logger.error(
        `${notRolledBack()}Chat was left stopped on purpose. Fix what the message above names ` +
          "(if the file system that holds /data is full, free space there), then run: node scripts/restore.mjs --roll-back-to-safety-copy " +
          (recorded === null
            ? `(it continues where this roll-back stopped, then brings the stack up again with the configuration in place, as docker compose up -d --force-recreate does, and waits for health). `
            : `(it continues where this roll-back stopped; it could not be told that this restore stopped chat (${recorded}), so it leaves workerd stopped: then run docker compose up -d --force-recreate). `) +
          `${configRestored ? "The previous configuration is back. " : `The previous configuration could not be put back (see above): put it back${previousConfigDir === null ? "" : ` from ${previousConfigDir}`} before you run that command. `}The snapshot ${info.id} is intact.`,
      );
    } else if (priorWorkerd !== null) {
      let problems;
      try {
        const up = ops.runCompose(config, projectName, ["up", "-d", "--force-recreate", "--remove-orphans"], {
          allowFailure: true,
          timeoutMs: 180_000,
          skipEnvFileCheck: true,
        });
        problems = up.status === 0 ? [] : [up.stderr.trim() || `docker compose up exited ${String(up.status)}`];
      } catch (error) {
        problems = [ops.formatError(error)];
      }
      const expected = [...new Set([...priorRunning, "workerd"])].sort();
      if (problems.length === 0) {
        problems = await confirmRunning(expected);
      }
      if (problems.length === 0) {
        logger.warn(
          `Rolled back the /data directory${configRestored ? " and the previous configuration" : ""}; ` +
            `the previous stack is running again (${expected.join(", ")}${config.healthUrl !== null ? `; ${config.healthUrl} returned HTTP 200` : ""}).`,
        );
      } else {
        logger.error(
          `Rollback could not bring the previous stack back: ${problems.map((problem) => problem.replace(/\.$/, "")).join("; ")}. ` +
            `/data holds the pre-restore data. Check docker compose ps and docker compose logs; the snapshot ${info.id} is intact for another attempt.`,
        );
      }
    } else {
      const restarted = await restartPriorServices();
      logger.warn(
        `No previous workerd container existed; ${dataRolledBack ? "rolled back /data contents" : "could not roll back /data (see above)"}${configRestored ? " and configuration" : ""}` +
          `${removed?.ok ? `, ${removed.text}` : ""}${restarted}. The snapshot ${info.id} is intact for another attempt.`,
      );
    }
  };

  /** What /data holds after a data roll-back that did not finish: the first sentence of the rollback's error. */
  const notRolledBack = () => {
    let state = null;
    try {
      state = ops.readRestoreState({ dataMount, helperImage });
    } catch (error) {
      logger.warn(`Could not read what /data holds: ${ops.formatError(error)}`);
    }
    if (state === null || !ops.RESTORE_STATES[state].pending) {
      return "/data may not hold the data from before the restore. ";
    }
    const { data, copy } = ops.RESTORE_STATES[state];
    return `${state === "swapped" ? "/data is not the data from before the restore" : "/data is not complete"}: it holds ${data}, and ${RESTORE_SAFETY_DIR_NAME} holds ${copy}. `;
  };

  /**
   * With no previous workerd, starts again the services that ran before the
   * restore (a Caddy on its own) with the previous configuration, and says
   * how that went, as a clause of the rollback's summary.
   */
  const restartPriorServices = async () => {
    if (priorRunning.length === 0) {
      return "";
    }
    let problems;
    try {
      const up = ops.runCompose(config, projectName, ["up", "-d", "--no-deps", ...priorRunning], {
        allowFailure: true,
        timeoutMs: 180_000,
        skipEnvFileCheck: true,
      });
      problems = up.status === 0 ? await confirmRunning(priorRunning) : [up.stderr.trim() || `docker compose up exited ${String(up.status)}`];
    } catch (error) {
      problems = [ops.formatError(error)];
    }
    if (problems.length > 0) {
      logger.error(`Could not start again what ran before the restore (${priorRunning.join(", ")}): ${problems.join("; ")}`);
      return `; ${priorRunning.join(", ")}, which ran before, could not be started again (see above)`;
    }
    return `; ${priorRunning.join(", ")}, which ran before, is running again`;
  };

  /**
   * Waits for each service's container to run and, with CONFAB_HEALTH_URL
   * and workerd among them, for health. Returns what is wrong, or nothing.
   */
  const confirmRunning = async (services) => {
    const problems = [];
    for (const service of services) {
      try {
        const container = ops.findServiceContainer(projectName, service);
        if (container === null) {
          problems.push(`${service} has no container`);
          continue;
        }
        await ops.waitForContainerRunning({ containerId: container.id, timeoutMs: 20_000, settleMs: 500, label: service });
      } catch (error) {
        problems.push(ops.formatError(error));
      }
    }
    if (problems.length === 0 && config.healthUrl !== null && services.includes("workerd")) {
      try {
        await ops.waitForHealth({ url: config.healthUrl, caPath: config.healthCaPath, timeoutMs: config.healthTimeoutMs, logger });
      } catch (error) {
        problems.push(ops.formatError(error));
      }
    }
    return problems;
  };

  /**
   * On a host with no previous workerd: removes the containers, networks and
   * volumes of the project that did not exist before the restore, and
   * nothing else. Returns `{ ok, text }`, `text` saying what was removed.
   */
  const removeCreatedResources = () => {
    const problems = [];
    const removed = [];
    const removeNew = (kind, now, before, rmArgs) => {
      const created = now.filter((id) => !before.includes(id));
      if (created.length === 0) {
        return;
      }
      const result = ops.docker([...rmArgs, ...created], { allowFailure: true, timeoutMs: 60_000 });
      if (result.status === 0) {
        removed.push(`${created.length} ${kind}${created.length === 1 ? "" : "s"}`);
      } else {
        problems.push(`could not remove ${kind}(s) ${created.join(", ")}: ${result.stderr.trim()}`);
      }
    };
    try {
      removeNew("container", ops.listComposeContainers(projectName), containersBefore, ["rm", "-f"]);
      removeNew("network", ops.listProjectNetworks(projectName), networksBefore, ["network", "rm"]);
      removeNew("volume", ops.listProjectVolumes(projectName), volumesBefore, ["volume", "rm"]);
    } catch (error) {
      problems.push(ops.formatError(error));
    }
    if (problems.length > 0) {
      logger.error(`Could not remove what the restore created on this host: ${problems.join("; ")}`);
    }
    const text = removed.length === 0 ? "nothing the restore created was left to remove" : `removed the ${removed.join(", ")} the restore created`;
    return { ok: problems.length === 0, text };
  };

  const rollbackBeforeDataSwap = async () => {
    if (resourcesCreated) {
      const removed = removeCreatedResources();
      if (removed.ok) {
        logger.warn(`${removed.text.charAt(0).toUpperCase()}${removed.text.slice(1)}; no data was changed.`);
      }
    }
    try {
      restorePreviousConfig();
    } catch (rollbackError) {
      logger.error(`Could not restore previous configuration: ${ops.formatError(rollbackError)}`);
    }
    if (priorWorkerd === null || !(priorWasRunning || stoppedByScript)) {
      return;
    }
    let problems = [];
    try {
      ops.startWorkerdContainer({ projectName, containerId: priorWorkerd.id, config, logger });
    } catch (restartError) {
      problems.push(ops.formatError(restartError));
    }
    if (problems.length === 0) {
      problems = await confirmRunning([...new Set([...priorRunning, "workerd"])].sort());
    }
    if (problems.length === 0) {
      logger.warn(
        `The previous stack is running again with the previous configuration${config.healthUrl !== null ? ` (${config.healthUrl} returned HTTP 200)` : ""}; no data was changed.`,
      );
    } else {
      logger.error(`Could not bring the previous stack back: ${problems.map((problem) => problem.replace(/\.$/, "")).join("; ")}. No data was changed; check docker compose ps.`);
    }
  };

  try {
    // The checks above are synchronous: a signal that arrived during them must reach its handler first.
    await deliverPendingSignals();
    if (signal.aborted) {
      throw new Error(`Stopped by ${signal.reason} before anything live was changed.`);
    }
    priorWorkerd = ops.findServiceContainer(projectName, "workerd");
    priorRunning = ops.runningServices(projectName);
    if (priorWorkerd !== null) {
      priorWasRunning = priorWorkerd.state.running;
      logger.info(
        `Found existing workerd container ${priorWorkerd.id} (${priorWorkerd.state.running ? "running" : `state ${priorWorkerd.state.status}`})`,
      );
    }

    // An interrupted restore's safety copy is the operator's to resolve, and
    // the snapshot must fit beside the current data, which stays until the
    // restore is verified.
    if (priorWorkerd !== null) {
      const priorMount = ops.containerDataMount(priorWorkerd.info);
      ops.clearLeftoverDataHelpers(priorMount);
      const { state, free, unit } = ops.inspectRestoreState({ dataMount: priorMount, helperImage });
      if (ops.RESTORE_STATES[state].pending) {
        throw new ops.SafetyCopyPresentError(priorMount, state);
      }
      const { totalBytes, fileCount } = manifest.data;
      const needed = ops.restoreSpaceNeeded({ totalBytes, fileCount, unit });
      if (needed > free && !config.skipFreeSpaceCheck) {
        throw new Error(
          `Not enough free space for the restore: the file system that holds /data has ${formatBytes(free)} (${free} bytes) free, ` +
            `and the snapshot needs ${formatBytes(needed)} (${needed} bytes: its ${totalBytes} bytes in ${fileCount} files, two ${unit}-byte blocks a file, ` +
            `and ${formatBytes(ops.RESTORE_SPACE_MARGIN_UNITS * unit)} to spare) beside the current data, which stays until the restore is verified. ` +
            "Free space there, then run the restore again; no live state was changed. If you are sure it fits, run the restore with --skip-free-space-check: " +
            "a copy that runs out of space is rolled back.",
        );
      }
      logger[needed > free ? "warn" : "info"](
        `Free space for the restore: ${formatBytes(free)} in the file system that holds /data; the snapshot needs ${formatBytes(needed)}` +
          (config.skipFreeSpaceCheck ? " (--skip-free-space-check: not enforced)" : ""),
      );
    }

    // ---- Restore configuration and validate the restored deployment ---------
    savePreviousConfig();
    keepPreviousConfig();
    // From here until the rollback or the cleanup finishes, a signal is noted
    // and the restore runs to its end (createTransaction).
    // This restore manages the stack now: what an earlier one recorded no longer applies.
    clearChatStopped(config);
    transaction.goLive();
    writeRestoredConfig();
    for (const entry of restoredEntries) {
      const target = targetFor(entry);
      let note = "";
      if (entry.name === "env") {
        const stats = fs.statSync(target);
        note = ` (mode 0${(stats.mode & 0o777).toString(8)}, owner ${stats.uid}:${stats.gid})`;
        if (manifest.deployment.envFile !== entry.originalPath) {
          note += ` (snapshot recorded ${manifest.deployment.envFile})`;
        }
      }
      logger.info(`Restored configuration ${entry.name} -> ${target}${note}`);
    }

    const restoredRender = ops.renderCompose(config, { projectName, handRun: snapshotHandRun });
    const restoredRendered = restoredRender.rendered;
    const restoredComposeValidation = validateComposeConfig(restoredRendered, {
      mode: "rendered",
      expectedWorkerdImage: manifest.image.app.ref,
      expectedCaddyImage: snapshotCaddyImage,
      expectedEnvFile: [path.resolve(config.envFile), ops.realOrResolved(config.envFile)],
      expectedCaddyfile: [
        path.resolve(config.repoRoot, "docker", "Caddyfile"),
        ops.realOrResolved(path.join(config.repoRoot, "docker", "Caddyfile")),
      ],
      emailOverride,
    });
    if (!restoredComposeValidation.ok) {
      throw new Error(
        `Restored Compose configuration failed security validation:\n- ${restoredComposeValidation.problems.join("\n- ")}`,
      );
    }
    const restoredWorkerdImage = restoredRendered?.services?.workerd?.image;
    if (restoredWorkerdImage !== manifest.image.app.ref) {
      throw new Error(
        `Restored Compose uses workerd image ${JSON.stringify(restoredWorkerdImage)} but the snapshot recorded ${JSON.stringify(manifest.image.app.ref)}; refusing to restore.`,
      );
    }
    const restoredCaddyImage =
      typeof restoredRendered?.services?.caddy?.image === "string"
        ? restoredRendered.services.caddy.image
        : null;
    if (snapshotCaddyImage !== null && restoredCaddyImage !== snapshotCaddyImage) {
      throw new Error(
        `Restored Compose uses Caddy image ${JSON.stringify(restoredCaddyImage)} but the snapshot recorded ${JSON.stringify(snapshotCaddyImage)}; refusing to restore.`,
      );
    }
    imageCheck = ops.checkImageCompatibility({
      manifest,
      imageRef: restoredWorkerdImage,
      allowMismatch: config.allowImageMismatch,
      logger,
    });

    logger.info(
      `Restored deployment configuration validated: workerd image ${restoredWorkerdImage} (${imageCheck.image.id}), ` +
        `Caddy ${restoredCaddyImage ?? "none"}, Compose project ${projectName}, ` +
        `email override: ${emailOverride ? "on" : "off"}`,
    );
    const emailWarning = ops.emailRouteWarning(config, restoredRendered);
    if (emailWarning !== null) {
      logger.warn(emailWarning);
    }

    // ---- Resolve and check the /data mount ----------------------------------
    const expectedMount = ops.expectedDataMount(restoredRendered, projectName);
    if (priorWorkerd !== null) {
      const priorMount = ops.containerDataMount(priorWorkerd.info);
      const sameMount =
        expectedMount.type === priorMount.type &&
        (expectedMount.type === "volume"
          ? expectedMount.name === priorMount.name
          : ops.realOrResolved(expectedMount.source) === ops.realOrResolved(priorMount.source));
      if (!sameMount) {
        throw new Error(
          `Restored Compose mounts /data at a different location (${expectedMount.type} ${expectedMount.name ?? expectedMount.source}) ` +
            `than the existing workerd container (${priorMount.type} ${priorMount.name ?? priorMount.source}). ` +
            `Refusing to restore over a changed volume mapping; restore with the original Compose configuration or Compose project name.`,
        );
      }
      dataMount = priorMount;
    } else {
      // Provision the Compose network, data volume, and a stopped workerd
      // container using the restored configuration so /data exists.
      volumesBefore = ops.listProjectVolumes(projectName);
      containersBefore = ops.listComposeContainers(projectName);
      networksBefore = ops.listProjectNetworks(projectName);
      resourcesCreated = true;
      const create = ops.runCompose(config, projectName, ["create", "workerd"], {
        allowFailure: true,
        timeoutMs: 120_000,
        handRun: snapshotHandRun,
      });
      if (create.status !== 0) {
        throw new Error(
          `docker compose create workerd failed while preparing /data: ${create.stderr.trim() || `exit ${String(create.status)}`}`,
        );
      }
      const created = ops.findServiceContainer(projectName, "workerd");
      if (created === null) {
        throw new Error("docker compose create did not create a workerd container.");
      }
      dataMount = ops.containerDataMount(created.info);
      const sameMount =
        expectedMount.type === dataMount.type &&
        (expectedMount.type === "volume"
          ? expectedMount.name === dataMount.name
          : ops.realOrResolved(expectedMount.source) === ops.realOrResolved(dataMount.source));
      if (!sameMount) {
        throw new Error(
          `Provisioned /data mount (${dataMount.type} ${dataMount.name ?? dataMount.source}) does not match the restored Compose configuration.`,
        );
      }
      logger.info(`Provisioned Compose project ${projectName} resources with the restored configuration`);
    }

    const removedHelpers = ops.clearLeftoverDataHelpers(dataMount);
    if (removedHelpers > 0) {
      logger.warn(`Removed ${removedHelpers} data helper container(s) an interrupted run left holding the data volume.`);
    }

    // ---- Stop workerd gracefully before touching /data ----------------------
    if (priorWorkerd !== null && priorWorkerd.state.running) {
      const graceSeconds = ops.graceSecondsFromRendered(restoredRendered);
      ops.stopContainerGracefully({
        containerId: priorWorkerd.id,
        graceSeconds,
        config,
        projectName,
        logger,
      });
      stoppedByScript = true;
    } else if (priorWorkerd !== null) {
      logger.info(
        `Existing workerd container ${priorWorkerd.id} is already stopped (state ${priorWorkerd.state.status}); proceeding.`,
      );
    }

    // ---- Replace /data with the snapshot data (65532:65532 ownership) -------
    const leftoverFiles = manifest.data.files.filter((file) => RESTORE_RESERVED_NAMES.includes(file.path.split("/")[0])).length;
    if (leftoverFiles > 0) {
      logger.warn(
        `The snapshot holds ${leftoverFiles} file(s) under ${RESTORE_SAFETY_DIR_NAME} or ${RESTORE_DONE_DIR_NAME}, which an interrupted restore had left in /data when it was taken. They are not restored.`,
      );
    }
    swapStarted = true;
    try {
      ops.restoreDataTransaction({ dataMount, helperImage, snapshotDir, logger });
    } catch (error) {
      if (error instanceof ops.SafetyCopyPresentError) {
        swapStarted = false;
      }
      throw error;
    }

    // ---- Start the restored stack with the restored pinned image ------------
    const up = ops.runCompose(config, projectName, ["up", "-d", "--force-recreate", "--remove-orphans"], {
      allowFailure: true,
      timeoutMs: 180_000,
      handRun: snapshotHandRun,
    });
    if (up.status !== 0) {
      throw new Error(
        `docker compose up failed after restoring data: ${up.stderr.trim() || `exit ${String(up.status)}`}`,
      );
    }
    const startedContainer = ops.findServiceContainer(projectName, "workerd");
    if (startedContainer === null) {
      throw new Error("docker compose up did not create a workerd container.");
    }
    try {
      await ops.waitForContainerRunning({
        containerId: startedContainer.id,
        timeoutMs: 15_000,
        settleMs: config.healthUrl === null ? 1_000 : 0,
      });
    } catch (startError) {
      throw new Error(
        `${ops.formatError(startError)}\n--- workerd logs (tail) ---\n${ops.containerLogTail(startedContainer.id)}`,
      );
    }
    if (config.healthUrl !== null) {
      await ops.waitForHealth({
        url: config.healthUrl,
        caPath: config.healthCaPath,
        timeoutMs: config.healthTimeoutMs,
        logger,
      });
      await ops.waitForContainerRunning({
        containerId: startedContainer.id,
        timeoutMs: 15_000,
        settleMs: 0,
      });
    }
    const runningInfo = ops.inspectContainer(startedContainer.id);
    if (runningInfo?.Image !== imageCheck.image.id) {
      throw new Error(
        `Running workerd container uses image ${String(runningInfo?.Image)}, but the restored pinned image is ${imageCheck.image.id}.`,
      );
    }
    healthVerified = true;

    // ---- Finalize: remove the safety copy and verify /data ownership --------
    ops.finalizeDataRestore({ dataMount, helperImage, logger });
    const ownership = ops.inspectDataOwnership({ dataMount, helperImage });
    const ownershipProblems = [];
    if (ownership.offenders.length > 0) {
      const shown = ownership.offenders
        .slice(0, 10)
        .map((offender) => `${offender.path} (${offender.owner})`)
        .join(", ");
      ownershipProblems.push(
        `entries not owned by 65532:65532: ${shown}${ownership.offenders.length > 10 ? ` and ${ownership.offenders.length - 10} more` : ""}`,
      );
    }
    if (ownership.safetyDirPresent) {
      ownershipProblems.push(`the temporary ${RESTORE_SAFETY_DIR_NAME} directory, ${RESTORE_DONE_DIR_NAME} or the restore's phase marker is still present`);
    }
    for (const required of [manifest.worker.sqliteDir, manifest.worker.r2Dir]) {
      if (!ownership.topLevel.includes(required)) {
        ownershipProblems.push(`/data is missing ${required}/`);
      }
    }
    if (ownershipProblems.length > 0) {
      throw new Error(
        `Restored service is running, but /data verification failed:\n- ${ownershipProblems.join("\n- ")}`,
      );
    }
    logger.info(
      `/data verified: root and ${ownership.checked} entries owned by 65532:65532; top-level ${ownership.topLevel.join(", ")}`,
    );

    logger.info(`Restore complete: ${info.id} restored from ${snapshotDir}`);
    logger.info(
      `  Data: whole ${manifest.worker.sqliteDir}/ + ${manifest.worker.r2Dir}/ data directory restored with 65532:65532 ownership; temporary pre-restore copy removed`,
    );
    logger.info(
      `  Configuration: ${restoredEntries.length} deployment configuration files restored; pinned image ${manifest.image.app.ref} (${manifest.image.app.id}), workerd ${manifest.image.pinned.workerd}, Caddy ${manifest.image.pinned.caddy}`,
    );
    logger.info(
      config.healthUrl !== null
        ? `  Health: ${config.healthUrl} returned HTTP 200`
        : "  Health: workerd container is running (set CONFAB_HEALTH_URL to verify /api/health automatically)",
    );
    logger.info(
      "Verify the restore by signing in, opening Channel history, and downloading an Attachment. If Caddy certificate volumes were lost, Caddy reissues certificates automatically.",
    );
    if (emailWarning !== null) {
      logger.warn(emailWarning);
    }
    if (buildInputNotice !== null) {
      logger.warn(buildInputNotice);
    }
    if (ops.dotEnvMissing(config)) {
      logger.warn(
        `${ops.composeProjectDir(config)} has no .env, so a plain docker compose there cannot read the env file. ` +
          `Before running docker compose yourself, run: ln -s ${path.relative(ops.composeProjectDir(config), config.envFile) || config.envFile} ${path.join(ops.composeProjectDir(config), ".env")}`,
      );
    }
    dropPreviousConfig();
    summary = {
      snapshotId: info.id,
      snapshotDir,
      projectName,
      imageId: imageCheck.image.id,
      workerdVersion: manifest.image.pinned.workerd,
      healthUrl: config.healthUrl,
      ownership,
    };
  } catch (error) {
    failure = error;
    if (healthVerified) {
      dropPreviousConfig();
      logger.error(
        "Restore started the service and verified it healthy, but a post-start verification or cleanup step failed; no rollback was attempted so the healthy restored data stays in place.",
      );
    } else if (transaction.stage !== "live") {
      dropPreviousConfig();
      logger.error("Restore failed during preflight; no live state was changed.");
    } else if (!swapStarted) {
      logger.warn("Restore failed before replacing /data; restoring previous configuration and service state.");
      await rollbackBeforeDataSwap();
    } else {
      logger.warn("Restore failed after it began replacing /data; rolling back to the pre-restore data directory and configuration.");
      await rollbackRestore();
    }
  } finally {
    // A signal that arrived during the last synchronous step arrived during the transaction.
    await deliverPendingSignals();
    transaction.finish();
  }

  if (failure !== null) {
    throw failure;
  }
  return summary;
}

/** What --roll-back-to-safety-copy did, by the state it started from (ops.RESTORE_STATES). */
const ROLLED_BACK = {
  split: `Moved the rest of the data from before the interrupted restore back from ${RESTORE_SAFETY_DIR_NAME}: /data holds that data, complete. Nothing was deleted.`,
  partial: `Put the data from before the interrupted restore back from ${RESTORE_SAFETY_DIR_NAME} and deleted the incomplete copy of the snapshot (the snapshot itself is untouched).`,
  swapped: `Put the data from before the interrupted restore back from ${RESTORE_SAFETY_DIR_NAME}, replacing the restore's data and anything written since.`,
  undoing: `Put the data from before the interrupted restore back from ${RESTORE_SAFETY_DIR_NAME}, replacing the restore's data and anything written since.`,
};

/**
 * Stops workerd for --roll-back-to-safety-copy. The data it ran on is being
 * replaced, so how it exits does not matter, only that it no longer runs;
 * if it still runs, this throws and nothing was changed.
 */
function stopWorkerdForRollBack({ container, rendered, config, projectName }) {
  try {
    ops.stopContainerGracefully({ containerId: container.id, graceSeconds: ops.graceSecondsFromRendered(rendered), config, projectName, logger });
  } catch (error) {
    if (ops.inspectContainer(container.id)?.State?.Running !== false) {
      throw new Error(`Could not stop workerd for the roll-back: ${ops.formatError(error)}. Nothing was changed.`);
    }
    logger.warn(`workerd did not stop cleanly (${ops.formatError(error)}); the data it ran on is being replaced, so the roll-back goes on.`);
  }
}

/**
 * Starts workerd after a data roll-back and waits for it (and for health); the error says the data is back and how to retry.
 * With `services` (a restore's roll-back stopped the stack: CHAT_STOPPED_FILE), brings the stack up as that roll-back
 * would have: recreated from the configuration in place, since the stopped container has the snapshot's.
 */
async function startWorkerdAfterRollBack({ container, config, projectName, flag, services = null }) {
  try {
    if (services === null) {
      ops.startWorkerdContainer({ projectName, containerId: container.id, config, logger });
      await ops.waitForContainerRunning({ containerId: container.id, timeoutMs: 20_000, settleMs: 500 });
    } else {
      const up = ops.runCompose(config, projectName, ["up", "-d", "--force-recreate", "--remove-orphans"], { allowFailure: true, timeoutMs: 180_000 });
      if (up.status !== 0) {
        throw new Error(`docker compose up failed: ${up.stderr.trim() || `exit ${String(up.status)}`}`);
      }
      for (const service of services) {
        const started = ops.findServiceContainer(projectName, service);
        if (started === null) {
          throw new Error(`${service} has no container after docker compose up`);
        }
        await ops.waitForContainerRunning({ containerId: started.id, timeoutMs: 20_000, settleMs: 500, label: service });
      }
    }
    if (config.healthUrl !== null) {
      await ops.waitForHealth({ url: config.healthUrl, caPath: config.healthCaPath, timeoutMs: config.healthTimeoutMs, logger });
    }
  } catch (error) {
    throw new Error(
      `${ops.formatError(error)}\n/data holds the data from before the interrupted restore, complete. Fix what the message names, then run ${flag} again: it ${services === null ? "starts workerd" : "brings the stack up"}.`,
    );
  }
}

/**
 * `--discard-safety-copy` and `--roll-back-to-safety-copy`: the operator's
 * ways forward from an interrupted restore, under the backup lock. Each reads
 * the restore's state first and acts on it as ops.RESTORE_STATES says, or
 * refuses having changed nothing. Discarding never touches workerd. Rolling
 * back stops workerd if it runs and starts it again afterwards (waiting for
 * health with CONFAB_HEALTH_URL); one that was stopped stays stopped, unless
 * a restore's own roll-back stopped the stack and could not finish
 * (CHAT_STOPPED_FILE): then the stack is brought up as that roll-back would
 * have. On split, partial and undoing, which a restore never leaves with
 * workerd running, it refuses having changed nothing when workerd runs or
 * started after the phase marker was written (chat wrote to incomplete
 * data), unless `discardWrites`. If
 * the roll-back fails after workerd was stopped, workerd stays stopped:
 * /data may be partly moved, and running the command again continues it.
 * If only starting workerd again fails, /data stays leftover, and running
 * the command again starts it.
 * Neither can stop halfway: a signal is noted, and the exit status is 128
 * plus the signal number once it has run to its end.
 */
async function resolveSafetyCopy({ config, action, discardWrites = false }) {
  const flag = action === "discard" ? "--discard-safety-copy" : "--roll-back-to-safety-copy";
  const { projectName, rendered, container, dataMount } = locateWorkerd(config);
  const helperImage = config.helperImageOverride ?? PINNED_IMAGES.caddy;
  if (ops.imageInfo(helperImage) === null) {
    throw new Error(`Helper image ${helperImage} is not present locally. Pull it or set CONFAB_HELPER_IMAGE.`);
  }
  const { value, interruptedBy } = await withBackupLock(
    {
      backupDir: config.backupDir,
      purpose: `restore: ${action} the safety copy`,
      logger,
      notice: `${flag} cannot stop halfway: it runs to its end, then exits`,
    },
    () =>
      attempt(async () => {
        ops.clearLeftoverDataHelpers(dataMount);
        const { state, phase, phaseMtimeMs } = ops.inspectRestoreState({ dataMount, helperImage });
        // A restore's roll-back that could not put the data back left the stack stopped, to be brought up once it is back.
        const services = action === "roll-back" ? readChatStopped(config) : null;
        const healthy = config.healthUrl !== null ? `; ${config.healthUrl} returned HTTP 200` : "";
        if (action === "roll-back" && state === "leftover" && phase === "aside" && !container.state.running) {
          // An earlier roll-back put the data back, and starting workerd failed.
          await startWorkerdAfterRollBack({ container, config, projectName, flag, services });
          ops.finishDataRestore({ dataMount, helperImage });
          clearChatStopped(config);
          logger.info(`/data already holds the data from before the interrupted restore, complete; ${services === null ? "started workerd" : "brought the stack up again"}${healthy}.`);
          return;
        }
        if (!ops.RESTORE_STATES[state].pending) {
          ops.finishDataRestore({ dataMount, helperImage });
          if (action === "roll-back") {
            clearChatStopped(config);
          }
          logger.info(
            action === "roll-back" && state === "leftover" && phase === "swapped"
              ? `The interrupted restore had been verified and committed before it stopped, so there is nothing to roll back: /data holds the restored data. Deleted ${RESTORE_DONE_DIR_NAME}, the data from before that restore, which its clean-up had not yet removed. workerd was not touched.`
              : `There is no ${RESTORE_SAFETY_DIR_NAME} in /data; nothing to do.`,
          );
          return;
        }
        if (action === "discard") {
          if (state !== "swapped") {
            throw new Error(ops.restoreStateMessage(state, dataMount));
          }
          ops.finishDataRestore({ dataMount, helperImage });
          // The data is kept as it is: a record that chat was left stopped no longer applies.
          clearChatStopped(config);
          logger.info(`Deleted ${RESTORE_SAFETY_DIR_NAME}, which held the data from before the interrupted restore. /data, the restore's data and anything written since, is unchanged; workerd was not touched.`);
          return;
        }
        if (!Object.hasOwn(ROLLED_BACK, state)) {
          throw new Error(ops.restoreStateMessage(state, dataMount));
        }
        // A restore never leaves workerd running on these states: if it runs, or started after the marker was written, chat wrote to incomplete data.
        const startedAtMs = Date.parse(container.info?.State?.StartedAt ?? "");
        const startedSince = startedAtMs >= phaseMtimeMs + 1000;
        if (state !== "swapped" && (container.state.running || (startedSince && !discardWrites))) {
          throw new Error(
            `${ops.restoreStateMessage(state, dataMount).split(" Nothing was changed.")[0]} But workerd ${container.state.running ? "is running" : `was started at ${new Date(startedAtMs).toISOString()}, after the restore stopped (its phase marker was written at ${new Date(phaseMtimeMs).toISOString()})`}, ` +
              `so chat may have written to that incomplete data, and the roll-back would ${state === "partial" ? "delete" : "stop on, or move aside,"} what it wrote. Nothing was changed. ` +
              `Follow "Chat was started on an incomplete volume" in docs/deployment.md: ${container.state.running ? "stop workerd, " : ""}copy the volume aside, then run ${flag} --discard-writes-to-incomplete-data.`,
          );
        }
        const restart = container.state.running || services !== null;
        if (container.state.running) {
          stopWorkerdForRollBack({ container, rendered, config, projectName });
        }
        try {
          // With workerd to start again, the clean-up waits until it runs: until then /data reads leftover, and a re-run starts it.
          ops.rollbackDataRestore({ dataMount, helperImage, keepLeftover: restart });
        } catch (error) {
          throw new Error(
            `${ops.formatError(error)}\n${container.state.running ? "workerd was stopped for the roll-back and is left stopped, because /data may be partly moved. " : ""}` +
              `Fix what the message names, then run ${flag} again: it continues where it stopped.`,
          );
        }
        if (!restart) {
          logger.info(`${ROLLED_BACK[state]} workerd was not running and was left stopped.`);
          return;
        }
        try {
          await startWorkerdAfterRollBack({ container, config, projectName, flag, services });
        } catch (error) {
          throw new Error(`${ROLLED_BACK[state]} Only ${services === null ? "starting workerd again" : "bringing the stack up again"} failed: ${ops.formatError(error)}`);
        }
        ops.finishDataRestore({ dataMount, helperImage });
        clearChatStopped(config);
        logger.info(
          `${ROLLED_BACK[state]} ${services === null ? "workerd is running again" : `The restore had left the stack stopped; it is up again with the configuration in place (${services.join(", ")})`}${healthy}.`,
        );
      }),
  );
  if (!value.ok) {
    logger.error(value.message);
  }
  if (interruptedBy !== null) {
    logger.warn(`Received ${interruptedBy} during ${flag}. It cannot stop halfway, so it ran to its end: ${value.ok ? "it succeeded" : "it failed"} (see above).`);
    process.exitCode = signalExitCode(interruptedBy);
  } else if (!value.ok) {
    process.exitCode = 1;
  }
}

/**
 * `--from <ID>`: lists a destination, or downloads one snapshot from it and
 * restores it through restoreSnapshot, under one backup lock. The snapshot
 * is staged, checked as a local one is, and removed afterwards; a signal at
 * any point leaves no lock, no restic container, and no staging, and either
 * the restore's own rollback ran or nothing live was touched.
 */
async function restoreFromDestination({ config, options }) {
  const id = options.from;
  const transaction = createTransaction();
  if (options.list) {
    reportRestore({
      ...(await runForDestination({ config, id, purpose: `list ${id}`, logger, lock: false }, ({ destination, openSession, signal }) =>
        listDestination({ openSession, destination, signal, write: (text) => process.stdout.write(text) }),
      )),
      transaction,
    });
    return;
  }
  const selector = options.snapshot ?? config.restoreSnapshotOverride;
  if (selector === undefined || selector === null || selector === "") {
    throw new Error(`Choose a snapshot with --snapshot <id> (for example nightly-2026-12-13). Use --from ${id} --list to list what the destination holds.`);
  }
  const info = parseSnapshotId(selector);
  if (info === null) {
    throw new Error(`Invalid snapshot id ${JSON.stringify(sanitizeText(selector, 40))}: expected nightly-YYYY-MM-DD. Use --from ${id} --list to list what the destination holds.`);
  }
  const outcome = await runForDestination(
    { config, id, purpose: `restore ${info.id} from ${id}`, logger, notice: transaction.notice },
    async ({ destination, openSession, signal }) => {
      transaction.watch(signal);
      // The snapshot came from a repository someone else may control: nothing it says is printed raw.
      const fetched = await attempt(
        () =>
          withFetchedSnapshot(
            { openSession, destination, requestedId: info.id, backupDir: config.backupDir, signal, logger },
            ({ snapshotDir, info: snapshotInfo }) => restoreSnapshot({ config, info: snapshotInfo, snapshotDir, signal, transaction }),
          ),
        sanitizeBlock,
      );
      return fetched.ok ? fetched.value : fetched;
    },
  );
  reportRestore({ ...outcome, transaction });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  const config = ops.resolveOpsConfig({ defaultRepoRoot: REPO_ROOT });
  if (options.allowImageMismatch) {
    config.allowImageMismatch = true;
  }
  config.skipFreeSpaceCheck = options.skipFreeSpaceCheck;
  if (options.discardWrites && options.safetyCopy !== "roll-back") {
    throw new Error("--discard-writes-to-incomplete-data goes only with --roll-back-to-safety-copy.");
  }
  ops.runChildrenInOwnSession();
  if (options.safetyCopy !== null) {
    if (options.from !== undefined || options.list || options.snapshot !== undefined || options.skipFreeSpaceCheck) {
      throw new Error(`--${options.safetyCopy === "discard" ? "discard-safety-copy" : "roll-back-to-safety-copy"} takes no other option${options.safetyCopy === "roll-back" ? " but --discard-writes-to-incomplete-data" : ""}.`);
    }
    await resolveSafetyCopy({ config, action: options.safetyCopy, discardWrites: options.discardWrites });
    return;
  }
  if (options.from !== undefined) {
    await restoreFromDestination({ config, options });
    return;
  }
  if (options.list) {
    listSnapshots(config);
    return;
  }
  const selector = options.snapshot ?? config.restoreSnapshotOverride;
  if (selector === undefined || selector === null || selector === "") {
    throw new Error(
      "Choose a snapshot with --snapshot <id> (for example nightly-2026-12-13) or set CONFAB_RESTORE_SNAPSHOT. Use --list to list available snapshots.",
    );
  }
  const info = parseSnapshotId(selector);
  if (info === null) {
    throw new Error(
      `Invalid snapshot id ${JSON.stringify(selector)}: expected nightly-YYYY-MM-DD or weekly-YYYY-Www. Use --list to list available snapshots.`,
    );
  }
  const transaction = createTransaction();
  const outcome = await withBackupLock(
    { backupDir: config.backupDir, purpose: `restore ${info.id}`, logger, notice: transaction.notice },
    ({ signal }) => {
      transaction.watch(signal);
      return attempt(() => restoreSnapshot({ config, info, signal, transaction }));
    },
  );
  reportRestore({ ...outcome, transaction });
}

main().then(
  () => {},
  (error) => {
    logger.error(ops.formatError(error));
    if (process.env.CONFAB_DEBUG === "1" && error instanceof Error && error.stack) {
      writeLines(process.stderr, error.stack);
    }
    process.exitCode = 1;
  },
);
