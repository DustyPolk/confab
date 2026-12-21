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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PINNED_IMAGES,
  RESTORE_SAFETY_DIR_NAME,
  getConfigFileDescriptor,
  parseSnapshotId,
  snapshotRelativePath,
  validateConfigFileMode,
} from "./lib/backup.mjs";
import { validateComposeConfig } from "./lib/compose.mjs";
import * as ops from "./lib/ops.mjs";
import { signalExitCode } from "./lib/backup-run.mjs";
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

function listSnapshots(config) {
  if (!fs.existsSync(config.backupDir)) {
    process.stdout.write(`No snapshots found: backup directory ${config.backupDir} does not exist.\n`);
    return;
  }
  const discovery = ops.discoverSnapshots({ backupDir: config.backupDir, logger });
  for (const invalid of discovery.invalid) {
    process.stderr.write(
      `warning: ignoring invalid or unrecognized snapshot directory ${invalid.dir}: ${invalid.problems.join("; ")}\n`,
    );
  }
  if (discovery.snapshots.length === 0) {
    process.stdout.write(`No complete snapshots found under ${config.backupDir}.\n`);
    return;
  }
  process.stdout.write(`Snapshots in ${config.backupDir} (newest first per kind):\n\n`);
  process.stdout.write(
    `  ${"KIND".padEnd(7)} ${"SNAPSHOT".padEnd(22)} ${"BACKUP DATE".padEnd(11)} ${"WEEK".padEnd(8)} ${"DATA".padEnd(23)} ${"WORKERD".padEnd(13)} CREATED\n`,
  );
  for (const snapshot of discovery.snapshots) {
    const manifest = snapshot.manifest;
    const data = `${manifest.data.fileCount} files/${formatBytes(manifest.data.totalBytes)}`;
    const promoted = manifest.promotedFrom === null ? "" : `  (promoted from ${manifest.promotedFrom})`;
    process.stdout.write(
      `  ${snapshot.kind.padEnd(7)} ${snapshot.id.padEnd(22)} ${manifest.backupDate.padEnd(11)} ${manifest.week.padEnd(8)} ${data.padEnd(23)} ${String(manifest.image.pinned.workerd).padEnd(13)} ${manifest.createdAt}${promoted}\n`,
    );
  }
  process.stdout.write(`\nRestore with: node scripts/restore.mjs --snapshot <id>\n`);
}

/**
 * Restores one snapshot. `snapshotDir` is where it is (default: the backup
 * directory's own copy); a snapshot fetched from a destination is passed
 * here, so it goes through exactly this code. `heldLock` is a backup lock the
 * caller already holds and releases, and `signal` stops the restore before it
 * changes anything live.
 */
