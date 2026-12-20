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
//   6. With CONFAB_DESTINATIONS set, uploads the committed snapshot, encrypted
//      by restic, to each destination, verifies it, and applies that
//      destination's retention (docs/deployment.md, "Backup destinations").
//      A destination failure never uncommits the local snapshot and never
//      stops the other destinations; the run exits non-zero.
//   7. Writes <CONFAB_BACKUP_DIR>/status.json and, when configured, pings
//      CONFAB_BACKUP_PING_URL.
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
//   CONFAB_DESTINATION_TIMEOUT_SECONDS, CONFAB_BACKUP_PING_URL  (env/backup.env.example)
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
import {
  STATUS_FILE_NAME,
  buildStatus,
  parseDestinations,
  parseStatus,
  pingUrlFor,
} from "./lib/destinations.mjs";
import * as ops from "./lib/ops.mjs";
import { loadSecrets, uploadToDestination } from "./lib/restic.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const logger = ops.createLogger("backup");
const TOOL_NAME = "confab-backup";
const TOOL_VERSION = "1";
const DEFAULT_DESTINATION_TIMEOUT_SECONDS = 3600;
const PING_TIMEOUT_MS = 10_000;

/** Parses the destination settings and checks their secret files; throws one error listing every problem. */
function loadDestinations({ config, dataMount }) {
  const parsed = parseDestinations(process.env, {
    forbiddenRoots: [config.backupDir, config.repoRoot, dataMount.hostPath],
    defaultResticImage: ops.PINNED_IMAGES.restic,
  });
  const problems = [...parsed.problems];
  const timeoutRaw = process.env.CONFAB_DESTINATION_TIMEOUT_SECONDS;
  const timeoutSeconds = timeoutRaw === undefined || timeoutRaw.trim() === "" ? DEFAULT_DESTINATION_TIMEOUT_SECONDS : Number(timeoutRaw.trim());
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 60) {
    problems.push("CONFAB_DESTINATION_TIMEOUT_SECONDS must be a whole number of at least 60");
  }
  const secrets = new Map();
  if (problems.length === 0) {
    for (const destination of parsed.destinations) {
      const loaded = loadSecrets(destination);
      problems.push(...loaded.problems);
      secrets.set(destination.id, loaded.credentials);
    }
  }
  if (problems.length > 0) {
    const error = new Error(`Backup destination settings are invalid; nothing was stopped or copied:\n- ${problems.join("\n- ")}`);
    error.failureCode = "config_invalid";
    throw error;
  }
  return {
    destinations: parsed.destinations,
    secrets,
    image: parsed.resticImage,
    pingUrl: parsed.pingUrl,
    timeoutMs: timeoutSeconds * 1000,
  };
}

function readPreviousStatus(backupDir) {
  try {
    return parseStatus(fs.readFileSync(path.join(backupDir, STATUS_FILE_NAME), "utf8"));
  } catch {
    return null;
  }
}

/** Writes status.json and sends the optional ping. Neither can fail the backup. */
async function reportRun({ backupDir, configuredIds, pingUrl, local, attempts }) {
  const now = new Date().toISOString();
  try {
    const status = buildStatus({
      previous: readPreviousStatus(backupDir),
      now,
      local,
      attempts,
      configuredIds,
    });
    ops.writeJsonFile(path.join(backupDir, STATUS_FILE_NAME), status, 0o600);
  } catch (error) {
    logger.warn(`Could not write ${STATUS_FILE_NAME}: ${ops.formatError(error)}`);
  }
  if (pingUrl !== null && pingUrl !== undefined) {
    const outcome = local.outcome === "ok" && attempts.every((attempt) => attempt.outcome === "ok") ? "ok" : "failed";
    try {
      await ops.fetchUrl(pingUrlFor(pingUrl, outcome), { timeoutMs: PING_TIMEOUT_MS });
    } catch {
      logger.warn("The ping URL could not be reached; the URL is a secret and is not shown.");
    }
  }
}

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
  CONFAB_DESTINATION_TIMEOUT_SECONDS  Time allowed per restic step (default 3600)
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

