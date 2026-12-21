#!/usr/bin/env node
// Creates the restic repository for one backup destination.
//
// Usage: node scripts/backup-init-destination.mjs <ID> [--allow-other-install]
//        (pnpm backup:init-destination <ID>)
//
// Reads the same settings, through the same loader, as scripts/backup.mjs
// (CONFAB_DESTINATIONS and CONFAB_DEST_<ID>_*), and like it needs the
// production stack running to find the live data volume. When the
// destination's password file does not exist it creates one holding a random
// password, mode 0600, and says where it is; the password is never printed.
// It refuses a repository that already holds snapshots that are not Confab's,
// or that another install made (another Compose project name), unless given
// --allow-other-install; it does nothing to one that is already initialised.
// Docs: docs/deployment.md, "Backup destinations".
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDestinationSettings, locateWorkerd } from "./lib/backup-run.mjs";
import { initDestination } from "./lib/init-destination.mjs";
import * as ops from "./lib/ops.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logger = ops.createLogger("init-destination");

function fail(message) {
  throw new Error(message);
}

async function main() {
  const args = process.argv.slice(2);
  const allowOtherInstall = args.includes("--allow-other-install");
  const [id, ...extra] = args.filter((arg) => arg !== "--allow-other-install");
  if (id === undefined || id === "--help" || id === "-h" || extra.length > 0) {
    process.stdout.write(
      "Usage: node scripts/backup-init-destination.mjs <ID> [--allow-other-install]\n\n" +
        "Creates the restic repository for one destination listed in CONFAB_DESTINATIONS.\n" +
        "--allow-other-install accepts a repository that holds another Confab install's snapshots.\n",
    );
    process.exitCode = id === undefined || extra.length > 0 ? 1 : 0;
    return;
  }
  const config = ops.resolveOpsConfig({ defaultRepoRoot: REPO_ROOT });
  ops.requireFile(config.composeFile, "Compose file");
  ops.requireFile(config.envFile, "Environment file");
  ops.assertDockerAvailable();
  // The same roots as the backup, the live data volume included, so init never
  // creates a repository the backup would then refuse.
  const { projectName, dataMount } = locateWorkerd(config);
  // Secrets are checked below: the password file may not exist yet.
  const loaded = loadDestinationSettings({ config, dataMount, withSecrets: false });
  if (!loaded.ok) {
    fail(`Backup destination settings are invalid:\n- ${loaded.problems.join("\n- ")}`);
  }
  const rejected = loaded.rejected.find((entry) => entry.id === id);
  if (rejected !== undefined) {
    fail(`The settings for destination ${id} are invalid:\n- ${rejected.problems.join("\n- ")}`);
  }
  const destination = loaded.settings.destinations.find((entry) => entry.id === id);
  if (destination === undefined) {
    fail(`${JSON.stringify(id)} is not in CONFAB_DESTINATIONS.`);
  }
  await initDestination({
    destination,
    image: loaded.settings.resticImage,
    backupDir: config.backupDir,
    projectName,
    allowOtherInstall,
    logger,
  });
}

try {
  await main();
} catch (error) {
  logger.error(ops.formatError(error));
  process.exitCode = 1;
}
