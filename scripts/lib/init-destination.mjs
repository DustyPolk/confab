// Creates or adopts the restic repository for one backup destination. The
// shell (scripts/backup-init-destination.mjs) finds the install and parses the
// settings; this module does the work, so a test can drive it without a
// running Compose stack.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { FAILURE_HINTS } from "./backup-status.mjs";
import * as ops from "./ops.mjs";
import { RESTIC_EXIT, resticCommands, resticHost } from "./restic-commands.mjs";
import { PROBE_TIMEOUT_MS, ensureResticImage, loadSecrets, openResticSession, runRestic, runStep } from "./restic.mjs";

const INIT_TIMEOUT_MS = 300_000;

function fail(message) {
  throw new Error(message);
}

/**
 * Creates the repository, or checks that an existing one is this install's
 * and opens with the password file. Creates a missing password file (0600,
 * random) and removes it again only when no repository can have been made
 * with it. Throws an Error that names what to fix.
 */
export async function initDestination({ destination, image, backupDir, projectName, allowOtherInstall, logger, run = runRestic, ensureImage = ensureResticImage }) {
  const id = destination.id;
  if (destination.repository.kind === "local") {
    ops.requireDirectory(destination.repository.path, "The local repository directory (create it, and mount any NAS, first)");
  }

  let createdPasswordFile = false;
  // Once restic init has started, the server may hold a repository encrypted
  // with this password even when the client saw a failure, so the file stays.
  let initStarted = false;
  if (!fs.existsSync(destination.passwordFile)) {
    ops.ensureDirectory(path.dirname(destination.passwordFile), 0o700);
    fs.writeFileSync(destination.passwordFile, `${crypto.randomBytes(32).toString("base64url")}\n`, { mode: 0o600, flag: "wx" });
    createdPasswordFile = true;
  }
  const cleanUpPasswordFile = () => {
    if (!createdPasswordFile) {
      return;
    }
    if (initStarted) {
      logger.warn(
        `Kept the new password file ${destination.passwordFile}: restic init started, so the repository may exist and open only with it. ` +
          "Rerun this command; it reuses the file.",
      );
      return;
    }
    fs.rmSync(destination.passwordFile, { force: true });
  };

  try {
    const secrets = loadSecrets(destination);
    if (secrets.problems.length > 0) {
      fail(`Secret files are not usable:\n- ${secrets.problems.join("\n- ")}`);
    }
    ops.ensureDirectory(backupDir, 0o700);
    if (!(await ensureImage({ image, logger }))) {
      fail(`The restic image ${image} is not on this host and could not be pulled: ${FAILURE_HINTS.image_unavailable}.`);
    }
    const session = openResticSession({ destination, image, backupDir, credentials: secrets.credentials, run });

    const probe = await runStep(session, resticCommands.probe(destination), { timeoutMs: PROBE_TIMEOUT_MS });
    if (probe.ok) {
      const listing = await runStep(session, resticCommands.snapshots(destination), { timeoutMs: INIT_TIMEOUT_MS });
      if (!listing.ok) {
        fail("The repository exists but its snapshots could not be listed.");
      }
      if (listing.value.some((snapshot) => !snapshot.tags.includes("confab"))) {
        fail("The repository already holds snapshots that are not Confab's. Use an empty location.");
      }
      const ownHost = resticHost(projectName);
      if (!allowOtherInstall && listing.value.some((snapshot) => snapshot.hostname !== ownHost)) {
        fail(
          `The repository holds snapshots from another Confab install (a restic host other than ${ownHost}). ` +
            "Two installs sharing a repository would prune each other's snapshots: give each install its own repository. " +
            "If this is the same install under a new Compose project name, rerun with --allow-other-install.",
        );
      }
      logger.info(`Destination ${id}: the repository already exists and opens with its password file. Nothing to do.`);
      return;
    }
    if (probe.exitCode !== RESTIC_EXIT.repositoryMissing) {
      fail(`Destination ${id}: cannot reach or open the location (${probe.failureCode}): ${FAILURE_HINTS[probe.failureCode]}.`);
    }
    initStarted = true;
    const init = await runStep(session, resticCommands.init(destination), { timeoutMs: INIT_TIMEOUT_MS });
    if (!init.ok) {
      fail(`Destination ${id}: restic init failed (${init.failureCode}): ${FAILURE_HINTS[init.failureCode]}.`);
    }
  } catch (error) {
    cleanUpPasswordFile();
    throw error;
  }
  logger.info(`Destination ${id}: repository created.`);
  logger.info(
    `The repository password is in ${destination.passwordFile}${createdPasswordFile ? " (created now)" : ""}. ` +
      "Copy that file to a place that is not this host (a password manager, a printed copy in a safe) before the next backup. " +
      "Without it the uploaded snapshots cannot be read, by anyone, ever.",
  );
}
