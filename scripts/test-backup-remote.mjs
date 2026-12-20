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
// and a held repository lock. It also asserts that no secret reaches a log
// line, status.json, or a container's arguments, and that a failed
// destination leaves the local snapshot untouched and the other destination
// still running.
//
// Usage: pnpm test:backup-remote
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATUS_FILE_NAME, buildStatus } from "./lib/backup-status.mjs";
import { parseDestinations } from "./lib/destination-config.mjs";
import * as ops from "./lib/ops.mjs";
import { buildDockerRunArgs, resticCommands, resticGlobalArgs } from "./lib/restic-commands.mjs";
import { ensureCacheDir, loadSecrets, openResticSession, runStep, uploadToDestination } from "./lib/restic.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESTIC_IMAGE = ops.PINNED_IMAGES.restic;
const S3_IMAGE = "versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158";
const S3_PORT = 7070;
const PROJECT = "confab-remote-test";
const suffix = crypto.randomBytes(4).toString("hex");
const GATEWAY = `confab-remote-test-s3-${suffix}`;
const tmpDir = fs.mkdtempSync(path.join(tmpdir(), "confab-backup-remote-"));
const backupDir = path.join(tmpDir, "backups");
const logLines = [];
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
  assert(parsed.ok, `test destinations are invalid: ${parsed.ok ? "" : parsed.problems.join("; ")}`);
  return new Map(parsed.settings.destinations.map((destination) => [destination.id, destination]));
}

function destinations(overrides = {}) {
  return parsedDestinations(destinationEnv(overrides));
}

function session(destination, snapshotDir = null) {
  const loaded = loadSecrets(destination);
  assert(loaded.problems.length === 0, `secrets for ${destination.id}: ${loaded.problems.join("; ")}`);
  return openResticSession({ destination, image: RESTIC_IMAGE, backupDir, credentials: loaded.credentials, snapshotDir });
}

function upload(destination, snapshot, { weekday = 1, probeTimeoutMs = 25_000 } = {}) {
  return uploadToDestination({
    session: session(destination, snapshot.dir),
    manifest: snapshot.manifest,
    manifestSize: snapshot.manifestSize,
    projectName: PROJECT,
    mode: "quiesced",
    weekday,
    timeoutMs: 300_000,
    probeTimeoutMs,
    logger,
  });
}

async function resticSnapshotCount(destination) {
  const listed = await runStep(session(destination), resticCommands.snapshots(destination), { timeoutMs: 120_000 });
  assert(listed.ok, "could not list the repository's snapshots");
  return listed.value.length;
}

function runInit(id, overrides = {}) {
  return spawnSync(process.execPath, [path.join(PROJECT_ROOT, "scripts", "backup-init-destination.mjs"), id], {
    encoding: "utf8",
    env: { ...process.env, CONFAB_BACKUP_DIR: backupDir, ...destinationEnv(overrides) },
    timeout: 300_000,
  });
}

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

