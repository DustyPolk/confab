#!/usr/bin/env node
// Host-side quiesced backup for the self-hosted Confab production stack.
//
// What it does (see docs/deployment.md, "Backups, restore, and upgrades"):
//   1. Stops the Compose `workerd` service gracefully (SIGTERM, Compose's 30s
//      grace period) and verifies it exited 0, so SQLite is checkpointed.
//   2. Copies the entire /data directory (Workspace SQLite + local R2
//      Attachment bytes) out of the stopped container with `docker cp`.
//   3. Restarts workerd immediately after the copy attempt, in every path
//      (success, copy failure, validation failure, or interruption).
//   4. Captures deployment configuration (Compose, Caddyfile, Dockerfile,
//      wrangler config, env file, build inputs), pinned image IDs/workerd and
//      Caddy versions, and the git commit; Caddy certificate volumes are
//      excluded as reissuable.
//   5. Writes and verifies a manifest, commits the nightly snapshot atomically,
//      promotes Sunday backups to an independent weekly snapshot, and prunes
//      to 7 nightly + 4 weekly snapshots. Failures never prune or delete prior
//      good snapshots.
//   6. With CONFAB_DESTINATIONS set, then uploads the committed snapshot,
//      encrypted by restic, to each destination, verifies it, and applies that
//      destination's retention (docs/deployment.md, "Backup destinations").
//      Each destination has one time budget. A destination failure never
//      uncommits the local snapshot and never stops the other destinations;
//      the run exits non-zero.
//   7. Writes <CONFAB_BACKUP_DIR>/status.json under the lock and, when
//      configured, pings CONFAB_BACKUP_PING_URL.
//
// SIGINT or SIGTERM stops the run at its next step: workerd is restarted if
// this run stopped it, a running restic container is removed, status.json
// records the interruption, the lock is released, and the exit status is 128
// plus the signal number.
//
// Usage:
//   node scripts/backup.mjs [--date YYYY-MM-DD]
//
// Configuration (environment; also see env/backup.env.example):
//   CONFAB_BACKUP_DIR       Backup destination (default /var/backups/confab)
//   CONFAB_PROJECT          Compose project name; must equal name: in compose.yaml
//   CONFAB_COMPOSE_FILE     Compose file, named compose.yaml (default <repo>/compose.yaml)
//   CONFAB_ENV_FILE         Production env file (default <repo>/env/production.env)
//   CONFAB_BACKUP_DATE      Override backup calendar date (tests/deterministic runs)
//   CONFAB_WEEKLY_PROMOTION_WEEKDAY  ISO weekday or name (default sunday/7)
//   CONFAB_RETENTION_NIGHTLY / CONFAB_RETENTION_WEEKLY  (defaults 7 / 4)
//   CONFAB_HEALTH_URL       Optional health URL polled after restart
//   CONFAB_HEALTH_CA        Optional CA bundle for an internal-CA health URL
//   CONFAB_HEALTH_TIMEOUT_SECONDS  (default 60)
//   CONFAB_DESTINATIONS, CONFAB_DEST_<ID>_*, CONFAB_RESTIC_IMAGE,
//   CONFAB_BACKUP_PING_URL  (env/backup.env.example)
//
// Requirements: Node.js 26 LTS (no pnpm install needed; scripts use only Node
// built-ins) plus host Docker and `docker compose` access.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DATA_DIR_NAME,
  MANIFEST_FILE_NAME,
  SNAPSHOT_SCHEMA_VERSION,
  parsePromotionWeekday,
  planBackup,
  planRetention,
  promoteManifestToWeekly,
  snapshotRelativePath,
  validateManifest,
  weekdayName,
} from "./lib/backup.mjs";
import { validateSnapshotForRestore } from "./lib/compose.mjs";
import { BackupFailure, localFailureCode } from "./lib/backup-status.mjs";
import {
  findWorkerd,
  loadDestinationSettings,
  previouslyConfiguredIds,
  recordStatus,
  sendPing,
  signalExitCode,
  uploadAndRecord,
  withBackupLock,
} from "./lib/backup-run.mjs";
import { parsePingUrl } from "./lib/destination-config.mjs";
import * as ops from "./lib/ops.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const logger = ops.createLogger("backup");
const TOOL_NAME = "confab-backup";
const TOOL_VERSION = "1";

