#!/usr/bin/env node
// Docker-backed test of the backup destinations (docs/deployment.md, "Backup
// destinations"): the real restic container, the real scripts/lib/restic.mjs,
// and scripts/backup-init-destination.mjs against an S3-compatible test server
// (versitygw, pinned by digest) and a local path. It needs a Docker daemon and
// nothing else: no Compose stack, no workerd, no cloud account, no network
// beyond Docker's default bridge on this machine.
//
// It proves, against real restic: init (idempotent, refuses a repository that
// is not Confab's, creates the password file without printing it); upload,
// listing comparison, and verification of fixture snapshots to an S3 and a
// local destination; deduplication (a second upload adds far less); retention
// (two snapshots under the default counts, one under keep-daily 1); a
// corrupted pack found by the verify step; and the failure codes for a wrong
// password, refused keys, an unreachable server, a missing local directory,
// and a held repository lock; that SIGTERM during an upload to a hung
// destination whose restic container does not answer SIGTERM exits with 143,
// removes that container by name, removes the backup lock, and records
// status.json; that SIGHUP to the whole process group with stdout and stderr
// closed (a dropped SSH session) does the same with 129; and that a workerd
// stop cut short while the container is still shutting down ends with the
// container running again. It also asserts that no secret
// reaches a log line (its own or a child run's), the status.json those runs
// wrote, or the docker argv of any restic run in this process, and that a
// failed destination leaves the local snapshots untouched and the next
// destination still running.
//
// Usage: pnpm test:backup-remote
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDestinationSettings, signalExitCode, uploadAndRecord, withBackupLock } from "./lib/backup-run.mjs";
import { initDestination } from "./lib/init-destination.mjs";
import { STATUS_FILE_NAME, parseStatus } from "./lib/backup-status.mjs";
import { parseDestinations } from "./lib/destination-config.mjs";
import * as ops from "./lib/ops.mjs";
import { buildDockerRunArgs, resticCommands, resticGlobalArgs } from "./lib/restic-commands.mjs";
import { ensureCacheDir, loadSecrets, openResticSession, runRestic, runStep, uploadToDestination } from "./lib/restic.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESTIC_IMAGE = ops.PINNED_IMAGES.restic;
const S3_IMAGE = "versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158";
const S3_PORT = 7070;
const PROJECT = "confab-remote-test";
const suffix = crypto.randomBytes(4).toString("hex");
const GATEWAY = `confab-remote-test-s3-${suffix}`;
const DRIVER = process.argv[2] === "--upload-driver" || process.argv[2] === "--init-driver";
const tmpDir = DRIVER ? "" : fs.mkdtempSync(path.join(tmpdir(), "confab-backup-remote-"));
const backupDir = path.join(tmpDir, "backups");
const logLines = [];
/** The docker argv of every restic run in this process, and every child run's output. */
const dockerArgvs = [];
const childOutput = [];

function recordingRun(options) {
  return runRestic({
    ...options,
    spawnProcess: (command, args, spawnOptions) => {
      dockerArgvs.push([command, ...args].join(" "));
      return spawn(command, args, spawnOptions);
    },
  });
}
const logger = {
  info: (message) => logLines.push(`info ${message}`),
  warn: (message) => logLines.push(`warn ${message}`),
  error: (message) => logLines.push(`error ${message}`),
};
const secrets = {
  accessKey: `AK${crypto.randomBytes(8).toString("hex")}`,
  secretKey: `SK${crypto.randomBytes(16).toString("hex")}`,
  password: crypto.randomBytes(24).toString("base64url"),
  wrongPassword: crypto.randomBytes(24).toString("base64url"),
  badAccessKey: `BAD${crypto.randomBytes(8).toString("hex")}`,
};
const startedContainers = [];
const imagesPresentBefore = new Map();
/** Every image ID on the host before the run: an image whose ID was already here is never removed. */
let imageIdsBefore = new Set();
let resticContainersBefore = new Set();
let failures = 0;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    process.stdout.write(`ok   ${name} (${Date.now() - started}ms)\n`);
  } catch (error) {
    failures += 1;
    process.stdout.write(`FAIL ${name}: ${ops.formatError(error)}\n`);
  }
}

function dockerQuiet(args, options = {}) {
  return spawnSync("docker", args, { encoding: "utf8", timeout: options.timeoutMs ?? 120_000, input: options.input });
}

function secretFile(name, content, mode = 0o600) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
  return file;
}

