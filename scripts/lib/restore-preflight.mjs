// What a restore checks about a snapshot before it touches anything live:
// the manifest, the exact file sets with sizes and SHA-256 checksums, the
// Worker layout, every configuration restore target and mode, the Compose
// project, the raw and rendered Compose files, and the env file's Compose
// settings. Nothing here writes a file, stops a container, or needs Docker, so
// scripts/restore.mjs runs it before the live changes and
// scripts/backup-verify.mjs runs the same code on a snapshot downloaded from a
// destination: one validation path for every snapshot, local or remote.
import fs from "node:fs";
import path from "node:path";

import {
  MANIFEST_FILE_NAME,
  extractWorkerStateLayout,
  getConfigFileDescriptor,
  isValidComposeProjectName,
  parseJsonc,
  validateConfigFileMode,
  validateManifest,
} from "./backup.mjs";
import { hasContainerLimits, parseComposeYaml, validateComposeConfig, validateComposeYaml, validateEnvFileForCompose } from "./compose.mjs";
import * as ops from "./ops.mjs";

// workerd runs as UID/GID 65532 and reads the env file through group 65532.
// The file keeps its owner, so whoever edits it still can; a new one belongs
// to the account running the restore.
export function restoredEnvOwner(existingUid) {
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

/**
 * Validates the snapshot at `snapshotDir` completely, in memory, and returns
 * what the restore's later steps use. Throws an Error that says no live state
 * was changed. `info` is the snapshot's `{ kind, id }` as the operator asked
 * for it, and the manifest must say the same.
 */
export async function prepareSnapshotForRestore({ config, info, snapshotDir, logger, shouldStop }) {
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
  const integrity = await ops.verifySnapshotIntegrity({ snapshot, shouldStop });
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

  if (!hasContainerLimits(composeYamlValidation.parsed)) {
    logger.warn(
      `The snapshot's compose.yaml predates the change that took root from Caddy and gave both containers memory and process limits, so the restore starts Caddy as root. ` +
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
  return {
    manifest,
    restoredEntries,
    readSnapshotFile,
    projectName,
    snapshotRendered,
    snapshotCaddyImage,
    recordedCaddyImage,
    emailOverride,
    snapshotHandRun,
  };
}