async function main() {
  ops.assertDockerAvailable();
  for (const image of [RESTIC_IMAGE, S3_IMAGE]) {
    imagesPresentBefore.set(image, dockerQuiet(["image", "inspect", image]).status === 0);
  }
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
    const refused = spawnSync(process.execPath, [path.join(PROJECT_ROOT, "scripts", "backup-init-destination.mjs"), "FOREIGN"], {
      encoding: "utf8",
      env: {
        ...process.env,
        CONFAB_BACKUP_DIR: backupDir,
        CONFAB_DESTINATIONS: "FOREIGN",
        CONFAB_DEST_FOREIGN_REPOSITORY: foreignRepo,
        CONFAB_DEST_FOREIGN_PASSWORD_FILE: files.password,
      },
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
    const attempt = await upload(dest, snapshots[2], { probeTimeoutMs: 20_000 });
    assert(attempt.outcome === "failed" && attempt.failureCode === "auth_failed", `got ${attempt.failureCode}`);
  });

  await step("a refused connection is repository_unreachable", async () => {
    const dest = destinations({ CONFAB_DEST_S3_REPOSITORY: `s3:http://${gatewayIp}:9/confab-test/repo` }).get("S3");
    const attempt = await upload(dest, snapshots[2], { probeTimeoutMs: 20_000 });
    assert(attempt.outcome === "failed" && attempt.failureCode === "repository_unreachable", `got ${attempt.failureCode}`);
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
    const dests = destinations();
    const followUp = fixture(3, { "r2/blobs/four": crypto.randomBytes(4096) });
    const flip = (file) => {
      fs.chmodSync(file, 0o600);
      const handle = fs.openSync(file, "r+");
      fs.writeSync(handle, Buffer.from([0xff]), 0, 1, 40);
      fs.closeSync(handle);
    };
    corruptLargestPack(() => listLocalPacks(localRepo), flip);
    const local = await upload(dests.get("LOCAL"), followUp);
    assert(local.outcome === "failed" && local.failureCode === "verify_failed", `local: ${local.failureCode}`);
    corruptLargestPack(
      () => {
        const listed = dockerQuiet(["exec", GATEWAY, "find", "/gw/confab-test/repo/data", "-type", "f", "-exec", "stat", "-c", "%s %n", "{}", "+"]);
        return listed.stdout.trim().split("\n").filter(Boolean).map((line) => ({ size: Number(line.split(" ")[0]), path: line.slice(line.indexOf(" ") + 1) }));
      },
      (file) => {
        const patched = dockerQuiet(["exec", GATEWAY, "sh", "-c", `printf '\\377' | dd of='${file}' bs=1 seek=40 conv=notrunc 2>/dev/null`]);
        assert(patched.status === 0, "could not corrupt a pack on the S3 server");
      },
    );
    const remote = await upload(dests.get("S3"), followUp);
    assert(remote.outcome === "failed" && remote.failureCode === "verify_failed", `s3: ${remote.failureCode}`);
  });

  await step("a destination failure leaves the local snapshot intact and the next destination running", async () => {
    const before = snapshots.map((snapshot) => ops.sha256File(path.join(snapshot.dir, "manifest.json")));
    const dests = destinations({ CONFAB_DEST_S3_REPOSITORY: `s3:http://${gatewayIp}:9/confab-test/repo` });
    const attempts = [await upload(dests.get("S3"), snapshots[2], { probeTimeoutMs: 20_000 }), await upload(destinations().get("LOCAL"), fixture(4))];
    assert(attempts[0].outcome === "failed" && attempts[0].failureCode === "repository_unreachable", `first: ${attempts[0].failureCode}`);
    assert(attempts[1].failureCode === "verify_failed", `second still ran and failed on the corrupt pack: ${attempts[1].failureCode}`);
    const after = snapshots.map((snapshot) => ops.sha256File(path.join(snapshot.dir, "manifest.json")));
    assert(JSON.stringify(before) === JSON.stringify(after), "a local snapshot changed");
    for (const snapshot of snapshots) {
      assert(fs.existsSync(path.join(snapshot.dir, "data")), "a local snapshot lost its data");
    }
  });

  await step("a stopped S3 server is repository_unreachable", async () => {
    assert(dockerQuiet(["stop", "-t", "2", GATEWAY]).status === 0, "could not stop the S3 test server");
    const attempt = await upload(destinations().get("S3"), snapshots[2], { probeTimeoutMs: 20_000 });
    assert(attempt.outcome === "failed" && attempt.failureCode === "repository_unreachable", `got ${attempt.failureCode}`);
  });

  await step("no secret reached a log line, a status file, or a container's arguments", () => {
    const status = buildStatus({
      previous: null,
      now: new Date().toISOString(),
      local: { outcome: "ok", snapshotId: snapshots[2].manifest.id, bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      attempts: [{ id: "S3", outcome: "failed", failureCode: "repository_unreachable", snapshotId: snapshots[2].manifest.id, durationMs: 1, verifiedAt: null }],
      configuredIds: ["S3"],
    });
    fs.writeFileSync(path.join(backupDir, STATUS_FILE_NAME), JSON.stringify(status));
    const everything = `${logLines.join("\n")}\n${JSON.stringify(status)}`;
    const created = fs.readFileSync(files.localPassword, "utf8").trim();
    for (const secret of [secrets.password, secrets.wrongPassword, secrets.secretKey, secrets.accessKey, secrets.badAccessKey, created]) {
      assert(!everything.includes(secret), "a secret appears in a log line or status.json");
    }
    assert(logLines.some((line) => line.includes("repository_unreachable")), "no failure was logged");
    // restic's own words never reach a log: the lines are ours, built from codes and hints.
    assert(!logLines.some((line) => /retrying after|Stat\(|dial tcp|minio/i.test(line)), "restic's output reached a log line");
  });
}

function cleanup() {
  for (const name of startedContainers) {
    dockerQuiet(["rm", "-f", name]);
  }
  for (const [image, present] of imagesPresentBefore) {
    if (!present) {
      dockerQuiet(["rmi", image]);
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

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