// ---- Fixture snapshots ------------------------------------------------------

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/** Builds a committed-snapshot-shaped directory: manifest.json, data/, config/. */
function makeSnapshot(id, createdAt, dataFiles) {
  const dir = path.join(backupDir, "nightly", id);
  fs.mkdirSync(path.join(dir, "data"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, "config"), { recursive: true, mode: 0o700 });
  const data = [];
  for (const [relative, content] of Object.entries(dataFiles)) {
    const target = path.join(dir, "data", ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    data.push({ path: relative, size: content.length, sha256: sha256(content) });
  }
  const env = Buffer.from("APP_URL=https://chat.example.com\n");
  fs.writeFileSync(path.join(dir, "config", "env"), env);
  const rendered = Buffer.from("{}\n");
  fs.writeFileSync(path.join(dir, "config", "compose.rendered.json"), rendered);
  const manifest = {
    schemaVersion: 1,
    kind: "nightly",
    id,
    createdAt,
    data: { files: data },
    config: {
      files: [{ storage: "config/env", size: env.length, sha256: sha256(env) }],
      renderedCompose: { storage: "config/compose.rendered.json", size: rendered.length, sha256: sha256(rendered) },
    },
  };
  fs.writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return { dir, manifest, manifestSize: fs.statSync(path.join(dir, "manifest.json")).size };
}

const bigFile = crypto.randomBytes(3 * 1024 * 1024);
const smallFile = crypto.randomBytes(2048);

function fixture(index, extra = {}) {
  const day = String(13 + index).padStart(2, "0");
  return makeSnapshot(`nightly-2026-12-${day}`, `2026-12-${day}T03:00:05.000Z`, {
    "confab-Workspace/workspace.sqlite": bigFile,
    "r2/blobs/one": smallFile,
    ...extra,
  });
}

// ---- Destinations -----------------------------------------------------------

function destinationEnv(overrides) {
  return {
    CONFAB_DESTINATIONS: "S3,LOCAL",
    CONFAB_DEST_S3_REPOSITORY: `s3:http://${gatewayIp}:${S3_PORT}/confab-test/repo`,
    CONFAB_DEST_S3_PASSWORD_FILE: files.password,
    CONFAB_DEST_S3_CREDENTIALS_FILE: files.credentials,
    CONFAB_DEST_S3_VERIFY_PERCENT: "100",
    CONFAB_DEST_LOCAL_REPOSITORY: localRepo,
    CONFAB_DEST_LOCAL_PASSWORD_FILE: files.localPassword,
    CONFAB_DEST_LOCAL_VERIFY_PERCENT: "100",
    ...overrides,
  };
}

function parsedDestinations(env) {
  const parsed = parseDestinations(env, { defaultResticImage: RESTIC_IMAGE, forbiddenRoots: [backupDir, PROJECT_ROOT] });
  assert(parsed.ok && parsed.rejected.length === 0, `test destinations are invalid: ${parsed.ok ? parsed.rejected.flatMap((entry) => entry.problems).join("; ") : parsed.problems.join("; ")}`);
  return new Map(parsed.settings.destinations.map((destination) => [destination.id, destination]));
}

function destinations(overrides = {}) {
  return parsedDestinations(destinationEnv(overrides));
}

function session(destination, snapshotDir = null) {
  const loaded = loadSecrets(destination);
  assert(loaded.problems.length === 0, `secrets for ${destination.id}: ${loaded.problems.join("; ")}`);
  return openResticSession({ destination, image: RESTIC_IMAGE, backupDir, credentials: loaded.credentials, snapshotDir, run: recordingRun });
}

function upload(destination, snapshot, { weekday = 1, probeTimeoutMs = 25_000 } = {}) {
  return uploadToDestination({
    session: session(destination, snapshot.dir),
    manifest: snapshot.manifest,
    manifestSize: snapshot.manifestSize,
    projectName: PROJECT,
    mode: "quiesced",
    weekday,
    probeTimeoutMs,
    logger,
  });
}

/** A probe timeout long enough for restic to print its first retry line, which names the cause. */
const SHORT_PROBE_MS = 8_000;

async function resticSnapshotCount(destination) {
  const listed = await runStep(session(destination), resticCommands.snapshots(destination), { timeoutMs: 120_000 });
  assert(listed.ok, "could not list the repository's snapshots");
  return listed.value.length;
}

/**
 * Runs init in a child process through the same loader and initDestination
 * the script uses; only the lookup of the running Compose stack is replaced,
 * by PROJECT and a data volume path of the test's own.
 */
function runInit(id, { env = destinationEnv(), projectName = PROJECT, allowOtherInstall = false } = {}) {
  const job = path.join(tmpDir, `init-${crypto.randomBytes(4).toString("hex")}.json`);
  fs.writeFileSync(job, JSON.stringify({ id, env, projectName, allowOtherInstall, backupDir, dataVolume: path.join(tmpDir, "data-volume") }), { mode: 0o600 });
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--init-driver", job], { encoding: "utf8", timeout: 300_000 });
  childOutput.push(result.stdout, result.stderr);
  return result;
}

/** Flipped, not set to a fixed value: a pack is encrypted, so in 1 of 256 it would hold that value already. */
const FLIPPED_BYTE = 40;

/** Flips one byte in the largest pack file under `<repo>/data`. */
function corruptLargestPack(listPacks, patch) {
  const packs = listPacks();
  assert(packs.length > 0, "the repository has no pack files to corrupt");
  patch(packs.sort((a, b) => b.size - a.size)[0].path);
}

// ---- Setup ------------------------------------------------------------------

let gatewayIp = "";
let localRepo = "";
const files = {};

function listLocalPacks(repo) {
  const out = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push({ path: full, size: fs.statSync(full).size });
    }
  };
  visit(path.join(repo, "data"));
  return out;
}

