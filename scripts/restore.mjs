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
  MANIFEST_FILE_NAME,
  PINNED_IMAGES,
  RESTORE_SAFETY_DIR_NAME,
  extractWorkerStateLayout,
  getConfigFileDescriptor,
  isValidComposeProjectName,
  parseJsonc,
  parseSnapshotId,
  snapshotRelativePath,
  validateConfigFileMode,
  validateManifest,
} from "./lib/backup.mjs";
import { parseComposeYaml, validateComposeConfig, validateComposeYaml, validateEnvFileForCompose } from "./lib/compose.mjs";
import * as ops from "./lib/ops.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const logger = ops.createLogger("restore");

const HELP = `Restore a Confab snapshot (data, deployment configuration, pinned image).

Usage:
  node scripts/restore.mjs --list
  node scripts/restore.mjs --snapshot <nightly-YYYY-MM-DD | weekly-YYYY-Www>
  CONFAB_RESTORE_SNAPSHOT=<id> node scripts/restore.mjs

Options:
  --list                  List snapshots in the backup directory
  --snapshot <id>         Snapshot id to restore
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
    allowImageMismatch: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--list") {
      options.list = true;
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

// workerd runs as UID/GID 65532 and reads the env file through group 65532.
// The file keeps its owner, so whoever edits it still can; a new one belongs
// to the account running the restore.
function restoredEnvOwner(existingUid) {
  return { uid: existingUid ?? process.getuid(), gid: 65532 };
}

function workerdCanRead(mode, owner) {
  return (mode & 0o040) !== 0 || (owner.uid === 65532 && (mode & 0o400) !== 0);
}

function existingFileUid(filePath) {
  try {
    return fs.lstatSync(filePath).uid;
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function snapshotComposeProjectName(composeText) {
  try {
    const name = parseComposeYaml(composeText).name;
    return typeof name === "string" && isValidComposeProjectName(name) ? name : null;
  } catch {
    return null;
  }
}

// Restoring a compose.yaml that names another project would leave a later
// plain `docker compose` acting on that project, a second stack with an empty
// data volume. Name both projects; an unreadable name is left to the full
// validation that follows. The snapshot's name is attacker-controlled and may
// be another stack on this host, so no ready-made command acts on it.
function assertSnapshotProjectMatches({ snapshotProject, projectName, source, composeFile }) {
  if (snapshotProject === null || snapshotProject === projectName) {
    return;
  }
  const lines = [
    `The snapshot's compose.yaml names Compose project ${JSON.stringify(snapshotProject)}, but this restore acts on project ${JSON.stringify(projectName)} (${source}). No live state was changed.`,
    `Restored as it is, the compose.yaml would make a later plain docker compose act on ${JSON.stringify(snapshotProject)}, a second stack with an empty data volume.`,
  ];
  if (snapshotProject === "team-chat") {
    lines.push(
      'This snapshot comes from 0.2.0-beta.1 or earlier, before the project, Worker, and bucket were renamed. Restore it with that release\'s scripts, or move its data with "Upgrading from a Team Chat install (0.2.0-beta.1)" in docs/deployment.md.',
    );
  } else {
    lines.push(
      `The name ${JSON.stringify(snapshotProject)} comes from the snapshot, not from this host, and may be another stack here. Restore into it only if docker compose ls -a lists it with CONFIG FILES ${composeFile}, this checkout's compose.yaml; ` +
        `"Prerequisites" under "Restore" in docs/deployment.md has the steps. Otherwise use a snapshot whose compose.yaml names ${JSON.stringify(projectName)}.`,
    );
  }
  throw new Error(lines.join("\n"));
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

