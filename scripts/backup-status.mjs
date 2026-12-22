#!/usr/bin/env node
// Prints <CONFAB_BACKUP_DIR>/status.json, the record the last backup run and
// restore drill left, in words. Reads that one file and changes nothing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATUS_FILE_NAME, formatStatus, parseStatus } from "./lib/backup-status.mjs";
import { warnDropped } from "./lib/backup-run.mjs";
import * as ops from "./lib/ops.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HELP = `Prints the last backup status of Confab (<backup-dir>/status.json).

Usage:
  node scripts/backup-status.mjs

Environment:
  CONFAB_BACKUP_DIR   Backup directory (default /var/backups/confab)

Exit status: 0 when the file was printed, whatever it says; 1 when there is no
readable status.
`;

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  if (args.length > 0) {
    throw new Error("backup-status takes no arguments. Run with --help for usage.");
  }
  const { backupDir } = ops.resolveOpsConfig({ defaultRepoRoot: REPO_ROOT });
  const file = path.join(backupDir, STATUS_FILE_NAME);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(
      error.code === "ENOENT"
        ? `${file} does not exist: no backup has run with this backup directory.`
        : `${file} could not be read (${error.code}); it is mode 0600, so run this as the account that runs the backup.`,
      { cause: error },
    );
  }
  const status = parseStatus(text, warnDropped({ warn: (line) => process.stderr.write(`${line}\n`) }));
  if (status === null) {
    throw new Error(`${file} is not a status.json this version can read.`);
  }
  process.stdout.write(formatStatus(status, Date.now()));
}

try {
  main();
} catch (error) {
  process.stderr.write(`${ops.formatError(error)}\n`);
  process.exitCode = 1;
}