async function startGateway() {
  const started = dockerQuiet([
    "run", "-d", "--name", GATEWAY, "--tmpfs", "/gw:rw,mode=1777,size=512m",
    "-e", `ROOT_ACCESS_KEY_ID=${secrets.accessKey}`, "-e", `ROOT_SECRET_ACCESS_KEY=${secrets.secretKey}`,
    S3_IMAGE, "--quiet", "posix", "/gw",
  ]);
  assert(started.status === 0, `could not start the S3 test server: ${started.stderr.trim().split("\n").pop()}`);
  startedContainers.push(GATEWAY);
  const inspected = dockerQuiet(["inspect", "-f", "{{.NetworkSettings.Networks.bridge.IPAddress}}", GATEWAY]);
  gatewayIp = inspected.stdout.trim();
  assert(/^\d+\.\d+\.\d+\.\d+$/.test(gatewayIp), "the S3 test server has no bridge address");
  await ops.poll(async () => {
    try {
      await ops.fetchUrl(`http://${gatewayIp}:${S3_PORT}/`, { timeoutMs: 1000 });
      return true;
    } catch {
      return false;
    }
  }, "the S3 test server to answer", 30_000, 500);
  // restic retries a missing bucket for 15 minutes, so the bucket exists first, as the docs tell an operator.
  const bucket = dockerQuiet(["exec", GATEWAY, "mkdir", "/gw/confab-test"]);
  assert(bucket.status === 0, "could not create the test bucket");
}

/**
 * Starts a second S3 test server and freezes it with `docker pause`: the
 * kernel still accepts TCP connections to it, and nothing ever answers.
 */
let hungServers = 0;
async function startHungServer() {
  hungServers += 1;
  const name = `confab-remote-test-hang-${suffix}-${hungServers}`;
  const started = dockerQuiet(["run", "-d", "--name", name, "--tmpfs", "/gw:rw,mode=1777,size=16m", "-e", `ROOT_ACCESS_KEY_ID=${secrets.accessKey}`, "-e", `ROOT_SECRET_ACCESS_KEY=${secrets.secretKey}`, S3_IMAGE, "--quiet", "posix", "/gw"]);
  assert(started.status === 0, "could not start the server to hang");
  startedContainers.push(name);
  const ip = dockerQuiet(["inspect", "-f", "{{.NetworkSettings.Networks.bridge.IPAddress}}", name]).stdout.trim();
  await ops.poll(async () => {
    try {
      await ops.fetchUrl(`http://${ip}:${S3_PORT}/`, { timeoutMs: 1000 });
      return true;
    } catch {
      return false;
    }
  }, "the server to hang to answer once", 30_000, 500);
  assert(dockerQuiet(["pause", name]).status === 0, "could not pause the server");
  return ip;
}

function resticContainers() {
  return dockerQuiet(["ps", "-aq", "--filter", "name=confab-restic-"]).stdout.trim().split("\n").filter(Boolean);
}

/**
 * Runs this file as the upload driver in a child process, as a backup run
 * would after its local snapshot. `detached` gives it its own process group,
 * so a signal can go to the group as a terminal hangup sends it.
 */
function startUploadDriver(snapshot, env, { detached = false } = {}) {
  const job = path.join(tmpDir, `driver-${crypto.randomBytes(4).toString("hex")}.json`);
  fs.writeFileSync(job, JSON.stringify({ backupDir, dataVolume: path.join(tmpDir, "data-volume"), snapshotDir: snapshot.dir, env }), { mode: 0o600 });
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--upload-driver", job], { stdio: ["ignore", "pipe", "pipe"], detached });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) =>
    child.on("close", (code, signal) => {
      childOutput.push(output);
      resolve({ code, signal });
    }),
  );
  return { child, exited, output: () => output };
}

/**
 * The upload driver: the same lock, settings, uploads, and status write that
 * scripts/backup.mjs runs once its local snapshot is committed.
 */
/** The init driver: scripts/backup-init-destination.mjs after it has found the install. */
async function initDriver(jobFile) {
  const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  const initLogger = ops.createLogger("init-destination");
  try {
    const loaded = loadDestinationSettings({ config: { backupDir: job.backupDir, repoRoot: PROJECT_ROOT }, dataMount: { hostPath: job.dataVolume }, env: job.env, withSecrets: false });
    if (!loaded.ok) {
      throw new Error(loaded.problems.join("; "));
    }
    const rejected = loaded.rejected.find((entry) => entry.id === job.id);
    if (rejected !== undefined) {
      throw new Error(rejected.problems.join("; "));
    }
    const destination = loaded.settings.destinations.find((entry) => entry.id === job.id);
    await initDestination({ destination, image: loaded.settings.resticImage, backupDir: job.backupDir, projectName: job.projectName, allowOtherInstall: job.allowOtherInstall, logger: initLogger });
  } catch (error) {
    initLogger.error(ops.formatError(error));
    process.exitCode = 1;
  }
}

