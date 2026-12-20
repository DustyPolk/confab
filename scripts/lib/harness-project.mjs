// A throwaway Compose project for the daemon-backed harnesses
// (smoke-production.mjs, test-backup-restore.mjs).
//
// The backup and restore scripts run Compose the way an operator does: from
// the directory that holds compose.yaml, with no -f. Run from the
// repository, that reads the developer's .env, any compose.override.yaml, and
// COMPOSE_* exported in the shell, and the .env guard stops it. The harnesses
// therefore run in a directory of their own that holds copies of the files
// they need and a .env link to their own env file, as docs/deployment.md
// tells an operator to set up.

import fs from "node:fs";
import path from "node:path";

const NAME_LINE = /^name: .*$/m;

/**
 * Builds `projectDir` from `files` (paths relative to `sourceRoot`), copied so
 * a restore that writes them back never touches the checkout. compose.yaml's
 * top-level `name:` becomes `projectName`, the one change, so the harness's
 * stack, volumes, and networks never collide with the developer's own.
 */
export function createHarnessProject({ sourceRoot, projectDir, projectName, files, envFile }) {
  for (const relative of files) {
    const target = path.join(projectDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(sourceRoot, relative), target);
  }
  const composeFile = path.join(projectDir, "compose.yaml");
  const composeText = fs.readFileSync(composeFile, "utf8");
  if (composeText.match(new RegExp(NAME_LINE.source, "gm"))?.length !== 1) {
    throw new Error(`${path.join(sourceRoot, "compose.yaml")} must have exactly one top-level name: line.`);
  }
  fs.writeFileSync(composeFile, composeText.replace(NAME_LINE, `name: ${projectName}`));
  fs.symlinkSync(envFile, path.join(projectDir, ".env"));
  return { projectDir, composeFile };
}

/**
 * Deletes every COMPOSE_* variable (any case) from `env`, in place, and
 * returns their names. Compose reads them from the shell (COMPOSE_FILE,
 * COMPOSE_PROJECT_NAME, COMPOSE_PROFILES), so a developer's exported setting
 * would otherwise change what the harness starts.
 */
export function scrubComposeEnvironment(env = process.env) {
  const removed = Object.keys(env).filter((key) => /^compose_/i.test(key));
  for (const key of removed) {
    delete env[key];
  }
  return removed;
}