async function restoreSnapshot({ config, info, snapshotDir: snapshotDirOverride = null, heldLock = null, signal = null }) {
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
  } = prepareSnapshotForRestore({ config, info, snapshotDir, logger });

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

  // ---- Serialize against backups/restores ----------------------------------
  ops.ensureDirectory(config.backupDir, 0o700);
  ops.warnIfBackupDirPermissive(config.backupDir, logger);
  const lock =
    heldLock ??
    ops.acquireLock({
      backupDir: config.backupDir,
      purpose: `restore ${info.id}`,
      logger,
    });

  if (projectName !== manifest.deployment.projectName) {
    logger.info(
      `Using Compose project ${JSON.stringify(projectName)} (snapshot recorded ${JSON.stringify(manifest.deployment.projectName)}).`,
    );
  }

  // Transaction state
  const previousConfig = new Map();
  let configTouched = false;
  let helperDone = false;
  let stoppedByScript = false;
  let priorWorkerd = null;
  let priorWasRunning = false;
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
          existed: true,
          bytes: fs.readFileSync(target),
          mode: stats.mode & 0o7777,
          uid: stats.uid,
          gid: stats.gid,
        });
      } else {
        previousConfig.set(target, { existed: false, bytes: null, mode: null, uid: null, gid: null });
      }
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
      throw new Error(`Failed to roll back configuration files: ${errors.join("; ")}`);
    }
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
      logger.error(
        `CRITICAL: could not roll back /data: ${ops.formatError(error)}. The previous data may still be in ${RESTORE_SAFETY_DIR_NAME} inside the data volume.`,
      );
    }
    // 3. With no previous stack, remove the restored containers now: Compose
    // needs the restored env file, which step 4 deletes on a new host.
    let restoredRemoved = false;
    if (priorWorkerd === null) {
      try {
        const down = ops.runCompose(config, projectName, ["down", "--remove-orphans"], {
          allowFailure: true,
          timeoutMs: 120_000,
          skipEnvFileCheck: true,
        });
        if (down.status !== 0) {
          throw new Error(down.stderr.trim() || `docker compose down exited ${String(down.status)}`);
        }
        restoredRemoved = true;
      } catch (error) {
        logger.error(`Could not remove the restored containers during rollback: ${ops.formatError(error)}`);
      }
    }
    // 4. Restore previous configuration files.
    let configRestored = false;
    try {
      restorePreviousConfig();
      configRestored = true;
    } catch (error) {
      logger.error(`Could not restore previous configuration files: ${ops.formatError(error)}`);
    }
    // 5. Bring the previous stack back when one existed.
    if (priorWorkerd !== null) {
      try {
        const up = ops.runCompose(config, projectName, ["up", "-d", "--force-recreate", "--remove-orphans"], {
          allowFailure: true,
          timeoutMs: 180_000,
          skipEnvFileCheck: true,
        });
        if (up.status !== 0) {
          throw new Error(up.stderr.trim() || `docker compose up exited ${String(up.status)}`);
        }
        const previous = ops.findServiceContainer(projectName, "workerd");
        if (previous === null) {
          throw new Error("workerd container is missing after rollback start.");
        }
        await ops.waitForContainerRunning({ containerId: previous.id, timeoutMs: 20_000, settleMs: 500 });
        logger.warn(
          `Rolled back${dataRolledBack ? " the /data directory" : " configuration"}${configRestored ? " and previous configuration" : ""}; the previous stack is running again.`,
        );
      } catch (error) {
        logger.error(
          `Rollback could not restart the previous stack: ${ops.formatError(error)}. Check docker compose logs; the snapshot ${info.id} is intact for another attempt.`,
        );
      }
    } else {
      logger.warn(
        `No previous workerd container existed; rolled back /data contents${configRestored ? " and configuration" : ""}` +
          `${restoredRemoved ? " and removed the restored containers" : ""}. The snapshot ${info.id} is intact for another attempt.`,
      );
    }
  };

  try {
    // The checks above are synchronous, so a signal that arrived during them is only delivered once the loop
    // has run its poll phase. One setImmediate can run before that phase when this code was reached from a
    // poll-phase callback; the second cannot.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    if (signal?.aborted) {
      throw new Error(`Stopped by ${signal.reason} before anything live was changed.`);
    }
    priorWorkerd = ops.findServiceContainer(projectName, "workerd");
    if (priorWorkerd !== null) {
      priorWasRunning = priorWorkerd.state.running;
      logger.info(
        `Found existing workerd container ${priorWorkerd.id} (${priorWorkerd.state.running ? "running" : `state ${priorWorkerd.state.status}`})`,
      );
    }

    // ---- Restore configuration and validate the restored deployment ---------
    savePreviousConfig();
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
    ops.restoreDataTransaction({
      dataMount,
      helperImage,
      snapshotDir,
      logger,
    });
    helperDone = true;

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
      ownershipProblems.push(`temporary ${RESTORE_SAFETY_DIR_NAME} directory is still present`);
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
      logger.error(
        "Restore started the service and verified it healthy, but a post-start verification or cleanup step failed; no rollback was attempted so the healthy restored data stays in place.",
      );
    } else if (!configTouched && !helperDone && !stoppedByScript) {
      logger.error("Restore failed during preflight; no live state was changed.");
    } else if (!helperDone) {
      logger.warn("Restore failed before replacing /data; restoring previous configuration and service state.");
      try {
        restorePreviousConfig();
      } catch (rollbackError) {
        logger.error(`Could not restore previous configuration: ${ops.formatError(rollbackError)}`);
      }
      if (priorWorkerd !== null && (priorWasRunning || stoppedByScript)) {
        try {
          const state = ops.inspectContainer(priorWorkerd.id)?.State ?? {};
          if (state.Running !== true) {
            ops.startWorkerdContainer({
              projectName,
              containerId: priorWorkerd.id,
              config,
              logger,
            });
          }
          await ops.waitForContainerRunning({ containerId: priorWorkerd.id, timeoutMs: 20_000, settleMs: 300 });
          logger.warn("Previous workerd container is running again with the previous configuration; no data was changed.");
        } catch (restartError) {
          logger.error(`Could not restart the previous workerd container: ${ops.formatError(restartError)}`);
        }
      }
    } else {
      logger.warn("Restore failed after replacing /data; rolling back to the pre-restore data directory and configuration.");
      await rollbackRestore();
    }
  } finally {
    if (heldLock === null) {
      lock.release();
    }
  }

  if (failure !== null) {
    throw failure;
  }
  return summary;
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
  const finish = ({ value, interruptedBy }) => {
    if (value.ok) {
      if (interruptedBy !== null) {
        logger.warn(`Received ${interruptedBy} after the restore had finished; the restore is complete.`);
      }
      return;
    }
    logger.error(value.message);
    process.exitCode = interruptedBy === null ? 1 : signalExitCode(interruptedBy);
  };
  if (options.list) {
    finish(
      await runForDestination({ config, id, purpose: `list ${id}`, logger, lock: false }, ({ destination, openSession, signal }) =>
        listDestination({ openSession, destination, signal, write: (text) => process.stdout.write(text) }),
      ),
    );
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
  finish(
    await runForDestination({ config, id, purpose: `restore ${info.id} from ${id}`, logger }, async ({ destination, openSession, signal, lock }) => {
      try {
        return await withFetchedSnapshot(
          { openSession, destination, requestedId: info.id, backupDir: config.backupDir, signal, logger },
          ({ snapshotDir, info: fetched }) => restoreSnapshot({ config, info: fetched, snapshotDir, heldLock: lock, signal }),
        );
      } catch (error) {
        // The snapshot came from a repository someone else may control: nothing it says is printed raw.
        const message = sanitizeBlock(ops.formatError(error));
        return { ok: false, code: signal.aborted ? "interrupted" : "restore_failed", message };
      }
    }),
  );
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
  await restoreSnapshot({ config, info });
}

main().then(
  () => {},
  (error) => {
    logger.error(ops.formatError(error));
    if (process.env.CONFAB_DEBUG === "1" && error instanceof Error && error.stack) {
      process.stderr.write(`${error.stack}\n`);
    }
    process.exitCode = 1;
  },
);