async function restoreSnapshot({ config, info }) {
  const snapshotDir = path.join(config.backupDir, snapshotRelativePath(info.kind, info.id));
  if (!fs.existsSync(snapshotDir)) {
    throw new Error(
      `Snapshot ${info.id} was not found at ${snapshotDir}. Run with --list to see available snapshots.`,
    );
  }
  const manifestPath = path.join(snapshotDir, MANIFEST_FILE_NAME);
  ops.requireFile(manifestPath, "Snapshot manifest");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Snapshot manifest ${manifestPath} is not valid JSON: ${ops.formatError(error)}`,
    );
  }
  const validation = validateManifest(manifest, { kind: info.kind, id: info.id });
  if (!validation.ok) {
    throw new Error(
      `Snapshot manifest ${manifestPath} is invalid; nothing was changed:\n- ${validation.problems.join("\n- ")}`,
    );
  }
  const snapshot = {
    kind: info.kind,
    id: info.id,
    dir: snapshotDir,
    manifest,
    manifestPath,
    dataDir: path.join(snapshotDir, "data"),
    configDir: path.join(snapshotDir, "config"),
  };
  logger.info(
    `Selected ${info.id}: backup date ${manifest.backupDate}, created ${manifest.createdAt}, ` +
      `image ${manifest.image.app.id}, workerd ${manifest.image.pinned.workerd}, Caddy ${manifest.image.pinned.caddy}`,
  );

  // ---- Preflight: verify the snapshot completely before touching live state --
  const integrity = ops.verifySnapshotIntegrity({ snapshot });
  if (!integrity.ok) {
    throw new Error(
      `Snapshot ${info.id} failed integrity verification; no live state was changed:\n- ${integrity.problems.join("\n- ")}`,
    );
  }
  logger.info(
    `Snapshot integrity verified: ${manifest.data.fileCount} data files and ${manifest.config.files.length + 1} configuration files match the manifest checksums`,
  );

  const requireConfigEntry = (name) => {
    const entry = manifest.config.files.find((candidate) => candidate.name === name);
    if (entry === undefined) {
      throw new Error(`Snapshot ${info.id} is missing the ${name} configuration file.`);
    }
    return entry;
  };
  const wranglerEntry = requireConfigEntry("wrangler");
  // Build inputs are never written: the next `docker compose up -d --build`
  // would build whatever they say. Only the other files are restored.
  const restoredEntries = manifest.config.files.filter((entry) => !getConfigFileDescriptor(entry.name).buildInput);
  const readSnapshotFile = (entry) => fs.readFileSync(path.join(snapshotDir, ...entry.storage.split("/")));

  // Snapshot Worker layout must agree with the snapshot's wrangler config.
  let snapshotWranglerLayout;
  try {
    snapshotWranglerLayout = extractWorkerStateLayout(
      parseJsonc(readSnapshotFile(wranglerEntry).toString("utf8")),
    );
  } catch (error) {
    throw new Error(
      `Snapshot wrangler configuration is invalid; nothing was changed: ${ops.formatError(error)}`,
    );
  }
  const layoutProblems = [];
  for (const field of [
    "name",
    "durableObjectClass",
    "storage",
    "sqliteDir",
    "r2Binding",
    "r2Bucket",
    "r2Dir",
  ]) {
    if (snapshotWranglerLayout[field] !== manifest.worker[field]) {
      layoutProblems.push(
        `${field}: snapshot wrangler has ${JSON.stringify(snapshotWranglerLayout[field])}, manifest records ${JSON.stringify(manifest.worker[field])}`,
      );
    }
  }
  if (layoutProblems.length > 0) {
    throw new Error(
      `Snapshot ${info.id} Worker state layout is inconsistent; refusing to restore:\n- ${layoutProblems.join("\n- ")}`,
    );
  }
  for (const required of [manifest.worker.sqliteDir, manifest.worker.r2Dir]) {
    if (!manifest.data.topLevel.includes(required)) {
      throw new Error(
        `Snapshot data is missing ${required}/ required by Worker ${manifest.worker.name} (DO ${manifest.worker.durableObjectClass}).`,
      );
    }
  }

  // Validate every config restore target (containment & no symlink escape) and
  // mode completely in memory before touching Docker or writing any host file.
  const resolvedTargets = new Map();
  for (const entry of restoredEntries) {
    const modeCheck = validateConfigFileMode(entry.name, entry.mode);
    if (!modeCheck.ok) {
      throw new Error(
        `Snapshot configuration ${entry.name} has an unsafe mode; no live state was changed:\n- ${modeCheck.problems.join("\n- ")}`,
      );
    }
    const target = ops.resolveConfigRestoreTarget(entry, config);
    if (resolvedTargets.has(target)) {
      throw new Error(
        `Two snapshot configuration files map to the same restore target ${target}; no live state was changed.`,
      );
    }
    resolvedTargets.set(target, entry.name);
  }
  const envEntry = requireConfigEntry("env");
  const envMode = validateConfigFileMode("env", envEntry.mode).mode;
  const envOwner = restoredEnvOwner(existingFileUid(ops.resolveConfigRestoreTarget(envEntry, config)));
  if (!workerdCanRead(envMode, envOwner)) {
    throw new Error(
      `Snapshot env file mode ${envEntry.mode} would leave the restored file (owner ${envOwner.uid}:${envOwner.gid}) unreadable to workerd (UID/GID 65532), ` +
        `which reads it through group 65532; no live state was changed. Restore a snapshot taken with the env file at mode 0640.`,
    );
  }

  // Validate both raw compose.yaml and rendered Compose metadata completely in
  // memory BEFORE writing any configuration file to disk.
  const recordedCaddyImage =
    typeof manifest.image.pinned.caddyImage === "string" && manifest.image.pinned.caddyImage !== "not-configured"
      ? manifest.image.pinned.caddyImage
      : null;

  // The project comes from the operator's side: CONFAB_PROJECT, else the
  // compose.yaml in place. The snapshot never chooses it: a snapshot that names
  // another project on this host would have the restore fill that project's
  // data volume and remove its containers as orphans. The restored
  // compose.yaml must name the same project, so a later plain `docker compose`
  // acts on the stack the restore filled.
  const liveProjectName = ops.composeProjectNameInPlace(config);
  if (config.projectOverride === null && liveProjectName === null) {
    throw new Error(
      `Cannot tell which Compose project to restore into: no name: could be read from ${config.composeFile}. ` +
        `Run the restore from a checkout that has compose.yaml, or set CONFAB_PROJECT to the project name ` +
        `(the snapshot records ${JSON.stringify(String(manifest.deployment.projectName))}).`,
    );
  }
  const projectName = ops.assertValidComposeProjectName(config.projectOverride ?? liveProjectName);

  const composeEntry = requireConfigEntry("compose");
  const snapshotComposeText = readSnapshotFile(composeEntry).toString("utf8");
  assertSnapshotProjectMatches({
    snapshotProject: snapshotComposeProjectName(snapshotComposeText),
    projectName,
    source: config.projectOverride !== null ? "from CONFAB_PROJECT" : `from the name: in ${config.composeFile}`,
    composeFile: path.join(ops.composeProjectDir(config), "compose.yaml"),
  });
  const composeYamlValidation = validateComposeYaml(snapshotComposeText, {
    expectedWorkerdImage: manifest.image.app.ref,
    expectedCaddyImage: recordedCaddyImage,
    expectedProjectName: projectName,
  });
  if (!composeYamlValidation.ok) {
    throw new Error(
      `Snapshot Compose configuration (${composeEntry.storage}) failed in-memory security validation; no live state was changed:\n- ${composeYamlValidation.problems.join("\n- ")}`,
    );
  }
  if (composeYamlValidation.parsed.services.caddy.env_file !== undefined) {
    logger.warn(
      `The snapshot's compose.yaml predates the change that gave Caddy only CONFAB_DOMAIN and CONFAB_ACME_EMAIL: it gives Caddy the whole env file, SMTP_PASSWORD included. ` +
        `After the restore, replace ${config.composeFile} with the current compose.yaml from the repository and run docker compose up -d.`,
    );
  }

  // The env file can tell Compose which files to load (COMPOSE_FILE and the
  // other COMPOSE_* settings) and which file to mount into workerd
  // (CONFAB_ENV_FILE). Refuse anything but the two known file lists before any
  // file is written; the render below then checks what Compose actually loads.
  const envFileCheck = validateEnvFileForCompose(readSnapshotFile(requireConfigEntry("env")).toString("utf8"), {
    envFile: path.resolve(config.envFile),
  });
  if (!envFileCheck.ok) {
    throw new Error(
      `Snapshot env file has Compose settings the restore refuses; no live state was changed:\n- ${envFileCheck.problems.join("\n- ")}`,
    );
  }
  const emailOverride = envFileCheck.emailOverride;
  // A failure while the snapshot's files are in place is followed by a
  // rollback, so Compose's notice must render the snapshot's copies.
  const snapshotHandRun = {
    command: ops.snapshotComposeCommandLine(config, {
      composeFile: path.join(snapshotDir, ...composeEntry.storage.split("/")),
      envFile: path.join(snapshotDir, ...requireConfigEntry("env").storage.split("/")),
      emailOverride,
    }),
    subject: "the snapshot's configuration (the restore puts the previous files back, so this reads the snapshot's copies)",
  };
  ops.assertComposeProjectLayout(config);
  // A rollback restarts the stack with the env file in place now. Refuse it
  // here, while nothing is stopped, rather than leave production down later.
  ops.assertEnvFileAcceptable(config, ", so a rollback could not restart the stack in place. Fix it first; no live state was changed");

  let snapshotRendered;
  try {
    snapshotRendered = JSON.parse(readSnapshotFile(manifest.config.renderedCompose).toString("utf8"));
  } catch (error) {
    throw new Error(
      `Snapshot rendered Compose metadata is invalid; nothing was changed: ${ops.formatError(error)}`,
    );
  }
  const snapshotWorkerdImage = snapshotRendered?.services?.workerd?.image;
  if (snapshotWorkerdImage !== manifest.image.app.ref) {
    throw new Error(
      `Snapshot rendered Compose image ${JSON.stringify(snapshotWorkerdImage)} does not match manifest image ${JSON.stringify(manifest.image.app.ref)}; refusing to restore.`,
    );
  }
  const snapshotCaddyImage =
    typeof snapshotRendered?.services?.caddy?.image === "string"
      ? snapshotRendered.services.caddy.image
      : recordedCaddyImage;
  if (recordedCaddyImage !== null && snapshotCaddyImage !== recordedCaddyImage) {
    throw new Error(
      `Snapshot rendered Compose Caddy image ${JSON.stringify(snapshotCaddyImage)} does not match the recorded pinned Caddy image ${JSON.stringify(recordedCaddyImage)}; refusing to restore.`,
    );
  }
  const snapshotRenderedValidation = validateComposeConfig(snapshotRendered, {
    mode: "rendered",
    expectedWorkerdImage: manifest.image.app.ref,
    expectedCaddyImage: snapshotCaddyImage,
    expectedEnvFile: manifest.deployment.envFile,
    emailOverride,
  });
  if (!snapshotRenderedValidation.ok) {
    throw new Error(
      `Snapshot rendered Compose metadata failed in-memory security validation; no live state was changed:\n- ${snapshotRenderedValidation.problems.join("\n- ")}`,
    );
  }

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
  const lock = ops.acquireLock({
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
    lock.release();
  }

  if (failure !== null) {
    throw failure;
  }
  return summary;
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