const HELP = `Quiesced host-side backup for Confab.

Usage:
  node scripts/backup.mjs [--date YYYY-MM-DD]

Options:
  --date YYYY-MM-DD   Override the backup calendar date (also CONFAB_BACKUP_DATE)
  -h, --help          Show this help

Environment:
  CONFAB_BACKUP_DIR                 Backup destination (default ${"/var/backups/confab"})
  CONFAB_PROJECT                    Compose project name; must equal name: in compose.yaml
  CONFAB_COMPOSE_FILE               Compose file, named compose.yaml (default <repo>/compose.yaml)
  CONFAB_ENV_FILE                   Production env file (default <repo>/env/production.env)
  CONFAB_BACKUP_DATE                Backup calendar date override (YYYY-MM-DD)
  CONFAB_WEEKLY_PROMOTION_WEEKDAY   Weekly promotion weekday (default sunday / 7)
  CONFAB_RETENTION_NIGHTLY          Nightly snapshots to keep (default 7)
  CONFAB_RETENTION_WEEKLY           Weekly snapshots to keep (default 4)
  CONFAB_HEALTH_URL                 Optional /api/health URL polled after restart
  CONFAB_HEALTH_CA                  Optional CA bundle for an internal-CA health URL
  CONFAB_HEALTH_TIMEOUT_SECONDS     Health wait after restart (default 60)
  CONFAB_DESTINATIONS               Backup destination IDs to upload to (default none)
  CONFAB_DEST_<ID>_*                Each destination's settings (see env/backup.env.example)
  CONFAB_BACKUP_PING_URL            Optional URL pinged on success, <URL>/fail on failure

The backup stops the workerd service briefly, copies the whole /data directory
(SQLite and local R2 together), deployment configuration, and pinned image
metadata, restarts workerd in every path, and prunes to 7 nightly + 4 weekly
snapshots. Snapshots live under:
  <backup-dir>/nightly/nightly-YYYY-MM-DD/
  <backup-dir>/weekly/weekly-YYYY-Www/
`;

