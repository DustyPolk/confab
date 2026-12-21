#!/usr/bin/env node
// Host-side backup for the self-hosted Confab production stack: an online
// snapshot read beside the running workerd by a helper container
// (scripts/lib/online-snapshot.mjs), or, when that is not wanted or not
// possible, the stop-and-copy method in steps 1 to 3.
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
//      Each destination has one time budget. A destination failure, or a
//      wrong destination setting, secret file, or ping URL, never stops the
//      local snapshot, never uncommits it, and never stops the other
//      destinations; the run exits non-zero after the snapshot.
//   7. Writes <CONFAB_BACKUP_DIR>/status.json under the lock and, when
//      configured, posts it to the Workspace for Admins
//      (CONFAB_BACKUP_STATUS_TOKEN_FILE) and pings CONFAB_BACKUP_PING_URL.
//
// SIGINT, SIGTERM, SIGHUP, or SIGQUIT stops the run at its next step. A
// blocking docker call (the stop, the copy) runs to its end first, unless the
// same signal ended it too, as systemd's stop and a dropped SSH session do.
// workerd is then restarted if this run stopped it, a running restic
// container is removed, status.json records the interruption, the lock is
// released, the /fail ping is sent, and the exit status is 128 plus the signal
// number.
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
//   CONFAB_BACKUP_STATUS_TOKEN_FILE, CONFAB_BACKUP_PING_URL  (env/backup.env.example)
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
  printable,
  promoteManifestToWeekly,
  snapshotRelativePath,
  validateManifest,
  weekdayName,
} from "./lib/backup.mjs";
import { validateSnapshotForRestore } from "./lib/compose.mjs";
import { BackupFailure, ONLINE_FAILURE_CODES, localFailureCode } from "./lib/backup-status.mjs";
import {
  findWorkerd,
  loadDestinationSettings,
  planDestinations,
  previouslyConfiguredIds,
  reportRun,
  sendPing,
  signalExitCode,
  PING_TIMEOUT_MS,
  systemdTimeouts,
  uploadAndRecord,
  withBackupLock,
} from "./lib/backup-run.mjs";
import { STATUS_POST_LIMIT_MS, postBackupStatus, statusPostTokenFile } from "./lib/status-post.mjs";
import { captureOnline, fallbackDecision, onlinePhaseLimitMs, parseOnlineSettings, planCapture } from "./lib/online-snapshot.mjs";
import { parsePingUrl, startTimeoutWarnings, stopTimeoutWarnings } from "./lib/destination-config.mjs";
import * as ops from "./lib/ops.mjs";
import { IMAGE_CHECK_LIMIT_MS } from "./lib/restic.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const logger = ops.createLogger("backup");
const TOOL_NAME = "confab-backup";
const TOOL_VERSION = "1";
/** Preflight, hashing the copy, the commit, pruning, and the ping: no timeout of their own, so a margin. */
const LOCAL_MARGIN_MS = 10 * 60_000;
/** How long the restart may take to report a running container when no health URL is set. */
const RUNNING_WAIT_MS = 15_000;

const HELP = `Host-side backup for Confab: an online snapshot while workerd serves, or stop-and-copy.

Usage:
  node scripts/backup.mjs [--date YYYY-MM-DD] [--mode online|quiesced]

Options:
  --date YYYY-MM-DD   Override the backup calendar date (also CONFAB_BACKUP_DATE)
  --mode online|quiesced  Capture method (also CONFAB_BACKUP_MODE; default online, which falls back to quiesced)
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
  CONFAB_BACKUP_STATUS_TOKEN_FILE   Optional token file; posts status.json to the Workspace for Admins
  CONFAB_BACKUP_PING_URL            Optional URL pinged on success, <URL>/fail on failure

By default the backup reads an online snapshot of /data (SQLite and the stored
files it references) from a helper container while workerd keeps serving. When
that is not possible it falls back, unless CONFAB_BACKUP_ONLINE_FALLBACK=fail,
to stopping workerd briefly, copying the whole /data directory, and restarting
workerd in every path. Either way it captures the deployment configuration and
pinned image metadata, and prunes to 7 nightly + 4 weekly snapshots. Snapshots
live under:
  <backup-dir>/nightly/nightly-YYYY-MM-DD/
  <backup-dir>/weekly/weekly-YYYY-Www/
`;

