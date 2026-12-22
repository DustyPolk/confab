// Posts the status a run or drill produced to the Worker, when
// CONFAB_BACKUP_STATUS_TOKEN_FILE is set: a throwaway container on the
// project's backend network runs scripts/status-post-helper.mjs, which reads
// the token from its file, mounted read-only, and the status from standard
// input. The status is not read from status.json, which holds an earlier run's
// when this run could not write it. This process never reads the token. A
// failed post is logged and never fails the run. Shape and
// reasons: docs/deployment.md, "Backup status for Admins".
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { printable } from "./backup.mjs";
import { isMountablePath } from "./destination-config.mjs";
import { runHelperContainer } from "./online-snapshot.mjs";
import * as ops from "./ops.mjs";
import { IMAGE_CHECK_LIMIT_MS, ensureResticImage, secretFileProblem } from "./restic.mjs";

export const STATUS_POST_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "status-post-helper.mjs");

/** The longest the posting container may run before it is removed. */
export const STATUS_POST_RUN_TIMEOUT_MS = 10_000;
const REMOVE_TIMEOUT_MS = 5_000;
/** The longest a post adds to a run: the container, then a removal when it is stopped and again when its client ends. */
export const STATUS_POST_LIMIT_MS = STATUS_POST_RUN_TIMEOUT_MS + 2 * REMOVE_TIMEOUT_MS;

/**
 * What the post can add to a run that no signal has stopped: the check and pull
 * of the snapshot helper image, then the post. Counted for either capture
 * method: an online attempt that could not pull the image spends the same time
 * on it first, and one that was skipped never looked.
 */
export function statusPostRunLimitMs(env) {
  return statusPostTokenFile(env) === null ? 0 : IMAGE_CHECK_LIMIT_MS + STATUS_POST_LIMIT_MS;
}

const HELPER_ERRORS = Object.freeze({
  token_unreadable: "the container could not read the token file",
  token_invalid: "the token file must hold 32 to 512 printable characters with no spaces (openssl rand -hex 32 makes one)",
  status_missing: "the container did not get the status on its standard input",
  unreachable: "workerd did not answer on the backend network",
});

/** The token file's path, or null when posting is not set up. */
export function statusPostTokenFile(env) {
  const value = (env.CONFAB_BACKUP_STATUS_TOKEN_FILE ?? "").trim();
  return value === "" ? null : value;
}

export function statusPostDockerArgs({ name, network, image, tokenFile, user, script = STATUS_POST_SCRIPT }) {
  const readOnly = (source, target) => ["--mount", `type=bind,source=${source},target=${target},readonly`];
  return [
    "run", "--rm", "--interactive", "--pull", "never", "--name", name,
    "--network", network,
    "--user", user,
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "32",
    ...readOnly(tokenFile, "/in/token"),
    ...readOnly(script, "/post/status-post-helper.mjs"),
    "--entrypoint", "node",
    image, "--no-warnings", "/post/status-post-helper.mjs",
  ];
}

/** Why the post did not arrive, from what the container did; null when the Worker stored it. */
function postProblem({ exitCode, stdout, stderr, stoppedBy }) {
  if (stoppedBy !== null) {
    return "the posting container did not finish in time and was removed";
  }
  let report = null;
  try {
    report = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  } catch {
    // Judged below.
  }
  if (exitCode !== 0 || report === null || typeof report !== "object") {
    const tail = printable(stderr.trim().split("\n").at(-1) ?? "").slice(0, 300);
    return `the posting container exited ${String(exitCode)}${tail === "" ? "" : `: ${tail}`}`;
  }
  if (report.status === 204) {
    return null;
  }
  if (report.status === 404) {
    return (
      "the Worker refused it (404), and does not say why. Check that BACKUP_STATUS_TOKEN_SHA256 in the production env file is the SHA-256 of the token file's content; " +
      "that workerd was recreated since it was set (docker compose up -d --force-recreate workerd); " +
      "that no more than BACKUP_STATUS_RATE_LIMIT_MAX posts (default 30 an hour) were made; " +
      "and that these scripts and the running workerd image are the same Confab version, since it takes only the status.json version it knows"
    );
  }
  if (Number.isSafeInteger(report.status)) {
    return `the Worker answered HTTP ${report.status}`;
  }
  return Object.hasOwn(HELPER_ERRORS, report.error) ? HELPER_ERRORS[report.error] : "the posting container's report is not one this script knows";
}

/**
 * Posts `status`, the BackupStatus this run produced; `drill` is the destination ID when it was a
 * restore drill, so the Worker does not take its copy of the last run for news. `project()` returns the rendered Compose
 * project (`{ rendered, projectName }`). Once `signal` has aborted, a missing
 * image is not pulled, so a stopped run adds at most STATUS_POST_LIMIT_MS; the
 * post is still made, so the Workspace learns of the interruption. Never
 * throws.
 *
 * @returns {Promise<"off" | "posted" | "failed">}
 */
export async function postBackupStatus({ env, status, drill = null, project, image, signal, logger, spawnProcess = spawn, ensureImage = ensureResticImage, removeContainerNamed }) {
  const tokenFile = statusPostTokenFile(env);
  if (tokenFile === null) {
    return "off";
  }
  const failed = (reason) => {
    logger.warn(`The backup status was not posted to the Workspace: ${reason}. The backup itself is not affected.`);
    return "failed";
  };
  const remove = removeContainerNamed ?? ((name) => ops.docker(["rm", "-f", name], { allowFailure: true, timeoutMs: REMOVE_TIMEOUT_MS }));
  try {
    if (!isMountablePath(tokenFile)) {
      return failed("CONFAB_BACKUP_STATUS_TOKEN_FILE must be an absolute path (no commas, quotes, or newlines)");
    }
    const problem = secretFileProblem(tokenFile, process.getuid());
    if (problem !== null) {
      return failed(`the status token file ${problem}`);
    }
    const { rendered, projectName } = project();
    const network = rendered?.networks?.backend?.name ?? `${projectName}_backend`;
    // A signal that lands during the check ends it without an answer: `--pull never` then decides.
    if (signal?.aborted !== true && !(await ensureImage({ image, signal, logger, spawnProcess })) && signal?.aborted !== true) {
      return failed(`the image ${image} is not on this host and could not be pulled`);
    }
    const name = `confab-status-post-${crypto.randomBytes(6).toString("hex")}`;
    const args = statusPostDockerArgs({ name, network, image, tokenFile, user: `${process.getuid()}:${process.getgid()}` });
    // Not aborted by the run's signal: the post has its own short limit, and an interrupted run is worth reporting.
    const result = await runHelperContainer({ args, name, timeoutMs: STATUS_POST_RUN_TIMEOUT_MS, input: JSON.stringify({ drill, status }), spawnProcess, removeContainerNamed: remove });
    // A docker run that failed can leave the container behind; one that was stopped is removed already.
    if (result.exitCode !== 0 && result.exitCode !== null && result.stoppedBy === null) {
      remove(name);
    }
    const reason = postProblem(result);
    if (reason !== null) {
      return failed(reason);
    }
    logger.info("The backup status was posted to the Workspace.");
    return "posted";
  } catch (error) {
    return failed(ops.formatError(error));
  }
}
