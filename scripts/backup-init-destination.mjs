#!/usr/bin/env node
// Creates the restic repository for one backup destination.
//
// Usage: node scripts/backup-init-destination.mjs <ID>     (pnpm backup:init-destination <ID>)
//
// Reads the same settings as scripts/backup.mjs (CONFAB_DESTINATIONS and
// CONFAB_DEST_<ID>_*). When the destination's password file does not exist it
// creates one holding a random password, mode 0600, and says where it is; the
// password is never printed. It refuses a repository that already holds
// snapshots that are not Confab's, and it does nothing to one that is already
// initialised. Docs: docs/deployment.md, "Backup destinations".
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FAILURE_HINTS } from "./lib/backup-status.mjs";
import { parseDestinations } from "./lib/destination-config.mjs";
import * as ops from "./lib/ops.mjs";
import { RESTIC_EXIT, resticCommands } from "./lib/restic-commands.mjs";
import { PROBE_TIMEOUT_MS, loadSecrets, openResticSession, runStep } from "./lib/restic.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logger = ops.createLogger("init-destination");
const INIT_TIMEOUT_MS = 300_000;

function fail(message) {
  throw new Error(message);
}

async function main() {
  const [id, ...extra] = process.argv.slice(2);
  if (id === undefined || id === "--help" || id === "-h" || extra.length > 0) {
    process.stdout.write("Usage: node scripts/backup-init-destination.mjs <ID>\n\nCreates the restic repository for one destination listed in CONFAB_DESTINATIONS.\n");
    process.exitCode = id === undefined || extra.length > 0 ? 1 : 0;
    return;
  }
  const config = ops.resolveOpsConfig({ defaultRepoRoot: REPO_ROOT });
  const parsed = parseDestinations(process.env, {
    forbiddenRoots: [config.backupDir, config.repoRoot],
    defaultResticImage: ops.PINNED_IMAGES.restic,
  });
  if (!parsed.ok) {
    fail(`Backup destination settings are invalid:\n- ${parsed.problems.join("\n- ")}`);
  }
  const destination = parsed.settings.destinations.find((entry) => entry.id === id);
  if (destination === undefined) {
    fail(`${JSON.stringify(id)} is not in CONFAB_DESTINATIONS.`);
  }
  ops.assertDockerAvailable();
  if (destination.repository.kind === "local") {
    ops.requireDirectory(destination.repository.path, "The local repository directory (create it, and mount any NAS, first)");
  }

  let createdPasswordFile = false;
  if (!fs.existsSync(destination.passwordFile)) {
    ops.ensureDirectory(path.dirname(destination.passwordFile), 0o700);
    fs.writeFileSync(destination.passwordFile, `${crypto.randomBytes(32).toString("base64url")}\n`, { mode: 0o600, flag: "wx" });
    createdPasswordFile = true;
  }
  const removeNewPasswordFile = () => {
    if (createdPasswordFile) {
      fs.rmSync(destination.passwordFile, { force: true });
    }
  };

  try {
    const secrets = loadSecrets(destination);
    if (secrets.problems.length > 0) {
      fail(`Secret files are not usable:\n- ${secrets.problems.join("\n- ")}`);
    }
    ops.ensureDirectory(config.backupDir, 0o700);
    const session = openResticSession({
      destination,
      image: parsed.settings.resticImage,
      backupDir: config.backupDir,
      credentials: secrets.credentials,
    });

    const probe = await runStep(session, resticCommands.probe(destination), { timeoutMs: PROBE_TIMEOUT_MS });
    if (probe.ok) {
      const listing = await runStep(session, resticCommands.snapshots(destination), { timeoutMs: INIT_TIMEOUT_MS });
      if (!listing.ok) {
        fail("The repository exists but its snapshots could not be listed.");
      }
      if (listing.value.some((snapshot) => !snapshot.tags.includes("confab"))) {
        fail("The repository already holds snapshots that are not Confab's. Use an empty location.");
      }
      logger.info(`Destination ${id}: the repository already exists and opens with its password file. Nothing to do.`);
      return;
    }
    if (probe.exitCode !== RESTIC_EXIT.repositoryMissing) {
      fail(`Destination ${id}: cannot reach or open the location (${probe.failureCode}): ${FAILURE_HINTS[probe.failureCode]}.`);
    }
    const init = await runStep(session, resticCommands.init(destination), { timeoutMs: INIT_TIMEOUT_MS });
    if (!init.ok) {
      fail(`Destination ${id}: restic init failed (${init.failureCode}): ${FAILURE_HINTS[init.failureCode]}.`);
    }
  } catch (error) {
    removeNewPasswordFile();
    throw error;
  }
  logger.info(`Destination ${id}: repository created.`);
  logger.info(
    `The repository password is in ${destination.passwordFile}${createdPasswordFile ? " (created now)" : ""}. ` +
      "Copy that file to a place that is not this host (a password manager, a printed copy in a safe) before the next backup. " +
      "Without it the uploaded snapshots cannot be read, by anyone, ever.",
  );
}

try {
  await main();
} catch (error) {
  logger.error(ops.formatError(error));
  process.exitCode = 1;
}