async function uploadDriver(jobFile) {
  const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  const driverLogger = ops.createLogger("upload-driver");
  const manifest = JSON.parse(fs.readFileSync(path.join(job.snapshotDir, "manifest.json"), "utf8"));
  const { value: attempts, interruptedBy } = await withBackupLock({ backupDir: job.backupDir, purpose: "test upload", logger: driverLogger }, async ({ lock, signal }) => {
    const loaded = loadDestinationSettings({ config: { backupDir: job.backupDir, repoRoot: PROJECT_ROOT }, dataMount: { hostPath: job.dataVolume }, env: job.env });
    if (!loaded.ok || loaded.rejected.length > 0) {
      throw new Error(loaded.ok ? loaded.rejected.flatMap((entry) => entry.problems).join("; ") : loaded.problems.join("; "));
    }
    return uploadAndRecord({
      lock,
      signal,
      settings: loaded.settings,
      backupDir: job.backupDir,
      snapshot: { dir: job.snapshotDir, manifest, mode: "quiesced" },
      local: { outcome: "ok", snapshotId: manifest.id, bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      projectName: PROJECT,
      weekday: 1,
      logger: driverLogger,
    });
  });
  process.exitCode = interruptedBy !== null ? signalExitCode(interruptedBy) : attempts.some((attempt) => attempt.outcome === "failed") ? 1 : 0;
}

async function main() {
  ops.assertDockerAvailable();
  const ids = dockerQuiet(["image", "ls", "--all", "--no-trunc", "--format", "{{.ID}}"]);
  assert(ids.status === 0, "could not list the host's images");
  imageIdsBefore = new Set(ids.stdout.split("\n").filter(Boolean));
  for (const image of [RESTIC_IMAGE, S3_IMAGE]) {
    imagesPresentBefore.set(image, dockerQuiet(["image", "inspect", image]).status === 0);
  }
  resticContainersBefore = new Set(resticContainers());
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  localRepo = path.join(tmpDir, "repo-local");
  fs.mkdirSync(localRepo, { mode: 0o700 });
  files.password = secretFile("s3.password", `${secrets.password}\n`);
  files.wrongPassword = secretFile("wrong.password", `${secrets.wrongPassword}\n`);
  files.localPassword = path.join(tmpDir, "local.password"); // created by init
  files.credentials = secretFile("s3.credentials", `AWS_ACCESS_KEY_ID=${secrets.accessKey}\nAWS_SECRET_ACCESS_KEY=${secrets.secretKey}\n`);
  files.badCredentials = secretFile("bad.credentials", `AWS_ACCESS_KEY_ID=${secrets.badAccessKey}\nAWS_SECRET_ACCESS_KEY=${secrets.secretKey}\n`);

  await step("start the pinned S3 test server on Docker's default bridge", startGateway);
  if (failures > 0) {
    return;
  }

  await step("init creates both repositories, makes the local password file 0600, and prints no secret", () => {
    const s3 = runInit("S3");
    assert(s3.status === 0, `init S3 exited ${s3.status}: ${s3.stderr}`);
    const local = runInit("LOCAL");
    assert(local.status === 0, `init LOCAL exited ${local.status}: ${local.stderr}`);
    assert((fs.statSync(files.localPassword).mode & 0o777) === 0o600, "the created password file is not mode 0600");
    const created = fs.readFileSync(files.localPassword, "utf8").trim();
    assert(created.length >= 40, "the created password is too short");
    const output = `${s3.stdout}${s3.stderr}${local.stdout}${local.stderr}`;
    for (const secret of [created, secrets.password, secrets.secretKey, secrets.accessKey]) {
      assert(!output.includes(secret), "init printed a secret");
    }
    assert(output.includes(files.localPassword) && /not this host/.test(output), "init did not say where the password is and to copy it off the host");
  });

  await step("init is idempotent and refuses a repository that holds foreign snapshots", async () => {
    const again = runInit("S3");
    assert(again.status === 0 && /Nothing to do/.test(again.stdout), `second init: ${again.stdout}${again.stderr}`);
    const foreignRepo = path.join(tmpDir, "repo-foreign");
    fs.mkdirSync(foreignRepo, { mode: 0o700 });
    const foreign = parsedDestinations({
      CONFAB_DESTINATIONS: "FOREIGN",
      CONFAB_DEST_FOREIGN_REPOSITORY: foreignRepo,
      CONFAB_DEST_FOREIGN_PASSWORD_FILE: files.password,
    }).get("FOREIGN");
    const sample = fixture(9);
    const foreignSession = session(foreign, sample.dir);
    assert((await runStep(foreignSession, resticCommands.init(foreign), { timeoutMs: 120_000 })).ok, "could not create the foreign repository");
    const foreignBackup = { stage: "backup", args: [...resticGlobalArgs(foreign), "backup", "--tag", "someone-else", "/snapshot"], reader: resticCommands.probe(foreign).reader };
    assert((await runStep(foreignSession, foreignBackup, { mount: true, timeoutMs: 120_000 })).ok, "could not add a foreign snapshot");
    const refused = runInit("FOREIGN", {
      env: { CONFAB_DESTINATIONS: "FOREIGN", CONFAB_DEST_FOREIGN_REPOSITORY: foreignRepo, CONFAB_DEST_FOREIGN_PASSWORD_FILE: files.password },
    });
    assert(refused.status === 1 && /not Confab's/.test(refused.stderr), `foreign init: ${refused.status} ${refused.stderr}`);
  });

  const snapshots = [fixture(0), fixture(1, { "r2/blobs/two": crypto.randomBytes(1024) }), fixture(2, { "r2/blobs/three": crypto.randomBytes(1024) })];
  const first = {};

  await step("upload to the S3 and local destinations: ok, listed, verified", async () => {
    const dests = destinations();
    for (const id of ["S3", "LOCAL"]) {
      const attempt = await upload(dests.get(id), snapshots[0]);
      assert(attempt.outcome === "ok", `${id}: ${attempt.failureCode}`);
      assert(attempt.resticSnapshot !== null && attempt.verifiedAt !== null && typeof attempt.bytes === "number", `${id}: attempt is incomplete`);
      first[id] = attempt;
    }
  });

  await step("init refuses a repository that holds another install's snapshots unless told otherwise", () => {
    const refused = runInit("LOCAL", { projectName: "another-install" });
    assert(refused.status === 1 && /another Confab install/.test(refused.stderr), `other-install init: ${refused.status} ${refused.stderr}`);
    const allowed = runInit("LOCAL", { projectName: "another-install", allowOtherInstall: true });
    assert(allowed.status === 0 && /Nothing to do/.test(allowed.stdout), `allowed init: ${allowed.status} ${allowed.stderr}`);
  });

  await step("a second upload deduplicates and the default retention keeps both", async () => {
    const dests = destinations();
    for (const id of ["S3", "LOCAL"]) {
      const attempt = await upload(dests.get(id), snapshots[1]);
      assert(attempt.outcome === "ok", `${id}: ${attempt.failureCode}`);
      assert(attempt.bytes < first[id].bytes / 5, `${id}: the second upload added ${attempt.bytes} bytes after ${first[id].bytes}`);
      assert((await resticSnapshotCount(dests.get(id))) === 2, `${id}: expected 2 restic snapshots`);
    }
  });

  await step("keep-daily 1 leaves one restic snapshot, pruned on its weekday", async () => {
    const dests = destinations({
      CONFAB_DEST_S3_KEEP_DAILY: "1", CONFAB_DEST_S3_KEEP_WEEKLY: "0", CONFAB_DEST_S3_KEEP_MONTHLY: "0",
      CONFAB_DEST_LOCAL_KEEP_DAILY: "1", CONFAB_DEST_LOCAL_KEEP_WEEKLY: "0", CONFAB_DEST_LOCAL_KEEP_MONTHLY: "0",
    });
    for (const id of ["S3", "LOCAL"]) {
      const attempt = await upload(dests.get(id), snapshots[2], { weekday: 7 });
      assert(attempt.outcome === "ok", `${id}: ${attempt.failureCode}`);
      assert((await resticSnapshotCount(dests.get(id))) === 1, `${id}: expected 1 restic snapshot`);
    }
  });

  await step("a wrong password is wrong_password", async () => {
    const dest = destinations({ CONFAB_DEST_S3_PASSWORD_FILE: files.wrongPassword }).get("S3");
    const attempt = await upload(dest, snapshots[2]);
    assert(attempt.outcome === "failed" && attempt.failureCode === "wrong_password", `got ${attempt.failureCode}`);
  });

  await step("refused bucket keys are auth_failed", async () => {
    const dest = destinations({ CONFAB_DEST_S3_CREDENTIALS_FILE: files.badCredentials }).get("S3");
    const attempt = await upload(dest, snapshots[2], { probeTimeoutMs: SHORT_PROBE_MS });
    assert(attempt.outcome === "failed" && attempt.failureCode === "auth_failed", `got ${attempt.failureCode}`);
  });

  await step("a refused connection is repository_unreachable, leaves the local snapshots intact, and the next destination still runs", async () => {
    const before = snapshots.map((snapshot) => ops.sha256File(path.join(snapshot.dir, "manifest.json")));
    const refused = destinations({ CONFAB_DEST_S3_REPOSITORY: `s3:http://${gatewayIp}:9/confab-test/repo` }).get("S3");
    const attempts = [await upload(refused, snapshots[2], { probeTimeoutMs: SHORT_PROBE_MS }), await upload(destinations().get("LOCAL"), fixture(4))];
    assert(attempts[0].outcome === "failed" && attempts[0].failureCode === "repository_unreachable", `refused: ${attempts[0].failureCode}`);
    assert(attempts[1].outcome === "ok", `the next destination: ${attempts[1].failureCode}`);
    const after = snapshots.map((snapshot) => ops.sha256File(path.join(snapshot.dir, "manifest.json")));
    assert(JSON.stringify(before) === JSON.stringify(after), "a local snapshot changed");
    for (const snapshot of snapshots) {
      assert(fs.existsSync(path.join(snapshot.dir, "data")), "a local snapshot lost its data");
    }
  });

  await step("a missing local directory and an uninitialised location are repository_unreachable", async () => {
    const missing = destinations({ CONFAB_DEST_LOCAL_REPOSITORY: path.join(tmpDir, "no-such-dir") }).get("LOCAL");
    const gone = await upload(missing, snapshots[2]);
    assert(gone.outcome === "failed" && gone.failureCode === "repository_unreachable", `missing dir: ${gone.failureCode}`);
    const empty = path.join(tmpDir, "repo-empty");
    fs.mkdirSync(empty, { mode: 0o700 });
    const uninitialised = await upload(destinations({ CONFAB_DEST_LOCAL_REPOSITORY: empty }).get("LOCAL"), snapshots[2]);
    assert(uninitialised.failureCode === "repository_unreachable", `empty dir: ${uninitialised.failureCode}`);
  });

  await step("a held repository lock is repository_locked", async () => {
    const dest = destinations().get("LOCAL");
    const name = `confab-remote-test-holder-${suffix}`;
    const args = buildDockerRunArgs(dest, {
      image: RESTIC_IMAGE, name, uid: process.getuid(), gid: process.getgid(), cacheDir: ensureCacheDir(backupDir, dest),
      resticArgs: [...resticGlobalArgs(dest), "backup", "--stdin-from-command", "--stdin-filename", "hold", "--", "sleep", "90"],
    });
    startedContainers.push(name);
    const holder = spawn("docker", args, { stdio: "ignore" });
    try {
      await ops.poll(() => (dockerQuiet(["ps", "-q", "--filter", `name=${name}`]).stdout.trim() !== "" ? true : undefined), "the lock holder to start", 30_000, 500);
      await ops.sleep(4000);
      const attempt = await upload(dest, snapshots[2]);
      assert(attempt.outcome === "failed" && attempt.failureCode === "repository_locked", `got ${attempt.failureCode}`);
    } finally {
      dockerQuiet(["rm", "-f", name]);
      holder.kill();
      // A killed run leaves its lock until restic's stale-lock timeout; clear it so later steps are about something else.
      fs.rmSync(path.join(localRepo, "locks"), { recursive: true, force: true });
      fs.mkdirSync(path.join(localRepo, "locks"), { mode: 0o700 });
    }
  });

  await step("a corrupted pack is found by the verify step on both destinations", async () => {
    // Repositories of its own, so no other step depends on this one's damage.
    const corruptLocal = path.join(tmpDir, "repo-corrupt-local");
    fs.mkdirSync(corruptLocal, { mode: 0o700 });
    const dests = destinations({ CONFAB_DEST_S3_REPOSITORY: `s3:http://${gatewayIp}:${S3_PORT}/confab-test/corrupt`, CONFAB_DEST_LOCAL_REPOSITORY: corruptLocal });
    for (const id of ["S3", "LOCAL"]) {
      assert((await runStep(session(dests.get(id)), resticCommands.init(dests.get(id)), { timeoutMs: 120_000 })).ok, `could not create the ${id} repository to corrupt`);
      const seeded = await upload(dests.get(id), snapshots[0]);
      assert(seeded.outcome === "ok", `${id}: the first upload failed with ${seeded.failureCode}`);
    }
    const followUp = fixture(3, { "r2/blobs/four": crypto.randomBytes(4096) });
    const flip = (file) => {
      fs.chmodSync(file, 0o600);
      const handle = fs.openSync(file, "r+");
      const byte = Buffer.alloc(1);
      fs.readSync(handle, byte, 0, 1, FLIPPED_BYTE);
      fs.writeSync(handle, Buffer.from([byte[0] ^ 0xff]), 0, 1, FLIPPED_BYTE);
      fs.closeSync(handle);
    };
    corruptLargestPack(() => listLocalPacks(corruptLocal), flip);
    const local = await upload(dests.get("LOCAL"), followUp);
    assert(local.outcome === "failed" && local.failureCode === "verify_failed", `local: ${local.failureCode}`);
    corruptLargestPack(
      () => {
        const listed = dockerQuiet(["exec", GATEWAY, "find", "/gw/confab-test/corrupt/data", "-type", "f", "-exec", "stat", "-c", "%s %n", "{}", "+"]);
        return listed.stdout.trim().split("\n").filter(Boolean).map((line) => ({ size: Number(line.split(" ")[0]), path: line.slice(line.indexOf(" ") + 1) }));
      },
      (file) => {
        const read = dockerQuiet(["exec", GATEWAY, "od", "-An", "-tu1", "-j", String(FLIPPED_BYTE), "-N", "1", file]);
        assert(read.status === 0 && /^\s*\d+\s*$/.test(read.stdout), "could not read a pack on the S3 server");
        const flipped = (Number(read.stdout) ^ 0xff).toString(8).padStart(3, "0");
        const patched = dockerQuiet(["exec", GATEWAY, "sh", "-c", `printf '\\${flipped}' | dd of='${file}' bs=1 seek=${FLIPPED_BYTE} conv=notrunc 2>/dev/null`]);
        assert(patched.status === 0, "could not corrupt a pack on the S3 server");
      },
    );
    const remote = await upload(dests.get("S3"), followUp);
    assert(remote.outcome === "failed" && remote.failureCode === "verify_failed", `s3: ${remote.failureCode}`);
  });

  await step("SIGTERM during an upload whose restic container ignores it: exit 143, container removed by name, no lock, status recorded, next run succeeds", async () => {
    const hangIp = await startHungServer();
    const snapshot = fixture(5);
    const manifestHash = ops.sha256File(path.join(snapshot.dir, "manifest.json"));
    const hungEnv = destinationEnv({
      CONFAB_DESTINATIONS: "LOCAL,HANG",
      CONFAB_DEST_HANG_REPOSITORY: `s3:http://${hangIp}:${S3_PORT}/confab-test/repo`,
      CONFAB_DEST_HANG_PASSWORD_FILE: files.password,
      CONFAB_DEST_HANG_CREDENTIALS_FILE: files.credentials,
    });
    delete hungEnv.CONFAB_DEST_S3_REPOSITORY;
    delete hungEnv.CONFAB_DEST_S3_PASSWORD_FILE;
    delete hungEnv.CONFAB_DEST_S3_CREDENTIALS_FILE;
    delete hungEnv.CONFAB_DEST_S3_VERIFY_PERCENT;

    const driver = startUploadDriver(snapshot, hungEnv);
    await ops.poll(() => (/Destination LOCAL: .* uploaded and verified/.test(driver.output()) ? true : undefined), "the LOCAL upload to finish", 120_000, 200);
    const [hangContainer] = await ops.poll(() => (resticContainers().length > 0 ? resticContainers() : undefined), "the HANG destination's restic container to start", 30_000, 200);
    await ops.sleep(1500);
    // Stop restic itself (SIGSTOP from the host; it runs as this user). It cannot act on the SIGTERM
    // the docker client forwards, so it never exits and --rm never fires: only the run's own
    // `docker rm -f` by name can remove it. (`docker pause` does not do this: Docker unpauses a
    // container to deliver a signal.)
    const hostPid = Number(dockerQuiet(["inspect", "--format", "{{.State.Pid}}", hangContainer]).stdout.trim());
    assert(Number.isSafeInteger(hostPid) && hostPid > 1, "could not find the restic container's process");
    process.kill(hostPid, "SIGSTOP");
    const signalledAt = Date.now();
    driver.child.kill("SIGTERM");
    const exit = await driver.exited;
    const exitMs = Date.now() - signalledAt;
    assert(exit.code === signalExitCode("SIGTERM"), `the run exited ${exit.code} (signal ${exit.signal}), not ${signalExitCode("SIGTERM")}`);
    assert(exitMs < 30_000, `the run took ${exitMs}ms to exit after SIGTERM`);
    process.stdout.write(`     the run exited ${exit.code} ${exitMs}ms after SIGTERM\n`);
    assert(dockerQuiet(["inspect", hangContainer]).status !== 0, `the stopped restic container ${hangContainer} is still there`);
    assert(resticContainers().length === 0, "a restic container is still there");
    assert(!fs.existsSync(path.join(backupDir, ".backup.lock")), "the backup lock is still there");
    const status = parseStatus(fs.readFileSync(path.join(backupDir, STATUS_FILE_NAME), "utf8"));
    assert(status?.destinations.LOCAL?.lastOutcome === "ok", `status.json LOCAL: ${JSON.stringify(status?.destinations.LOCAL)}`);
    assert(status?.destinations.HANG?.failureCode === "interrupted", `status.json HANG: ${JSON.stringify(status?.destinations.HANG)}`);
    assert(ops.sha256File(path.join(snapshot.dir, "manifest.json")) === manifestHash && fs.existsSync(path.join(snapshot.dir, "data")), "the local snapshot changed");

    const healthyEnv = { ...hungEnv, CONFAB_DEST_HANG_REPOSITORY: `s3:http://${gatewayIp}:${S3_PORT}/confab-test/repo` };
    const next = startUploadDriver(snapshot, healthyEnv);
    const nextExit = await next.exited;
    assert(nextExit.code === 0, `the next run exited ${nextExit.code}`);
    const nextStatus = parseStatus(fs.readFileSync(path.join(backupDir, STATUS_FILE_NAME), "utf8"));
    assert(nextStatus?.destinations.HANG?.lastOutcome === "ok" && nextStatus.destinations.LOCAL?.lastOutcome === "ok", "the next run's status.json is not ok for both");
  });

  await step("SIGHUP to the process group with stdout and stderr closed: exit 129, no container, no lock, status recorded", async () => {
    const hangIp = await startHungServer();
    const snapshot = fixture(6);
    const hupEnv = {
      CONFAB_DESTINATIONS: "HANG",
      CONFAB_DEST_HANG_REPOSITORY: `s3:http://${hangIp}:${S3_PORT}/confab-test/repo`,
      CONFAB_DEST_HANG_PASSWORD_FILE: files.password,
      CONFAB_DEST_HANG_CREDENTIALS_FILE: files.credentials,
    };
    const driver = startUploadDriver(snapshot, hupEnv, { detached: true });
    await ops.poll(() => (resticContainers().length > 0 ? true : undefined), "the HANG destination's restic container to start", 60_000, 200);
    await ops.sleep(1000);
    // The terminal is gone: every later write fails with EPIPE.
    driver.child.stdout.destroy();
    driver.child.stderr.destroy();
    await ops.sleep(300);
    const signalledAt = Date.now();
    process.kill(-driver.child.pid, "SIGHUP");
    const exit = await driver.exited;
    const exitMs = Date.now() - signalledAt;
    assert(exit.code === signalExitCode("SIGHUP"), `the run exited ${exit.code} (signal ${exit.signal}), not ${signalExitCode("SIGHUP")}`);
    assert(exitMs < 30_000, `the run took ${exitMs}ms to exit after SIGHUP`);
    process.stdout.write(`     the run exited ${exit.code} ${exitMs}ms after SIGHUP to its process group\n`);
    assert(resticContainers().length === 0, "a restic container is still there");
    assert(!fs.existsSync(path.join(backupDir, ".backup.lock")), "the backup lock is still there");
    const status = parseStatus(fs.readFileSync(path.join(backupDir, STATUS_FILE_NAME), "utf8"));
    assert(status?.destinations.HANG?.failureCode === "interrupted", `status.json HANG: ${JSON.stringify(status?.destinations.HANG)}`);
  });

  await step("a workerd stop cut short while the container is still shutting down: the container is running again afterwards", async () => {
    const name = `confab-remote-test-slow-${suffix}`;
    // Exits 0 three seconds after SIGTERM, as a workerd that is still draining would, and touches a marker
    // the moment the signal arrives, so the test waits for that instead of a guess at how long docker takes.
    const started = dockerQuiet(["run", "-d", "--name", name, "--pull", "never", "--entrypoint", "/bin/sh", RESTIC_IMAGE, "-c", "trap 'touch /tmp/term-received; sleep 3; exit 0' TERM; while true; do sleep 0.2; done"]);
    assert(started.status === 0, `could not start the slow-stopping container: ${started.stderr.trim().split("\n").pop()}`);
    startedContainers.push(name);
    const containerId = started.stdout.trim();
    const running = () => ops.inspectContainer(containerId)?.State?.Running === true;
    const termReceived = () => dockerQuiet(["exec", containerId, "test", "-f", "/tmp/term-received"]).status === 0;
    /** Starts `docker stop`, then kills the client once the container has the signal, as systemd's SIGTERM to the unit's cgroup does. */
    const cutShortStop = async () => {
      assert(dockerQuiet(["exec", containerId, "rm", "-f", "/tmp/term-received"]).status === 0, "could not clear the marker");
      const client = spawn("docker", ["stop", "-t", "15", containerId], { stdio: "ignore" });
      await ops.poll(() => (termReceived() ? true : undefined), "the container to receive SIGTERM", 30_000, 50);
      client.kill("SIGTERM");
      await new Promise((resolve) => client.on("close", resolve));
    };

    // Before the fix: the restart came at once, saw Running, did nothing, and the container exited a moment later.
    await cutShortStop();
    assert(running(), "the container had already exited when the stop client died; the race this step needs did not happen");
    ops.startWorkerdContainer({ containerId, logger });
    await ops.poll(() => (running() ? undefined : true), "the container to finish stopping", 30_000, 100);
    assert(!running(), "the container kept running after the cut-short stop; the step cannot show the race");
    process.stdout.write("     an immediate restart left the container exited (the old behaviour)\n");

    ops.startWorkerdContainer({ containerId, logger });
    await ops.waitForContainerRunning({ containerId, timeoutMs: 15_000 });
    await cutShortStop();
    assert(running(), "the container had already exited when the stop client died");
    const settleStarted = Date.now();
    await ops.settleAndStartWorkerd({ containerId, graceSeconds: 15, logger });
    await ops.waitForContainerRunning({ containerId, timeoutMs: 15_000, settleMs: 5000 });
    const finishedAt = ops.inspectContainer(containerId)?.State?.FinishedAt ?? "";
    assert(Date.parse(finishedAt) >= settleStarted - 1000, `the container did not stop and start again (FinishedAt ${finishedAt})`);
    process.stdout.write(`     settleAndStartWorkerd waited ${Date.now() - settleStarted - 5000}ms for the stop to finish, then started it; still running 5 s later\n`);
  });

  await step("a stopped S3 server is repository_unreachable", async () => {
    assert(dockerQuiet(["stop", "-t", "2", GATEWAY]).status === 0, "could not stop the S3 test server");
    const attempt = await upload(destinations().get("S3"), snapshots[2], { probeTimeoutMs: SHORT_PROBE_MS });
    assert(attempt.outcome === "failed" && attempt.failureCode === "repository_unreachable", `got ${attempt.failureCode}`);
  });

  await step("no secret reached a log line, a status file, or a container's arguments", () => {
    // status.json as the SIGTERM step's real runs left it.
    const statusText = fs.readFileSync(path.join(backupDir, STATUS_FILE_NAME), "utf8");
    assert(parseStatus(statusText) !== null, "status.json is missing or invalid");
    assert(dockerArgvs.length >= 20 && dockerArgvs.every((argv) => argv.startsWith("docker run ")), `recorded ${dockerArgvs.length} docker runs`);
    const created = fs.readFileSync(files.localPassword, "utf8").trim();
    const places = { "a log line": logLines.join("\n"), "a child run's output": childOutput.join("\n"), "status.json": statusText, "a docker argv": dockerArgvs.join("\n") };
    for (const [place, text] of Object.entries(places)) {
      for (const secret of [secrets.password, secrets.wrongPassword, secrets.secretKey, secrets.accessKey, secrets.badAccessKey, created]) {
        assert(!text.includes(secret), `a secret appears in ${place}`);
      }
    }
    assert(logLines.some((line) => line.includes("repository_unreachable")), "no failure was logged");
    // restic's own words never reach a log: the lines are ours, built from codes and hints.
    assert(!logLines.some((line) => /retrying after|Stat\(|dial tcp|minio/i.test(line)), "restic's output reached a log line");
  });
}

function cleanup() {
  // Any restic container this run left (a failed step can leave one) goes too; one that was here before stays.
  for (const name of [...startedContainers, ...resticContainers().filter((id) => !resticContainersBefore.has(id))]) {
    dockerQuiet(["unpause", name]);
    dockerQuiet(["rm", "-f", name]);
  }
  // Remove only an image this run pulled: absent by reference before, and its ID not on the host before
  // under any name. It is removed by digest alone, so no tag that was here before is touched.
  for (const [image, present] of imagesPresentBefore) {
    const id = dockerQuiet(["image", "inspect", "--format", "{{.Id}}", image]).stdout.trim();
    if (!present && id !== "" && !imageIdsBefore.has(id)) {
      dockerQuiet(["rmi", image.replace(/:[^/@]+@/, "@")]);
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

if (process.argv[2] === "--init-driver") {
  await initDriver(process.argv[3]);
} else if (DRIVER) {
  await uploadDriver(process.argv[3]);
} else {
  try {
    await main();
  } catch (error) {
    failures += 1;
    process.stdout.write(`FAIL setup: ${ops.formatError(error)}\n`);
  } finally {
    cleanup();
  }
  if (failures > 0) {
    process.stdout.write(`${failures} step(s) failed.\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("All backup destination checks passed.\n");
  }
}