function parseArgs(argv) {
  const options = { help: false, date: undefined, mode: null };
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
    } else if (arg === "--mode") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("--mode requires online or quiesced.");
      }
      options.mode = value;
      index += 1;
    } else if (arg.startsWith("--mode=")) {
      options.mode = arg.slice("--mode=".length);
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
 * Lets the signal handlers run. The stop, the copy, and the restart block the
 * event loop, so a signal that arrives during one is handled only at the next
 * turn of the loop; this is that turn.
 */
function yieldToSignals() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Waits until a restarted workerd answers its health URL, or stays running when there is none. */
async function confirmWorkerdUp({ config, containerId }) {
  if (config.healthUrl !== null) {
    await ops.waitForHealth({ url: config.healthUrl, caPath: config.healthCaPath, timeoutMs: config.healthTimeoutMs, logger });
  } else {
    await ops.waitForContainerRunning({ containerId, timeoutMs: RUNNING_WAIT_MS });
  }
}

/**
 * Tries the online snapshot into `dataDir`. Returns `{ captured }` when it was
 * taken, or `{ code, message }` when it was not: a `code` from
 * ONLINE_FAILURE_CODES, or `code: null` when the method was simply not wanted
 * (workerd is not running). Never throws for an online failure.
 */
async function tryOnline({ config, context, settings, workerLayout, workerdContainer, dataDir, signal, logger }) {
  const chownImage = config.helperImageOverride ?? ops.PINNED_IMAGES.caddy;
  let restoreState = "unknown";
  if (workerdContainer.state.running) {
    try {
      restoreState = ops.readRestoreState({ dataMount: context.dataMount, helperImage: chownImage });
    } catch (error) {
      return { code: "online_impossible", message: `The restore state of /data could not be read: ${ops.formatError(error)}` };
    }
  }
  const decision = planCapture({ mode: settings.mode, workerdRunning: workerdContainer.state.running, restoreState });
  if (!decision.online) {
    return { code: decision.code, message: decision.reason };
  }
  try {
    return {
      captured: await captureOnline({
        chownImage,
        settings,
        workerLayout,
        workerdContainerId: workerdContainer.id,
        dataMount: context.dataMount,
        dataDir,
        signal,
        logger,
      }),
    };
  } catch (error) {
    if (error instanceof BackupFailure && ONLINE_FAILURE_CODES.includes(error.failureCode)) {
      return { code: error.failureCode, message: error.message };
    }
    return { code: "online_impossible", message: ops.formatError(error) };
  }
}

/**
 * Takes the local snapshot: stop workerd, copy /data, restart, write the
 * manifest, commit the nightly, promote it to a weekly on the promotion
 * weekday, and prune local snapshots to the retention counts. The caller holds
 * the lock. Returns the committed snapshot or throws a BackupFailure.
 *
 * `signal` is checked between the steps. Once it has aborted, the run stops
 * before the next step, restarts workerd if this run stopped it, removes
 * partial staging, and throws a BackupFailure with code interrupted. A
 * failure while it is aborted (a stop or copy client killed by the same
 * signal) is recorded as interrupted too.
 */
async function runBackup({ config, plan, promotionWeekday, context, signal, online }) {
  const { rendered, projectName, workerLayout, workerdContainer, configEntries, imageMetadata, volumesInfo, deployment } = context;
  const workerdWasRunning = workerdContainer.state.running;
  const graceSeconds = ops.graceSecondsFromRendered(rendered);
  let nightlyStaging = null;
  let weeklyStaging = null;
  let restartConfirmed = false;
  // Set before the stop is asked for, because a stop that fails may still have taken workerd down. The online snapshot never sets it.
  let stopAttempted = false;
  let failure = null;
  let maintenanceWindowMs = 0;
  let stopInfo = { exitCode: 0, durationMs: 0, graceSeconds };
  let committed = null;
  let onlineFallback = null;

  const checkpoint = async (where) => {
    await yieldToSignals();
    if (signal.aborted) {
      throw new BackupFailure("interrupted", `Stopped by ${signal.reason} ${where}.`);
    }
  };

  await checkpoint("before the backup began; nothing was stopped or copied");
  try {
    ops.cleanupStaleArtifacts({ backupDir: config.backupDir, logger });

    nightlyStaging = ops.createStagingDir(config.backupDir, plan.nightlyId);
    const dataDir = path.join(nightlyStaging, DATA_DIR_NAME);
    const configSnapshot = ops.writeConfigSnapshot({
      stagingDir: nightlyStaging,
      entries: configEntries,
      rendered,
    });

    // ---- Online: read the live data from a helper, workerd keeps serving ----
    let onlineCapture = null;
    if (online.settings.mode === "online") {
      const attempt = await tryOnline({ config, context, settings: online.settings, workerLayout, workerdContainer, dataDir, signal, logger });
      if (attempt.captured !== undefined) {
        onlineCapture = attempt.captured;
      } else {
        // A signal that stopped the attempt is the interruption, not an online failure to record.
        onlineFallback = signal.aborted ? null : attempt.code;
        if (attempt.code !== null) {
          // A staging tree the helper may have left files in is removed whole, so the old method starts from an empty directory.
          fs.rmSync(dataDir, { recursive: true, force: true });
        }
        if (attempt.code !== null && fallbackDecision({ fallback: online.settings.fallback, code: attempt.code, interrupted: signal.aborted }) !== "quiesced") {
          throw signal.aborted
            ? new BackupFailure("interrupted", `Stopped by ${signal.reason} during the online snapshot; nothing was stopped or committed.`)
            : new BackupFailure(attempt.code, attempt.message);
        }
        if (attempt.code !== null) {
          logger.warn(`The online snapshot was not taken (${attempt.code}): ${attempt.message} Taking the stop-and-copy snapshot instead.`);
        } else {
          logger.info(`Using the stop-and-copy snapshot: ${attempt.message}.`);
        }
      }
    }

    if (onlineCapture === null) {
      // ---- Quiesce, copy the whole data directory, and restart ---------------
      const maintenanceStartedAt = performance.now();
      if (workerdWasRunning) {
        stopAttempted = true;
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
        await checkpoint("after workerd was stopped, before the copy");
      } else {
        const priorExitCode = workerdContainer.state.exitCode;
        if (typeof priorExitCode === "number" && priorExitCode !== 0) {
          // A restore that stopped part way leaves workerd stopped on incomplete data: starting it is not the advice then.
          const state = ops.readRestoreState({ dataMount: context.dataMount, helperImage: config.helperImageOverride ?? ops.PINNED_IMAGES.caddy });
          const { code, message } = ops.stoppedWorkerdFailure(state, context.dataMount, priorExitCode);
          throw new BackupFailure(code, message);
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
          await confirmWorkerdUp({ config, containerId: workerdContainer.id });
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
      maintenanceWindowMs = Math.round(performance.now() - maintenanceStartedAt);
      if (copyError !== null) {
        throw copyError;
      }
      const dropped = ops.dropEmptyWalFiles(dataDir, workerLayout.sqliteDir);
      if (dropped.length > 0) {
        logger.info(`Left out ${dropped.join(", ")}: an empty write-ahead log and its index, which a read-only reader such as the online snapshot helper leaves beside a database workerd had closed. They hold no data.`);
      }
      if (workerdWasRunning) {
        logger.info(`workerd maintenance window: ${maintenanceWindowMs}ms (stop, data copy, restart)`);
      }
    }
    await checkpoint("after the copy; workerd is running and nothing was committed");

    // ---- Validate the copied data and build the manifest --------------------
    // The copy loses the restore's own names first, so the manifest describes exactly what the snapshot holds.
    // An online snapshot copies only the databases, the stored files, and an empty cache/, so it holds none of those names.
    const ready = onlineCapture === null ? ops.readyCopiedDataForSnapshot(dataDir, context.dataMount) : { commit: true, pending: null };
    if (!ready.commit) {
      throw new BackupFailure("safety_copy_pending", `${ready.pending} No snapshot was created: /data is not complete.`);
    }
    // An online snapshot's tree and capture were judged inside the attempt, so a doubt about them fell back instead of failing here.
    const dataManifest = onlineCapture?.dataManifest ?? ops.collectDataManifest(dataDir);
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
      capture:
        onlineCapture !== null
          ? onlineCapture.capture
          : {
              mode: "quiesced",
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
    committed = { dir: nightlyFinal, manifest, mode: manifest.capture.mode, weeklyId: null, maintenanceWindowMs, onlineFallback, afterCommitFailure: null };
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
    // The snapshot is good, and the uploads still run, but the run fails so the unit and the /fail ping show the decision waiting.
    if (ready.pending !== null) {
      logger.warn(`${plan.nightlyId} is committed and holds /data as it is, without the interrupted restore's safety copy; the run will fail (safety_copy_pending).`);
      committed.afterCommitFailure ??= new BackupFailure("safety_copy_pending", ready.pending);
    }
  } catch (error) {
    failure = error;
  } finally {
    // Restart workerd in every path if this run stopped it and has not yet
    // brought it back: a failed or interrupted stop, a signal after the stop,
    // or a throw between stop and restart. A stop cut short may still be
    // shutting workerd down, so settleAndStartWorkerd waits for that first.
    if (stopAttempted && !restartConfirmed) {
      try {
        await ops.settleAndStartWorkerd({
          projectName,
          containerId: workerdContainer.id,
          config,
          graceSeconds,
          logger,
        });
        restartConfirmed = true;
        await confirmWorkerdUp({ config, containerId: workerdContainer.id });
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
    // A signal that also killed a docker client (systemd signals the whole
    // unit; a dropped SSH session signals the whole process group) shows up
    // here as that call's failure. Let the handler run, then name the cause.
    await yieldToSignals();
    const thrown =
      signal.aborted && committed === null && !(failure instanceof BackupFailure && failure.failureCode === "interrupted")
        ? new BackupFailure("interrupted", `Stopped by ${signal.reason}: ${ops.formatError(failure)}`, { cause: failure })
        : failure instanceof BackupFailure
          ? failure
          : new BackupFailure(localFailureCode(failure, { committed: committed !== null }), ops.formatError(failure), { cause: failure });
    // A stop-and-copy that failed after a failed online attempt: status.json still names the online failure.
    thrown.onlineFallback = onlineFallback ?? thrown.onlineFallback;
    throw thrown;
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

/** How long a restarted workerd gets to report healthy, or running when there is no health URL. */
function restartWaitMs(config) {
  return config.healthUrl !== null ? config.healthTimeoutMs : RUNNING_WAIT_MS;
}

/**
 * The longest the local phase may take: the online attempt (when it is asked
 * for, and it fails only at its limit), then the stop, the copy, the restart
 * and its health wait, and a margin.
 */
function localPhaseLimitMs(config, graceSeconds, online) {
  const stopMs = (graceSeconds + 30) * 1000;
  return onlinePhaseLimitMs(online.settings) + stopMs + config.copyTimeoutMs + restartWaitMs(config) + LOCAL_MARGIN_MS;
}

/**
 * One backup run: preflight, then under the lock the destination settings,
 * the local snapshot, the uploads, and status.json. A wrong destination
 * setting or secret file, or `pingProblem`, never stops the local snapshot;
 * the run throws after it. Returns the signal that stopped the run, or null.
 */
async function backupRun({ config, plan, promotionWeekday, pingProblem, online }) {
  logger.info(
    `Starting backup ${plan.nightlyId} (backup date ${plan.date}, ${weekdayName(plan.weekday)}; method ${online.settings.mode})` +
      `${plan.promoted ? `; weekly promotion ${plan.weeklyId}` : ""}`,
  );
  const context = preflight({ config });
  ops.ensureDirectory(config.backupDir, 0o700);
  ops.tightenBackupDirPermissions(config.backupDir, logger);

  const postMs = statusPostTokenFile(process.env) === null ? 0 : STATUS_POST_LIMIT_MS;
  // The post uses the snapshot helper image. An online run has checked and pulled it within its own limit; a quiesced one has not.
  const postImageMs = postMs > 0 && online.settings.mode !== "online" ? IMAGE_CHECK_LIMIT_MS : 0;
  const { value: outcome, interruptedBy } = await withBackupLock({ backupDir: config.backupDir, purpose: `backup ${plan.nightlyId}`, logger }, ({ lock, signal }) => {
    const startedAt = performance.now();
    const elapsedMs = () => Math.round(performance.now() - startedAt);
    // What an error nobody expected records: a failure, with the snapshot if it was committed by then.
    let committed;
    const unrecorded = (error) => ({
      configuredIds: previouslyConfiguredIds(config.backupDir),
      local: { outcome: "failed", failureCode: error instanceof BackupFailure ? error.failureCode : "unknown", durationMs: elapsedMs(), committed },
      attempts: [],
    });
    // Posted under the lock, in every path, a failed or interrupted run included.
    const post = (status) => postBackupStatus({ env: process.env, status, project: () => context, image: online.settings.helperImage, signal, logger });
    return reportRun({ lock, backupDir: config.backupDir, logger, unrecorded, post }, async ({ record }) => {
      const { settings, refused, configuredIds, problems: settingsProblems, unusable } = planDestinations(
        loadDestinationSettings({ config, dataMount: context.dataMount }),
        { snapshotId: plan.nightlyId, previousIds: previouslyConfiguredIds(config.backupDir) },
      );
      for (const problem of settingsProblems) {
        logger.error(problem);
      }
      // What belongs to no one destination has no entry to carry it, so status.json records it for the run.
      const runProblems = [
        ...(pingProblem === null ? [] : ["ping_url_invalid"]),
        ...(unusable || online.problems.length > 0 ? ["settings_invalid"] : []),
      ];
      const graceSeconds = ops.graceSecondsFromRendered(context.rendered);
      const unitTimeouts = systemdTimeouts();
      for (const warning of [
        ...startTimeoutWarnings({
          unitTimeoutMs: unitTimeouts?.startMs ?? null,
          lockWaitMs: ops.DRILL_YIELD_WAIT_MS,
          localMs: localPhaseLimitMs(config, graceSeconds, online) + postImageMs + postMs,
          imageMs: settings.destinations.length > 0 ? IMAGE_CHECK_LIMIT_MS : 0,
          budgetsMs: settings.destinations.map((destination) => destination.budgetMs),
        }),
        ...stopTimeoutWarnings({
          unitTimeoutMs: unitTimeouts?.stopMs ?? null,
          graceSeconds,
          healthWaitMs: restartWaitMs(config),
          pingMs: PING_TIMEOUT_MS,
          postMs,
        }),
      ]) {
        logger.warn(warning);
      }

      let snapshot;
      try {
        snapshot = await runBackup({ config, plan, promotionWeekday, context, signal, online });
      } catch (error) {
        const failure = error instanceof BackupFailure ? error : new BackupFailure(localFailureCode(error, { committed: false }), ops.formatError(error), { cause: error });
        record({
          configuredIds,
          local: { outcome: "failed", failureCode: failure.failureCode, durationMs: elapsedMs(), onlineFallback: failure.onlineFallback },
          attempts: refused,
          problems: runProblems,
        });
        if (signal.aborted) {
          logger.error(`${ops.formatError(failure)} No snapshot was committed by this run.`);
          return { committed: false };
        }
        throw failure;
      }
      const durationMs = elapsedMs();
      const bytes = snapshot.manifest.data.totalBytes;
      committed = { snapshotId: plan.nightlyId, bytes };
      const local = snapshot.afterCommitFailure === null
        ? { outcome: "ok", snapshotId: plan.nightlyId, bytes, durationMs, mode: snapshot.mode, outageMs: snapshot.maintenanceWindowMs, onlineFallback: snapshot.onlineFallback }
        : { outcome: "failed", failureCode: snapshot.afterCommitFailure.failureCode, durationMs, committed, onlineFallback: snapshot.onlineFallback };
      const attempts = await uploadAndRecord({
        lock,
        signal,
        settings,
        refused,
        configuredIds,
        backupDir: config.backupDir,
        snapshot,
        local,
        problems: runProblems,
        projectName: context.projectName,
        weekday: plan.weekday,
        logger,
        record,
      });
      return { committed: true, attempts, afterCommitFailure: snapshot.afterCommitFailure, settingsInvalid: settingsProblems.length > 0 };
    });
  });

  if (interruptedBy !== null) {
    logger.error(
      outcome.committed
        ? `Stopped by ${interruptedBy}; the local snapshot ${plan.nightlyId} is committed and status.json records the run. The lock is released.`
        : `Stopped by ${interruptedBy}; workerd is running if this run stopped it, and status.json records the run. The lock is released.`,
    );
    return interruptedBy;
  }
  const { attempts, afterCommitFailure } = outcome;
  const problems = [];
  if (afterCommitFailure?.failureCode === "safety_copy_pending") {
    problems.push(`an interrupted restore's safety copy waits for your decision (safety_copy_pending): ${afterCommitFailure.message}`);
  } else if (afterCommitFailure !== null) {
    problems.push(`a local step after the commit failed (${afterCommitFailure.failureCode}): ${afterCommitFailure.message}`);
  }
  const failedDestinations = attempts.filter((attempt) => attempt.outcome === "failed");
  if (failedDestinations.length > 0) {
    problems.push(
      `${failedDestinations.length} of ${attempts.length} destination(s) failed: ` +
        `${failedDestinations.map((attempt) => `${attempt.id} (${attempt.failureCode})`).join(", ")}`,
    );
  } else if (outcome.settingsInvalid) {
    problems.push("the backup destination settings are invalid (see above)");
  }
  if (pingProblem !== null) {
    problems.push(`${pingProblem}, so no ping was sent`);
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
  // A malformed URL is reported, and the snapshot is still taken.
  const ping = parsePingUrl(process.env.CONFAB_BACKUP_PING_URL);
  if (!ping.ok) {
    logger.warn(`${ping.problem}. No ping is sent this run; the backup still runs.`);
  }
  const online = parseOnlineSettings(process.env, { modeOption: options.mode });
  for (const problem of online.problems) {
    logger.warn(problem);
  }
  let outcome = "failed";
  try {
    const interruptedBy = await backupRun({ config, plan, promotionWeekday, pingProblem: ping.ok ? null : ping.problem, online });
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
      process.stderr.write(`${error.stack.split("\n").map(printable).join("\n")}\n`);
    }
    process.exitCode = 1;
  },
);