function parseArgs(argv) {
  const options = { help: false, date: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--date") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("--date requires a YYYY-MM-DD value.");
      }
      options.date = value;
      index += 1;
    } else if (arg.startsWith("--date=")) {
      options.date = arg.slice("--date=".length);
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}. Run with --help for usage.`);
    }
  }
  return options;
}

// The restore validates a snapshot's configuration before it writes
// anything. Run the same checks now, so a deployment whose snapshots the
// restore would refuse is reported when the snapshot is taken. The snapshot
// is still taken: its data is worth keeping, and the warning names the fix.
function warnIfRestoreWouldRefuse({ config, rendered, projectName }) {
  const problems = validateSnapshotForRestore({
    composeYaml: fs.readFileSync(config.composeFile, "utf8"),
    envText: fs.readFileSync(config.envFile, "utf8"),
    envFile: path.resolve(config.envFile),
    rendered,
    workerdImage: rendered?.services?.workerd?.image,
    caddyImage: typeof rendered?.services?.caddy?.image === "string" ? rendered.services.caddy.image : null,
    projectName,
  });
  if (problems.length > 0) {
    logger.warn(
      `This snapshot will be taken, but the restore would refuse it as the deployment stands. Fix the live configuration ` +
        `(docs/deployment.md, "Restore") so later snapshots restore:\n- ${problems.join("\n- ")}`,
    );
  }
}

/** Everything the run reads before it takes the lock: no service disruption, no backup changes. */
function preflight({ config }) {
  ops.requireFile(config.composeFile, "Compose file");
  ops.requireFile(config.envFile, "Environment file");
  const wranglerPath = path.join(config.repoRoot, "wrangler.jsonc");
  ops.requireFile(wranglerPath, "wrangler.jsonc");
  ops.assertDockerAvailable();

  const { rendered, projectName } = ops.renderCompose(config);
  const workerLayout = ops.readWorkerConfig(wranglerPath);
  warnIfRestoreWouldRefuse({ config, rendered, projectName });
  const { container: workerdContainer, dataMount } = findWorkerd(projectName);
  ops.assertBackupDestinationSeparate({
    backupDir: config.backupDir,
    dataMount,
    logger,
  });

  const configEntries = ops.buildConfigCapturePlan({ config, rendered });
  const imageMetadata = ops.collectImageMetadata({ config, rendered, logger });
  const volumesInfo = ops.deploymentVolumesInfo({ rendered, dataMount, projectName });
  const deployment = {
    projectName,
    composeFile: configEntries.find((entry) => entry.name === "compose").originalPath,
    envFile: configEntries.find((entry) => entry.name === "env").originalPath,
    services: Object.keys(rendered.services ?? {}).sort(),
    dataMount: volumesInfo.dataMount,
    excludedVolumes: volumesInfo.excludedVolumes,
    composeEnv: ops.collectComposeEnv(),
  };
  return { rendered, projectName, workerLayout, workerdContainer, dataMount, configEntries, imageMetadata, volumesInfo, deployment };
}

/**
 * Takes the local snapshot: stop workerd, copy /data, restart, write the
 * manifest, commit the nightly, promote it to a weekly on the promotion
 * weekday, and prune local snapshots to the retention counts. The caller holds
 * the lock. Returns the committed snapshot or throws a BackupFailure.
 *
 * When `signal` aborts while this runs, `onInterrupted` gets the signal name
 * after workerd is restarted and partial staging is removed; it records the
 * run, releases the lock, and ends the process.
 */
async function runBackup({ config, plan, promotionWeekday, context, signal, onInterrupted }) {
  const { rendered, projectName, workerLayout, workerdContainer, configEntries, imageMetadata, volumesInfo, deployment } = context;
  const workerdWasRunning = workerdContainer.state.running;
  const graceSeconds = ops.graceSecondsFromRendered(rendered);
  let nightlyStaging = null;
  let weeklyStaging = null;
  let restartConfirmed = false;
  let failure = null;
  let maintenanceWindowMs = 0;
  let stopInfo = { exitCode: 0, durationMs: 0, graceSeconds };
  let committed = null;

  if (signal.aborted) {
    throw new BackupFailure("interrupted", `Stopped by ${signal.reason} before the backup began; nothing was stopped or copied.`);
  }
  const emergency = () => {
    logger.warn(`Stopping on ${signal.reason}; restarting workerd if this run stopped it and removing partial staging.`);
    try {
      if (workerdWasRunning && !restartConfirmed) {
        ops.startWorkerdContainer({
          projectName,
          containerId: workerdContainer.id,
          config,
          logger,
        });
        restartConfirmed = true;
      }
    } catch (error) {
      logger.error(`Could not restart workerd after ${signal.reason}: ${ops.formatError(error)}`);
    }
    for (const staging of [nightlyStaging, weeklyStaging]) {
      try {
        if (staging !== null && fs.existsSync(staging)) {
          fs.rmSync(staging, { recursive: true, force: true });
        }
      } catch {
        // Emergency cleanup is best-effort.
      }
    }
    onInterrupted(signal.reason);
  };
  signal.addEventListener("abort", emergency, { once: true });

  try {
    ops.cleanupStaleArtifacts({ backupDir: config.backupDir, logger });

    nightlyStaging = ops.createStagingDir(config.backupDir, plan.nightlyId);
    const dataDir = path.join(nightlyStaging, DATA_DIR_NAME);
    const configSnapshot = ops.writeConfigSnapshot({
      stagingDir: nightlyStaging,
      entries: configEntries,
      rendered,
    });

    // ---- Quiesce, copy the whole data directory, and restart ---------------
    const maintenanceStartedAt = Date.now();
    if (workerdWasRunning) {
      try {
        stopInfo = ops.stopContainerGracefully({
          containerId: workerdContainer.id,
          graceSeconds,
          config,
          projectName,
          logger,
        });
      } catch (error) {
        throw new BackupFailure("stop_failed", ops.formatError(error), { cause: error });
      }
    } else {
      const priorExitCode = workerdContainer.state.exitCode;
      if (typeof priorExitCode === "number" && priorExitCode !== 0) {
        throw new BackupFailure(
          "stop_failed",
          `workerd is not running and its previous exit code was ${priorExitCode}, which suggests it did not stop gracefully. ` +
            "Start the service, confirm health, and rerun the backup so it can be stopped gracefully; no snapshot was created and prior snapshots are untouched.",
        );
      }
      logger.info(
        "workerd was already stopped; copying the quiescent data directory and leaving the service stopped.",
      );
      stopInfo = { exitCode: 0, durationMs: 0, graceSeconds };
    }

    let copyError = null;
    try {
      ops.copyDataFromContainer({
        containerId: workerdContainer.id,
        destination: dataDir,
        timeoutMs: config.copyTimeoutMs,
      });
    } catch (error) {
      copyError = error;
    }

    // Restart workerd immediately after the copy attempt, in every path.
    if (workerdWasRunning) {
      try {
        ops.startWorkerdContainer({
          projectName,
          containerId: workerdContainer.id,
          config,
          logger,
        });
        restartConfirmed = true;
        if (config.healthUrl !== null) {
          await ops.waitForHealth({
            url: config.healthUrl,
            caPath: config.healthCaPath,
            timeoutMs: config.healthTimeoutMs,
            logger,
          });
        } else {
          await ops.waitForContainerRunning({
            containerId: workerdContainer.id,
            timeoutMs: 15_000,
          });
        }
      } catch (restartError) {
        if (copyError !== null) {
          throw new Error(
            `${ops.formatError(copyError)}; additionally, workerd failed to restart: ${ops.formatError(restartError)}`,
          );
        }
        throw new Error(
          `Data was copied from stopped workerd, but workerd failed to restart: ${ops.formatError(restartError)}`,
        );
      }
    }
    maintenanceWindowMs = Date.now() - maintenanceStartedAt;
    if (copyError !== null) {
      throw copyError;
    }
    if (workerdWasRunning) {
      logger.info(`workerd maintenance window: ${maintenanceWindowMs}ms (stop, data copy, restart)`);
    }

    // ---- Validate the copied data and build the manifest --------------------
    const dataManifest = ops.collectDataManifest(dataDir);
    const dataStats = ops.assertDataSnapshotValid({ dataManifest, workerLayout });
    logger.info(
      `Copied ${dataManifest.fileCount} data files (${dataManifest.totalBytes} bytes; ${dataStats.sqliteFiles} SQLite, ${dataStats.r2Files} local R2 files) with no SQLite WAL/SHM remaining`,
    );

    const createdAt = new Date().toISOString();
    const manifest = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      complete: true,
      kind: "nightly",
      id: plan.nightlyId,
      backupDate: plan.date,
      weekday: plan.weekday,
      week: plan.week,
      createdAt,
      promotedFrom: null,
      promotedAt: null,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      deployment,
      worker: workerLayout,
      image: imageMetadata,
      quiescence: {
        workerdWasRunning,
        workerdStopped: true,
        stopExitCode: stopInfo.exitCode,
        stopDurationMs: stopInfo.durationMs,
        maintenanceWindowMs,
        sqliteWalFiles: dataManifest.walFiles,
        sqliteShmFiles: dataManifest.shmFiles,
      },
      data: {
        path: DATA_DIR_NAME,
        topLevel: dataManifest.topLevel,
        fileCount: dataManifest.fileCount,
        totalBytes: dataManifest.totalBytes,
        files: dataManifest.files,
      },
      config: {
        files: configSnapshot.files,
        renderedCompose: configSnapshot.renderedCompose,
        excludedVolumes: volumesInfo.excludedVolumes.map((volume) => volume.name),
      },
      retention: {
        keepNightly: config.keepNightly,
        keepWeekly: config.keepWeekly,
        weeklyPromotionWeekday: promotionWeekday,
      },
    };
    const validation = validateManifest(manifest, { kind: "nightly", id: plan.nightlyId });
    if (!validation.ok) {
      throw new Error(
        `Internal error: generated snapshot manifest is invalid:\n- ${validation.problems.join("\n- ")}`,
      );
    }
    ops.writeJsonFile(path.join(nightlyStaging, MANIFEST_FILE_NAME), manifest, 0o600);

    // ---- Commit nightly atomically -----------------------------------------
    const nightlyFinal = path.join(
      config.backupDir,
      snapshotRelativePath("nightly", plan.nightlyId),
    );
    try {
      ops.commitSnapshotDirectory({
        stagingDir: nightlyStaging,
        finalDir: nightlyFinal,
        backupDir: config.backupDir,
        logger,
      });
    } catch (error) {
      throw new BackupFailure("commit_failed", ops.formatError(error), { cause: error });
    }
    nightlyStaging = null;
    committed = { dir: nightlyFinal, manifest, mode: "quiesced", weeklyId: null, maintenanceWindowMs, afterCommitFailure: null };
    logger.info(
      `Committed nightly snapshot ${plan.nightlyId} at ${nightlyFinal} ` +
        `(${manifest.data.fileCount} data files, ${manifest.data.totalBytes} bytes; ` +
        `workerd ${manifest.image.pinned.workerd}, caddy ${manifest.image.pinned.caddy}, ` +
        `image ${manifest.image.app.id})`,
    );

    // The nightly is committed: a failure from here on is recorded, but the
    // snapshot is complete, so the uploads still run.
    try {
      // ---- Weekly promotion (Sunday -> weekly-YYYY-Www) ----------------------
      if (plan.promoted) {
        const weeklyId = plan.weeklyId;
        if (weeklyId === null) {
          throw new Error(`Internal error: promotional nightly ${plan.nightlyId} has no weekly id.`);
        }
        weeklyStaging = ops.createStagingDir(config.backupDir, weeklyId);
        const cloneStats = ops.cloneSnapshotTree(committed.dir, weeklyStaging, {
          skip: new Set([MANIFEST_FILE_NAME]),
        });
        const weeklyManifest = promoteManifestToWeekly(committed.manifest, {
          promotedAt: new Date().toISOString(),
        });
        ops.writeJsonFile(path.join(weeklyStaging, MANIFEST_FILE_NAME), weeklyManifest, 0o600);
        const weeklyFinal = path.join(config.backupDir, snapshotRelativePath("weekly", weeklyId));
        ops.commitSnapshotDirectory({
          stagingDir: weeklyStaging,
          finalDir: weeklyFinal,
          backupDir: config.backupDir,
          logger,
        });
        weeklyStaging = null;
        committed.weeklyId = weeklyId;
        logger.info(
          `Promoted ${weeklyId} from ${plan.nightlyId} at ${weeklyFinal} ` +
            `(${cloneStats.linked} hard-linked, ${cloneStats.copied} copied files)`,
        );
      }

      // ---- Local retention, before any upload: the new snapshots are protected
      pruneLocal({ config, plan, snapshot: committed });
    } catch (error) {
      committed.afterCommitFailure = new BackupFailure(localFailureCode(error, { committed: true }), ops.formatError(error), { cause: error });
      logger.error(`${plan.nightlyId} is committed, but a later local step failed: ${ops.formatError(error)}. Prior snapshots were not pruned.`);
    }
  } catch (error) {
    failure = error;
  } finally {
    signal.removeEventListener("abort", emergency);
    // Restart workerd in every path if this run stopped it and has not yet
    // brought it back (for example a throw between stop and restart).
    if (workerdWasRunning && !restartConfirmed) {
      try {
        ops.startWorkerdContainer({
          projectName,
          containerId: workerdContainer.id,
          config,
          logger,
        });
        restartConfirmed = true;
        logger.warn("workerd was restarted after the backup failure.");
      } catch (restartError) {
        const message = `workerd could not be restarted after the backup failure: ${ops.formatError(restartError)}`;
        if (failure !== null) {
          logger.error(`${message} (original failure: ${ops.formatError(failure)})`);
        } else {
          failure = new Error(message);
        }
      }
    }
    for (const staging of [nightlyStaging, weeklyStaging]) {
      if (staging !== null && fs.existsSync(staging)) {
        try {
          fs.rmSync(staging, { recursive: true, force: true });
        } catch (error) {
          logger.warn(
            `Could not remove partial staging directory ${staging}: ${ops.formatError(error)}; it will be cleaned up on the next run.`,
          );
        }
      }
    }
  }
  if (failure !== null) {
    if (committed !== null) {
      logger.error(
        `A prior step failed after committing ${plan.nightlyId}; the committed snapshot is complete and prior snapshots were not pruned.`,
      );
    }
    throw failure instanceof BackupFailure
      ? failure
      : new BackupFailure(localFailureCode(failure, { committed: committed !== null }), ops.formatError(failure), { cause: failure });
  }
  return committed;
}

/** Prunes local snapshots to the retention counts; the run's own snapshots are protected. */
function pruneLocal({ config, plan, snapshot }) {
  const discovery = ops.discoverSnapshots({ backupDir: config.backupDir, logger });
  for (const invalid of discovery.invalid) {
    logger.warn(
      `Ignoring unrecognized or invalid snapshot directory ${invalid.dir}: ${invalid.problems.join("; ")}`,
    );
  }
  const retentionPlan = planRetention({
    nightly: discovery.snapshots.filter((entry) => entry.kind === "nightly").map((entry) => entry.id),
    weekly: discovery.snapshots.filter((entry) => entry.kind === "weekly").map((entry) => entry.id),
    keepNightly: config.keepNightly,
    keepWeekly: config.keepWeekly,
    protect: [plan.nightlyId, ...(snapshot.weeklyId === null ? [] : [snapshot.weeklyId])],
  });
  const pruned = ops.pruneSnapshots({
    backupDir: config.backupDir,
    plan: retentionPlan,
    logger,
  });
  logger.info(
    `Backup complete: committed ${plan.nightlyId}${snapshot.weeklyId === null ? "" : ` + ${snapshot.weeklyId}`}; ` +
      `workerd outage ${snapshot.maintenanceWindowMs}ms; retention keeps ${retentionPlan.keepNightly.length} nightly and ${retentionPlan.keepWeekly.length} weekly snapshot(s)` +
      `${pruned.length > 0 ? `; pruned ${pruned.join(", ")}` : "; nothing pruned"}.`,
  );
}

/**
 * One backup run: preflight, then under the lock the destination settings,
 * the local snapshot, the uploads, and status.json. Throws on any failure;
 * returns the signal that stopped the run, or null.
 */
async function backupRun({ config, plan, promotionWeekday, settingsProblems }) {
  logger.info(
    `Starting quiesced backup ${plan.nightlyId} (backup date ${plan.date}, ${weekdayName(plan.weekday)})` +
      `${plan.promoted ? `; weekly promotion ${plan.weeklyId}` : ""}`,
  );
  const context = preflight({ config });
  ops.ensureDirectory(config.backupDir, 0o700);
  ops.tightenBackupDirPermissions(config.backupDir, logger);

  const { value: { attempts, afterCommitFailure }, interruptedBy } = await withBackupLock(
    { backupDir: config.backupDir, purpose: `backup ${plan.nightlyId}`, logger },
    async ({ lock, signal }) => {
      const startedAt = Date.now();
      const loaded = loadDestinationSettings({ config, dataMount: context.dataMount });
      const problems = [...settingsProblems, ...(loaded.ok ? [] : loaded.problems)];
      if (problems.length > 0) {
        // The settings are unusable, so keep whatever the last status said about each destination.
        recordStatus({
          lock,
          backupDir: config.backupDir,
          configuredIds: previouslyConfiguredIds(config.backupDir),
          local: { outcome: "failed", failureCode: "config_invalid", durationMs: null },
          attempts: [],
          logger,
        });
        throw new BackupFailure("config_invalid", `Backup destination settings are invalid; nothing was stopped or copied:\n- ${problems.join("\n- ")}`);
      }
      const { settings } = loaded;
      const configuredIds = settings.destinations.map((destination) => destination.id);
      const recordLocalFailure = (failureCode) =>
        recordStatus({ lock, backupDir: config.backupDir, configuredIds, local: { outcome: "failed", failureCode, durationMs: Date.now() - startedAt }, attempts: [], logger });

      let snapshot;
      try {
        snapshot = await runBackup({
          config,
          plan,
          promotionWeekday,
          context,
          signal,
          onInterrupted: (signalName) => {
            recordLocalFailure("interrupted");
            lock.release();
            logger.error(`Stopped by ${signalName}; no snapshot was committed by this run. The lock is released.`);
            process.exit(signalExitCode(signalName));
          },
        });
      } catch (error) {
        const failure = error instanceof BackupFailure ? error : new BackupFailure(localFailureCode(error, { committed: false }), ops.formatError(error), { cause: error });
        recordLocalFailure(failure.failureCode);
        throw failure;
      }
      const local = snapshot.afterCommitFailure === null
        ? {
            outcome: "ok",
            snapshotId: plan.nightlyId,
            bytes: snapshot.manifest.data.totalBytes,
            durationMs: Date.now() - startedAt,
            mode: snapshot.mode,
            outageMs: snapshot.maintenanceWindowMs,
          }
        : { outcome: "failed", failureCode: snapshot.afterCommitFailure.failureCode, durationMs: Date.now() - startedAt };
      const attempts = await uploadAndRecord({
        lock,
        signal,
        settings,
        backupDir: config.backupDir,
        snapshot,
        local,
        projectName: context.projectName,
        weekday: plan.weekday,
        logger,
      });
      return { attempts, afterCommitFailure: snapshot.afterCommitFailure };
    },
  );

  if (interruptedBy !== null) {
    logger.error(`Stopped by ${interruptedBy} during the uploads; the local snapshot ${plan.nightlyId} is committed and status.json records the run. The lock is released.`);
    return interruptedBy;
  }
  const problems = [];
  if (afterCommitFailure !== null) {
    problems.push(`a local step after the commit failed (${afterCommitFailure.failureCode}): ${afterCommitFailure.message}`);
  }
  const failedDestinations = attempts.filter((attempt) => attempt.outcome === "failed");
  if (failedDestinations.length > 0) {
    problems.push(
      `${failedDestinations.length} of ${attempts.length} destination(s) failed: ` +
        `${failedDestinations.map((attempt) => `${attempt.id} (${attempt.failureCode})`).join(", ")}`,
    );
  }
  if (problems.length > 0) {
    throw new Error(`The local snapshot ${plan.nightlyId} is committed, but ${problems.join("; and ")}.`);
  }
  return null;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  const config = ops.resolveOpsConfig({ defaultRepoRoot: REPO_ROOT });
  if (options.date !== undefined) {
    config.backupDateOverride = options.date;
  }
  const promotionWeekday = parsePromotionWeekday(config.promotionWeekdayRaw);
  const plan = planBackup({
    backupDate: config.backupDateOverride ?? undefined,
    promotionWeekday,
  });
  // Parsed first, so every failure from here on can still send the /fail ping.
  const ping = parsePingUrl(process.env.CONFAB_BACKUP_PING_URL);
  let outcome = "failed";
  try {
    const interruptedBy = await backupRun({ config, plan, promotionWeekday, settingsProblems: ping.ok ? [] : [ping.problem] });
    if (interruptedBy !== null) {
      process.exitCode = signalExitCode(interruptedBy);
    } else {
      outcome = "ok";
    }
  } finally {
    if (ping.ok && ping.url !== null) {
      await sendPing(ping.url, outcome, logger);
    }
  }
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