async function runBackup({ config, plan, promotionWeekday }) {
  logger.info(
    `Starting quiesced backup ${plan.nightlyId} (backup date ${plan.date}, ${weekdayName(plan.weekday)})` +
      `${plan.promoted ? `; weekly promotion ${plan.weeklyId}` : ""}`,
  );

  // ---- Preflight (no service disruption, no backup changes) ----------------
  ops.requireFile(config.composeFile, "Compose file");
  ops.requireFile(config.envFile, "Environment file");
  const wranglerPath = path.join(config.repoRoot, "wrangler.jsonc");
  ops.requireFile(wranglerPath, "wrangler.jsonc");
  ops.assertDockerAvailable();

  const renderedResult = ops.renderCompose(config);
  const { rendered, projectName } = renderedResult;
  const workerLayout = ops.readWorkerConfig(wranglerPath);
  warnIfRestoreWouldRefuse({ config, rendered, projectName });

  const workerdContainer = ops.findServiceContainer(projectName, "workerd");
  if (workerdContainer === null) {
    throw new Error(
      `No workerd container found for Compose project ${JSON.stringify(projectName)}. Start the production stack (docker compose up -d) before running a backup.`,
    );
  }
  const dataMount = ops.containerDataMount(workerdContainer.info);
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

  // ---- Backup directory and lock -------------------------------------------
  ops.ensureDirectory(config.backupDir, 0o700);
  ops.tightenBackupDirPermissions(config.backupDir, logger);
  let destinationSettings;
  try {
    destinationSettings = loadDestinations({ config, dataMount });
  } catch (error) {
    // The settings are unusable, so keep whatever the last status said about each destination.
    await reportRun({
      backupDir: config.backupDir,
      configuredIds: Object.keys(readPreviousStatus(config.backupDir)?.destinations ?? {}),
      pingUrl: null,
      local: { outcome: "failed", failureCode: "config_invalid" },
      attempts: [],
    });
    throw error;
  }
  const lock = ops.acquireLock({
    backupDir: config.backupDir,
    purpose: `backup ${plan.nightlyId}`,
    logger,
  });

  const workerdWasRunning = workerdContainer.state.running;
  const graceSeconds = ops.graceSecondsFromRendered(rendered);
  let nightlyStaging = null;
  let weeklyStaging = null;
  let restartConfirmed = false;
  let failure = null;
  let outcome = null;
  let signalHandler = null;
  let maintenanceWindowMs = 0;
  let stopInfo = { exitCode: 0, durationMs: 0, graceSeconds };
  let committedNightlyId = null;
  let stage = "stop";
  const runStartedAt = Date.now();
  let manifestForReport = null;
  const attempts = [];

  try {
    ops.cleanupStaleArtifacts({ backupDir: config.backupDir, logger });

    nightlyStaging = ops.createStagingDir(config.backupDir, plan.nightlyId);
    const dataDir = path.join(nightlyStaging, DATA_DIR_NAME);
    const configSnapshot = ops.writeConfigSnapshot({
      stagingDir: nightlyStaging,
      entries: configEntries,
      rendered,
    });

    // If the operator interrupts the backup while workerd is stopped, restart
    // it, remove partial staging, release the lock, and exit non-zero.
    if (workerdWasRunning) {
      signalHandler = (signal) => {
        logger.warn(`Received ${signal} during backup; restarting workerd and cleaning up.`);
        try {
          if (!restartConfirmed) {
            ops.startWorkerdContainer({
              projectName,
              containerId: workerdContainer.id,
              config,
              logger,
            });
            restartConfirmed = true;
          }
        } catch (error) {
          logger.error(`Could not restart workerd after ${signal}: ${ops.formatError(error)}`);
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
        lock.release();
        process.exit(130);
      };
      process.once("SIGINT", signalHandler);
      process.once("SIGTERM", signalHandler);
    }

    // ---- Quiesce, copy the whole data directory, and restart ---------------
    const maintenanceStartedAt = Date.now();
    if (workerdWasRunning) {
      stopInfo = ops.stopContainerGracefully({
        containerId: workerdContainer.id,
        graceSeconds,
        config,
        projectName,
        logger,
      });
    } else {
      const priorExitCode = workerdContainer.state.exitCode;
      if (typeof priorExitCode === "number" && priorExitCode !== 0) {
        throw new Error(
          `workerd is not running and its previous exit code was ${priorExitCode}, which suggests it did not stop gracefully. ` +
            "Start the service, confirm health, and rerun the backup so it can be stopped gracefully; no snapshot was created and prior snapshots are untouched.",
        );
      }
      logger.info(
        "workerd was already stopped; copying the quiescent data directory and leaving the service stopped.",
      );
      stopInfo = { exitCode: 0, durationMs: 0, graceSeconds };
    }

    stage = "copy";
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
    stage = "commit";
    const nightlyFinal = path.join(
      config.backupDir,
      snapshotRelativePath("nightly", plan.nightlyId),
    );
    ops.commitSnapshotDirectory({
      stagingDir: nightlyStaging,
      finalDir: nightlyFinal,
      backupDir: config.backupDir,
      logger,
    });
    nightlyStaging = null;
    committedNightlyId = plan.nightlyId;
    logger.info(
      `Committed nightly snapshot ${plan.nightlyId} at ${nightlyFinal} ` +
        `(${manifest.data.fileCount} data files, ${manifest.data.totalBytes} bytes; ` +
        `workerd ${manifest.image.pinned.workerd}, caddy ${manifest.image.pinned.caddy}, ` +
        `image ${manifest.image.app.id})`,
    );

    // ---- Weekly promotion (Sunday -> weekly-YYYY-Www) ----------------------
    let weeklyId = null;
    if (plan.promoted) {
      weeklyId = plan.weeklyId;
      if (weeklyId === null) {
        throw new Error(`Internal error: promotional nightly ${plan.nightlyId} has no weekly id.`);
      }
      weeklyStaging = ops.createStagingDir(config.backupDir, weeklyId);
      const cloneStats = ops.cloneSnapshotTree(nightlyFinal, weeklyStaging, {
        skip: new Set([MANIFEST_FILE_NAME]),
      });
      const weeklyManifest = promoteManifestToWeekly(manifest, {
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
      logger.info(
        `Promoted ${weeklyId} from ${plan.nightlyId} at ${weeklyFinal} ` +
          `(${cloneStats.linked} hard-linked, ${cloneStats.copied} copied files)`,
      );
    }

    // ---- Upload to each destination (the local snapshot stays committed) ----
    manifestForReport = manifest;
    const manifestSize = fs.statSync(path.join(nightlyFinal, MANIFEST_FILE_NAME)).size;
    for (const destination of destinationSettings.destinations) {
      attempts.push(
        uploadToDestination({
          destination,
          credentials: destinationSettings.secrets.get(destination.id) ?? null,
          image: destinationSettings.image,
          backupDir: config.backupDir,
          snapshotDir: nightlyFinal,
          manifest,
          manifestSize,
          projectName,
          weekday: plan.weekday,
          timeoutMs: destinationSettings.timeoutMs,
          logger,
        }),
      );
    }

    // ---- Retention pruning (only after the new snapshot is committed) ------
    const discovery = ops.discoverSnapshots({ backupDir: config.backupDir, logger });
    for (const invalid of discovery.invalid) {
      logger.warn(
        `Ignoring unrecognized or invalid snapshot directory ${invalid.dir}: ${invalid.problems.join("; ")}`,
      );
    }
    const retentionPlan = planRetention({
      nightly: discovery.snapshots.filter((snapshot) => snapshot.kind === "nightly").map((snapshot) => snapshot.id),
      weekly: discovery.snapshots.filter((snapshot) => snapshot.kind === "weekly").map((snapshot) => snapshot.id),
      keepNightly: config.keepNightly,
      keepWeekly: config.keepWeekly,
      protect: [plan.nightlyId, ...(weeklyId === null ? [] : [weeklyId])],
    });
    const pruned = ops.pruneSnapshots({
      backupDir: config.backupDir,
      plan: retentionPlan,
      logger,
    });
    outcome = {
      nightlyId: plan.nightlyId,
      weeklyId,
      dir: nightlyFinal,
      pruned,
      keptNightly: retentionPlan.keepNightly,
      keptWeekly: retentionPlan.keepWeekly,
    };
    logger.info(
      `Backup complete: committed ${plan.nightlyId}${weeklyId === null ? "" : ` + ${weeklyId}`}; ` +
        `workerd outage ${maintenanceWindowMs}ms; retention keeps ${retentionPlan.keepNightly.length} nightly and ${retentionPlan.keepWeekly.length} weekly snapshot(s)` +
        `${pruned.length > 0 ? `; pruned ${pruned.join(", ")}` : "; nothing pruned"}.`,
    );
  } catch (error) {
    failure = error;
  } finally {
    if (signalHandler !== null) {
      process.off("SIGINT", signalHandler);
      process.off("SIGTERM", signalHandler);
    }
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
    lock.release();
  }

  const localOutcome =
    failure === null
      ? {
          outcome: "ok",
          snapshotId: plan.nightlyId,
          bytes: manifestForReport?.data.totalBytes ?? null,
          durationMs: Date.now() - runStartedAt,
          mode: "quiesced",
          outageMs: maintenanceWindowMs,
        }
      : {
          outcome: "failed",
          failureCode: failure.failureCode ?? { stop: "stop_failed", copy: "copy_failed", commit: "commit_failed" }[stage] ?? "unknown",
          durationMs: Date.now() - runStartedAt,
        };
  await reportRun({
    backupDir: config.backupDir,
    configuredIds: destinationSettings.destinations.map((destination) => destination.id),
    pingUrl: destinationSettings.pingUrl,
    local: localOutcome,
    attempts,
  });

  if (failure !== null) {
    if (committedNightlyId !== null) {
      logger.error(
        `A prior step failed after committing ${committedNightlyId}; the committed snapshot is complete and prior snapshots were not pruned.`,
      );
    }
    throw failure;
  }
  const failedDestinations = attempts.filter((attempt) => attempt.outcome === "failed");
  if (failedDestinations.length > 0) {
    throw new Error(
      `The local snapshot ${plan.nightlyId} is committed, but ${failedDestinations.length} of ${attempts.length} destination(s) failed: ` +
        `${failedDestinations.map((attempt) => `${attempt.id} (${attempt.failureCode})`).join(", ")}.`,
    );
  }
  return outcome;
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
  await runBackup({ config, plan, promotionWeekday });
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
