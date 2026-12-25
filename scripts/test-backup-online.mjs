#!/usr/bin/env node
// Operational test of the online backup snapshot (pnpm backup, CONFAB_BACKUP_MODE=online)
// against the real production stack on loopback.
//
//   1. Starts the stack with a 30 s R2 delete grace (so deleted Attachments
//      really leave the disk during the test), completes first-run setup, and
//      starts a writer: four signed-in workers that continuously send Messages
//      in two Channels, upload and attach Attachments, delete Messages that
//      carry Attachments, change the User Avatar, and add and remove Custom
//      emoji. Every request is timed. One more Custom emoji upload stays half
//      sent for as long as the snapshots are taken.
//   2. Takes ROUNDS online snapshots while the writer runs, interleaved with
//      idle windows of the same writer, and requires: no failed request, the
//      snapshot's capture.mode online, status.json without a fallback.
//      Then one stop-and-copy snapshot for comparison.
//   3. Checks every snapshot on the host: integrity_check, foreign_key_check,
//      gapless Message sequences, each worker's Messages a prefix of what it
//      sent, every required object present with the size its metadata names
//      and with the SHA-256 the writer recorded.
//   4. Wipes the stack and restores each snapshot with the unchanged restore,
//      then through the public API: health, sign-in, the Messages, every
//      stored Attachment's bytes, the Avatar's bytes, and every Custom emoji's.
//   5. Guards, each against the real stack: no helper image, online-only mode,
//      workerd restarted during the copy, a signal during the helper, a helper
//      report that does not match the staging tree, a stop-and-copy fallback
//      that fails too, a required object missing from the volume, and a
//      stop-and-copy fallback after the helper read a database workerd had
//      closed. Each ends with workerd running, no helper container, no
//      staging, no lock.
//   6. Before the load: a backup with a status token posts its status, and the
//      Admin route shows its snapshot id; a wrong token leaves the run
//      successful; a failed run that cannot write status.json shows the Admin
//      its failure, and a restore drill that passes after it does not hide
//      that; and a signal while the posting container waits on a paused
//      workerd leaves no container behind.
//   7. Prints the latency numbers and removes everything it created.
//
// Needs loopback ports 80 and 443 (like pnpm smoke:production).
// Usage: pnpm test:backup-online
//        ONLINE_TEST_ROUNDS=3 pnpm test:backup-online
//        ONLINE_TEST_ONLY=guards pnpm test:backup-online   # skip the load and restore phases
//        ONLINE_TEST_ONLY=load pnpm test:backup-online     # only those: with guards, all of the test, as CI runs it
//        BACKUP_TEST_SKIP_BUILD=1 pnpm test:backup-online  # reuse the image already built
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { MANIFEST_FILE_NAME, snapshotRelativePath } from "./lib/backup.mjs";
import { createHarnessProject, scrubComposeEnvironment } from "./lib/harness-project.mjs";
import * as ops from "./lib/ops.mjs";
import { helperDockerArgs } from "./lib/online-snapshot.mjs";
import { STATUS_POST_LIMIT_MS } from "./lib/status-post.mjs";
import { StackClient, makeAvatarPng, waitForSetupToken } from "./lib/stack-client.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE = ops.PINNED_IMAGES.app;
const CADDY_IMAGE = ops.PINNED_IMAGES.caddy;
const HELPER_IMAGE = ops.PINNED_IMAGES.nodeBuild;
const LOCAL_HOST = "127.0.0.1";
const HEALTH_URL = `http://${LOCAL_HOST}/api/health`;
const KEEP = process.env.BACKUP_TEST_KEEP === "1";
const SKIP_BUILD = process.env.BACKUP_TEST_SKIP_BUILD === "1";
const ROUNDS = Number(process.env.ONLINE_TEST_ROUNDS ?? 6);
const ONLY = process.env.ONLINE_TEST_ONLY || null;
const IDLE_WINDOW_MS = 8_000;
const WORKERS = 4;
const GRACE_SECONDS = 30;
const UNFINISHED_UPLOAD_BYTES = 100_000;
const REPO_CONFIG_PATHS = ["compose.yaml", "docker/Caddyfile", "docker/production.Dockerfile", "wrangler.jsonc", "package.json", "pnpm-lock.yaml", "scripts/build.mjs"];

const suffix = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
const projectName = `confab-online-test-${suffix}`;
const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "confab-backup-online-"));
const envFile = path.join(tmpDir, "production.env");
const backupDir = path.join(tmpDir, "backups");
const shimDir = path.join(tmpDir, "shim-bin");
const statusTokenFile = path.join(tmpDir, "backup-status.token");
const STATUS_TOKEN = crypto.randomBytes(32).toString("hex");
const OPERATOR_ENV_OWNER = { uid: process.getuid(), gid: 65532 };
const ADMIN = { email: `admin-${suffix}@example.test`, handle: `admin-${suffix}`, displayName: "Online Test Admin", password: `online-test-${suffix}-password` };

scrubComposeEnvironment();
const { projectDir, composeFile } = createHarnessProject({
  sourceRoot: PROJECT_ROOT,
  projectDir: path.join(tmpDir, "project"),
  projectName,
  files: REPO_CONFIG_PATHS,
  envFile,
});
const composeEnv = { ...process.env, CONFAB_ENV_FILE: envFile, CONFAB_HTTP_BIND: LOCAL_HOST, CONFAB_HTTPS_BIND: LOCAL_HOST };

let currentStep = "startup";
const summaries = [];

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}
const note = (message) => process.stdout.write(`  ${message}\n`);
function step(title) {
  currentStep = title;
  process.stdout.write(`\n=== ${title} ===\n`);
}
const truncate = (text, max = 6_000) => (text.length <= max ? text : `...${text.slice(-max)}`);
const sleep = ops.sleep;
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const median = (values) => {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const percentile = (values, p) => {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const fixed = (value) => (value === null ? "n/a" : value.toFixed(1));

function runDocker(args, options = {}) {
  return ops.run("docker", args, { cwd: PROJECT_ROOT, ...options });
}
function compose(args, options = {}) {
  return runDocker(["compose", "-p", projectName, "--env-file", envFile, ...args], { cwd: projectDir, env: composeEnv, ...options });
}
function scriptEnv(extra = {}) {
  return {
    ...composeEnv,
    CONFAB_PROJECT: projectName,
    CONFAB_REPO_ROOT: projectDir,
    CONFAB_COMPOSE_FILE: composeFile,
    CONFAB_BACKUP_DIR: backupDir,
    CONFAB_HEALTH_URL: HEALTH_URL,
    CONFAB_HEALTH_TIMEOUT_SECONDS: "30",
    CONFAB_RETENTION_NIGHTLY: "30",
    CONFAB_RETENTION_WEEKLY: "30",
    ...extra,
  };
}

/** Starts a script without blocking this process, so the writer keeps running while it works. */
function startScript(scriptName, args = [], extraEnv = {}, { detached = false } = {}) {
  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "scripts", scriptName), ...args], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...scriptEnv(extraEnv) },
    stdio: ["ignore", "pipe", "pipe"],
    detached,
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const startedAt = performance.now();
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, startedAt, endedAt: performance.now() })));
  return { child, exited, output: () => output };
}

async function runScript(scriptName, args, extraEnv) {
  const run = startScript(scriptName, args, extraEnv);
  const exit = await run.exited;
  return { ...exit, output: run.output() };
}

const workerdContainer = () => ops.findServiceContainer(projectName, "workerd");
const snapshotDir = (id) => path.join(backupDir, snapshotRelativePath("nightly", id));
const readManifest = (id) => JSON.parse(fs.readFileSync(path.join(snapshotDir(id), MANIFEST_FILE_NAME), "utf8"));
const readStatus = () => JSON.parse(fs.readFileSync(path.join(backupDir, "status.json"), "utf8"));

function isPortListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: LOCAL_HOST, port });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(400, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitForPublicHealth(timeoutMs = 30_000) {
  return ops.poll(
    async () => {
      const response = await ops.fetchUrl(HEALTH_URL, { timeoutMs: 3_000 }).catch(() => null);
      return response !== null && response.status === 200 ? true : undefined;
    },
    "public /api/health to return 200",
    timeoutMs,
    250,
  );
}

function helperContainers() {
  return runDocker(["ps", "-a", "-q", "--filter", "name=confab-online-snapshot"], { allowFailure: true }).stdout.split(/\s+/).filter(Boolean);
}

/** After any online attempt, successful or not: workerd up, no helper container, no staging, no lock. */
async function assertNothingLeftBehind(label, { sameWorkerd = null } = {}) {
  await waitForPublicHealth(30_000);
  const container = workerdContainer();
  assert(container !== null && container.state.running, `${label}: workerd is not running`);
  if (sameWorkerd !== null) {
    assert(
      container.id === sameWorkerd.id && container.info.State.StartedAt === sameWorkerd.info.State.StartedAt,
      `${label}: workerd was stopped or replaced although the snapshot was never to stop it`,
    );
  }
  assert(helperContainers().length === 0, `${label}: a helper container is left: ${helperContainers().join(", ")}`);
  assert(!fs.existsSync(path.join(backupDir, ".backup.lock")), `${label}: the backup lock is left`);
  const stray = fs.readdirSync(backupDir).filter((entry) => entry.startsWith(".staging") || entry.startsWith(".replaced"));
  assert(stray.length === 0, `${label}: staging left behind: ${stray.join(", ")}`);
}

// ---------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------

class Writer {
  constructor({ clients, conversationIds }) {
    this.clients = clients;
    this.conversationIds = conversationIds;
    this.samples = [];
    this.errors = [];
    this.attachments = new Map(); // id -> { sha, size }
    this.avatars = new Map(); // sha -> true
    this.avatarUrls = new Map(); // imageUrl -> sha
    this.emoji = new Set(); // sha
    this.shownEmoji = []; // ids, oldest first
    this.sentMessages = clients.map(() => []); // per worker: client message ids in send order
    this.running = false;
    this.loops = [];
  }

  async timed(kind, run) {
    const startedAt = performance.now();
    try {
      const value = await run();
      this.samples.push({ at: startedAt, ms: performance.now() - startedAt, kind, ok: true });
      return value;
    } catch (error) {
      this.samples.push({ at: startedAt, ms: performance.now() - startedAt, kind, ok: false });
      this.errors.push({ at: startedAt, kind, message: ops.formatError(error).slice(0, 300) });
      return null;
    }
  }

  start() {
    this.running = true;
    this.loops = this.clients.map((client, index) => this.worker(client, index));
  }

  async stop() {
    this.running = false;
    await Promise.all(this.loops);
  }

  async worker(client, index) {
    const own = []; // { messageId, hasAttachment, deleted }
    for (let n = 0; this.running; n += 1) {
      const conversationId = this.conversationIds[n % this.conversationIds.length];
      const slot = n % 10;
      if (slot <= 5 || slot === 9) {
        const clientMessageId = `w${index}-${n}`;
        const message = await this.timed("message", () => client.sendMessage(conversationId, { body: `worker ${index} message ${n}`, clientMessageId, expectedStatus: 201 }));
        if (message !== null) {
          this.sentMessages[index].push(clientMessageId);
          own.push({ messageId: message.id, hasAttachment: false, deleted: false });
        }
      } else if (slot === 6) {
        const size = 1024 + ((n * 7919) % 300_000);
        const bytes = crypto.randomBytes(size);
        const uploaded = await this.timed("upload", () => client.uploadAttachment({ bytes, filename: `w${index}-${n}.bin` }));
        if (uploaded !== null) {
          this.attachments.set(uploaded.attachment.id, { sha: sha256(bytes), size });
          {
            const clientMessageId = `w${index}-${n}`;
            const message = await this.timed("message", () =>
              client.sendMessage(conversationId, { body: `worker ${index} attachment ${n}`, clientMessageId, attachmentIds: [uploaded.attachment.id], expectedStatus: 201 }),
            );
            if (message !== null) {
              this.sentMessages[index].push(clientMessageId);
              own.push({ messageId: message.id, hasAttachment: true, deleted: false });
            }
          }
        }
      } else if (slot === 7 && n % 20 === 7) {
        const victim = own.find((entry) => entry.hasAttachment && !entry.deleted) ?? own.find((entry) => !entry.deleted);
        if (victim !== undefined) {
          victim.deleted = true;
          await this.timed("delete", () => client.deleteMessage(victim.messageId));
        }
      } else if (slot === 8 && index === 0 && n % 20 === 18) {
        const bytes = makeAvatarPng({ top: [(n * 11) % 255, 91, 20], bottom: [200, (n * 3) % 255, 9], accent: [1, 2, 3] }, 32);
        this.emoji.add(sha256(bytes));
        const added = await this.timed("emoji", () => client.addCustomEmoji(`emoji-${n}`, bytes));
        if (added !== null) {
          this.shownEmoji.push(added.id);
        }
        if (this.shownEmoji.length > 3) {
          await this.timed("emoji", () => client.removeCustomEmoji(this.shownEmoji.shift()));
        }
      } else if (slot === 8 && index === 0) {
        const bytes = makeAvatarPng({ top: [(n * 13) % 255, 33, 182], bottom: [29, (n * 7) % 255, 209], accent: [248, 250, 252] }, 64);
        const session = await this.timed("avatar", () => client.uploadAvatar(bytes));
        const url = session?.user?.avatar?.imageUrl;
        if (typeof url === "string") {
          this.avatars.set(sha256(bytes), true);
          this.avatarUrls.set(url, sha256(bytes));
        }
      }
      await sleep(15);
      if (this.errors.length > 0 && performance.now() - this.errors.at(-1).at < 1000) {
        await sleep(200);
      }
    }
  }

  /** Stops the test at the first request the stack refused with a rate limit: a refused load proves nothing, whatever else passes. */
  assertNotRateLimited() {
    const refused = this.errors.filter((error) => /got 429\b/.test(error.message));
    assert(
      refused.length === 0,
      `the stack refused the writer's load: ${refused.length} request(s) answered 429. ` +
        `All ${this.clients.length} workers sign in as one Member, so startStack must raise the per-Member limit of every write they send. First refusal, a "${refused[0]?.kind}": ${refused[0]?.message}`,
    );
  }

  samplesBetween(from, to, { ok = null } = {}) {
    return this.samples.filter((sample) => sample.at >= from && sample.at < to && (ok === null || sample.ok === ok));
  }
}

// ---------------------------------------------------------------------------
// Stack
// ---------------------------------------------------------------------------

async function startStack() {
  fs.writeFileSync(
    envFile,
    [`APP_URL=http://${LOCAL_HOST}`, `CONFAB_DOMAIN=http://${LOCAL_HOST}`, "CONFAB_ACME_EMAIL=ops@localhost.test", "ENVIRONMENT=production", `ATTACHMENT_R2_DELETE_GRACE_SECONDS=${GRACE_SECONDS}`, "MESSAGE_SEND_RATE_LIMIT_MAX=100000", "MESSAGE_DELETE_RATE_LIMIT_MAX=100000", "ATTACHMENT_UPLOAD_RATE_LIMIT_MAX=100000", "AVATAR_UPLOAD_RATE_LIMIT_MAX=100000", "CUSTOM_EMOJI_WRITE_RATE_LIMIT_MAX=100000", `BACKUP_STATUS_TOKEN_SHA256=${sha256(STATUS_TOKEN)}`, ""].join("\n"),
    { mode: 0o640 },
  );
  for (const port of [80, 443]) {
    assert(!(await isPortListening(port)), `Loopback port ${port} is already in use; this test needs free loopback TCP ports 80 and 443.`);
  }
  ops.assertDockerAvailable();
  ops.setFileOwner(envFile, OPERATOR_ENV_OWNER, { helperImage: CADDY_IMAGE });
  if (SKIP_BUILD) {
    assert(ops.imageInfo(IMAGE) !== null, `BACKUP_TEST_SKIP_BUILD=1 but ${IMAGE} does not exist locally`);
    note(`reusing existing ${IMAGE}`);
  } else {
    const build = runDocker(["build", "-f", "docker/production.Dockerfile", "-t", IMAGE, "."], { timeoutMs: 900_000, allowFailure: true });
    assert(build.status === 0, `production image build failed:\n${truncate(`${build.stdout}\n${build.stderr}`)}`);
  }
  for (const pinned of [ops.PINNED_IMAGES.workerd, CADDY_IMAGE, HELPER_IMAGE]) {
    if (ops.imageInfo(pinned) === null) {
      const pulled = runDocker(["pull", pinned], { timeoutMs: 600_000, allowFailure: true });
      assert(pulled.status === 0, `docker pull ${pinned} failed:\n${truncate(`${pulled.stdout}\n${pulled.stderr}`)}`);
    }
  }
  const up = compose(["up", "-d", "--no-build"], { allowFailure: true, timeoutMs: 180_000 });
  assert(up.status === 0, `docker compose up failed:\n${truncate(`${up.stdout}\n${up.stderr}`)}`);
  await waitForPublicHealth(30_000);
}

async function setupWorkspace() {
  const client = new StackClient({ baseUrl: `http://${LOCAL_HOST}` });
  const setupToken = await waitForSetupToken(() => {
    const container = workerdContainer();
    return container === null ? null : ops.getContainerLogs(container.id, { allowFailure: true });
  });
  await client.setupWorkspace({ setupToken, workspaceName: "Online Backup Test", ...ADMIN });
  const general = await client.getGeneralChannel();
  const room = await client.createChannel({ slug: `load-${suffix.slice(0, 8)}` });
  const clients = [];
  for (let index = 0; index < WORKERS; index += 1) {
    const worker = client.fork();
    await worker.signIn({ email: ADMIN.email, password: ADMIN.password });
    clients.push(worker);
  }
  return { client, clients, conversationIds: [general.id, room.id ?? room.channel?.id ?? room.conversationId] };
}

// ---------------------------------------------------------------------------
// The status post
// ---------------------------------------------------------------------------

const postContainers = () => runDocker(["ps", "-a", "-q", "--filter", "name=confab-status-post"], { allowFailure: true }).stdout.split(/\s+/).filter(Boolean);

async function adminReport(client) {
  const response = await client.get("/api/admin/backup-status");
  assert(response.status === 200, `GET /api/admin/backup-status returned ${response.status}: ${response.text}`);
  return response.json().report;
}

async function runStatusPhase(client) {
  fs.writeFileSync(statusTokenFile, `${STATUS_TOKEN}\n`, { mode: 0o600 });
  const withToken = (date) => ({ CONFAB_BACKUP_DATE: date, CONFAB_BACKUP_STATUS_TOKEN_FILE: statusTokenFile });
  assert((await adminReport(client)) === null, "a status is stored before any backup posted one");

  // A destination for the drill below: only the first run uploads to it.
  const repository = path.join(tmpDir, "nas-repository");
  const passwordFile = path.join(tmpDir, "nas.password");
  fs.mkdirSync(repository, { mode: 0o700 });
  const nas = { CONFAB_DESTINATIONS: "NAS", CONFAB_DEST_NAS_REPOSITORY: repository, CONFAB_DEST_NAS_PASSWORD_FILE: passwordFile };
  let run = await runScript("backup-init-destination.mjs", ["NAS"], nas);
  assert(run.code === 0, `backup-init-destination failed:\n${truncate(run.output)}`);

  run = await runScript("backup.mjs", [], { ...withToken("2026-11-02"), ...nas });
  assert(run.code === 0, `backup with a status token failed:\n${truncate(run.output)}`);
  assert(run.output.includes("The backup status was posted to the Workspace."), `the run does not say it posted:\n${truncate(run.output)}`);
  const report = await adminReport(client);
  assert(report?.status.local.snapshotId === "nightly-2026-11-02" && report.status.local.mode === "online", `the Admin route shows ${JSON.stringify(report)}`);
  assert(!run.output.includes(STATUS_TOKEN) && !fs.readFileSync(path.join(backupDir, "status.json"), "utf8").includes(STATUS_TOKEN), "the token is in the run's output or status.json");
  assert(postContainers().length === 0, "a posting container is left after a successful post");
  note("a run with a status token posted, and the Admin route shows nightly-2026-11-02");

  fs.writeFileSync(statusTokenFile, `${crypto.randomBytes(32).toString("hex")}\n`);
  run = await runScript("backup.mjs", [], withToken("2026-11-03"));
  assert(run.code === 0, `a refused post failed the run (exit ${run.code}):\n${truncate(run.output)}`);
  assert(run.output.includes("the Worker refused it (404)"), `the run does not say the post was refused:\n${truncate(run.output)}`);
  assert(readManifest("nightly-2026-11-03").complete === true, "the snapshot of the run with a refused post is not committed");
  assert((await adminReport(client)).status.local.snapshotId === "nightly-2026-11-02", "a post with the wrong token was stored");
  assert(postContainers().length === 0, "a posting container is left after a refused post");
  note("a wrong token: exit 0, snapshot committed, warning logged, nothing stored");

  // A failed run that cannot write status.json (a directory is in its place) posts its own failure, not the earlier success.
  fs.writeFileSync(statusTokenFile, `${STATUS_TOKEN}\n`);
  const statusPath = path.join(backupDir, "status.json");
  fs.renameSync(statusPath, `${statusPath}.kept`);
  fs.mkdirSync(statusPath);
  run = await runScript("backup.mjs", [], { ...withToken("2026-11-05"), PATH: `${writeLyingReportShim()}:${process.env.PATH ?? ""}`, CONFAB_BACKUP_ONLINE_FALLBACK: "fail" });
  fs.rmdirSync(statusPath);
  fs.renameSync(`${statusPath}.kept`, statusPath);
  assert(run.code !== 0 && run.output.includes("Could not write status.json"), `the run did not fail with an unwritable status.json (exit ${run.code}):\n${truncate(run.output)}`);
  const failed = (await adminReport(client)).status;
  assert(failed.local.lastOutcome === "failed" && failed.local.failureCode === "online_check_failed", `the Admin route does not show the failure: ${JSON.stringify(failed.local)}\n${truncate(run.output)}`);
  note("a failed run that could not write status.json: the Admin route shows its failure");

  // The drill folds into status.json, which still holds the successful run of nightly-2026-11-03.
  run = await runScript("backup-verify.mjs", ["--destination", "NAS"], { ...nas, CONFAB_BACKUP_STATUS_TOKEN_FILE: statusTokenFile });
  assert(run.code === 0 && run.output.includes("The backup status was posted to the Workspace."), `the drill did not pass and post (exit ${run.code}):\n${truncate(run.output)}`);
  assert(readStatus().local.lastOutcome === "ok", "status.json does not hold the earlier success, so this check proves nothing");
  const { drills, ...drilled } = (await adminReport(client)).status;
  assert(drills?.NAS?.lastOutcome === "ok", `the Admin route does not show the drill: ${JSON.stringify(drills)}`);
  assert(JSON.stringify(drilled) === JSON.stringify(failed), `the drill replaced the failed run on the Admin route: ${JSON.stringify(drilled.local)}`);
  note("a restore drill after it: the Admin route shows the drill, and still the failure");

  // workerd is paused once the snapshot is committed, so the post waits, and the run is signalled while it does.
  const workerdId = workerdContainer().id;
  const started = startScript("backup.mjs", [], withToken("2026-11-04"), { detached: true });
  let paused = false;
  try {
    await ops.poll(() => (started.output().includes("Committed nightly snapshot") ? true : undefined), "the snapshot to be committed", 120_000, 20);
    runDocker(["pause", workerdId]);
    paused = true;
    await ops.poll(() => (postContainers().length > 0 ? true : undefined), "the posting container to start", 30_000, 50);
    const signalledAt = performance.now();
    process.kill(-started.child.pid, "SIGTERM");
    const exit = await started.exited;
    const tookMs = Math.round(exit.endedAt - signalledAt);
    assert(exit.code === 143, `SIGTERM during the post: exit ${exit.code}:\n${truncate(started.output())}`);
    assert(tookMs <= STATUS_POST_LIMIT_MS, `SIGTERM during the post: the run took ${tookMs} ms to exit`);
    assert(postContainers().length === 0, "a posting container is left after a signal during the post");
    assert(started.output().includes("was not posted to the Workspace"), `the run does not say the post failed:\n${truncate(started.output())}`);
    note(`SIGTERM while the post waited: exit 143 after ${tookMs} ms, no container left`);
  } finally {
    if (paused) {
      runDocker(["unpause", workerdId]);
    }
  }
  await assertNothingLeftBehind("signal during the status post");
}

// ---------------------------------------------------------------------------
// The online snapshots under load
// ---------------------------------------------------------------------------

const dateOf = (index) => `2026-12-${String(index + 1).padStart(2, "0")}`;
const idOf = (index) => `nightly-${dateOf(index)}`;

/**
 * Starts a Custom emoji upload and sends only half of it. The server has reserved it by then, so a
 * snapshot holds its reservation, whose picture doesn't exist. `end` breaks the upload off.
 * Until then a byte follows now and then, as on a very slow connection: Caddy ends an upload that
 * sends nothing for 60 seconds, with a 499, and the snapshots take longer than that.
 */
async function startUnfinishedUpload(client) {
  const bytes = crypto.randomBytes(UNFINISHED_UPLOAD_BYTES);
  const request = http.request(`http://${LOCAL_HOST}/api/custom-emoji?name=unfinished`, {
    method: "POST",
    headers: { origin: client.origin, cookie: client.cookieHeader(), "content-type": "image/png", "content-length": bytes.length },
  });
  let answered = null;
  request.on("response", (response) => {
    answered = response.statusCode;
    response.resume();
  });
  // Breaking it off is an error of the request's own.
  request.on("error", () => {});
  let sent = bytes.length / 2;
  request.write(bytes.subarray(0, sent));
  const trickle = setInterval(() => {
    request.write(bytes.subarray(sent, sent + 1));
    sent += 1;
  }, 5_000);
  await sleep(1_000);
  return {
    answered: () => answered,
    end: () => {
      clearInterval(trickle);
      request.destroy();
    },
  };
}

async function runLoadPhase(writer) {
  const windows = [];
  const workerd = workerdContainer();
  const snapshots = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const idleStart = performance.now();
    await sleep(IDLE_WINDOW_MS);
    const idleEnd = performance.now();
    writer.assertNotRateLimited();
    const run = startScript("backup.mjs", [], { CONFAB_BACKUP_DATE: dateOf(round), CONFAB_BACKUP_MODE: "online", CONFAB_BACKUP_ONLINE_FALLBACK: "fail" });
    const exit = await run.exited;
    assert(exit.code === 0, `online backup round ${round + 1} failed (exit ${exit.code}):\n${truncate(run.output())}`);
    assert(/Starting backup nightly-\S+ \([^)]*; method online\)/.test(run.output()), `round ${round + 1}: the run does not say it starts an online backup:\n${truncate(run.output())}`);
    windows.push({ idle: [idleStart, idleEnd], snapshot: [exit.startedAt, exit.endedAt] });
    if (round === 0 || process.env.ONLINE_TEST_VERBOSE === "1") {
      process.stdout.write(`${run.output().split("\n").map((line) => `    | ${line}`).join("\n")}\n`);
    }
    const manifest = readManifest(idOf(round));
    assert(manifest.capture.mode === "online", `round ${round + 1}: the snapshot's capture mode is ${manifest.capture.mode}`);
    const status = readStatus();
    assert(status.local.mode === "online" && (status.local.onlineFallback ?? null) === null, `round ${round + 1}: status.json local ${JSON.stringify(status.local)}`);
    assert(!run.output().includes("workerd maintenance window") && !run.output().includes("restarted after the backup failure"), `round ${round + 1}: the run stopped or restarted workerd:\n${truncate(run.output())}`);
    snapshots.push({ id: idOf(round), wallMs: exit.endedAt - exit.startedAt, copyElapsedMs: manifest.capture.copyElapsedMs, files: manifest.data.fileCount, bytes: manifest.data.totalBytes, objects: manifest.capture.objects });
    note(`round ${round + 1}: ${idOf(round)} online in ${((exit.endedAt - exit.startedAt) / 1000).toFixed(1)} s (copy ${manifest.capture.copyElapsedMs} ms, ${manifest.data.fileCount} files, ${manifest.data.totalBytes} bytes, ${manifest.capture.objects.required} required objects)`);
    await assertNothingLeftBehind(`round ${round + 1}`, { sameWorkerd: workerd });
    writer.assertNotRateLimited();
  }
  return { windows, snapshots };
}

function reportLatency(writer, windows) {
  const idle = windows.flatMap((window) => writer.samplesBetween(...window.idle));
  const during = windows.flatMap((window) => writer.samplesBetween(...window.snapshot));
  const failedDuring = during.filter((sample) => !sample.ok).length;
  const failedIdle = idle.filter((sample) => !sample.ok).length;
  const perWindow = windows.map((window) => ({
    idle: median(writer.samplesBetween(...window.idle).map((sample) => sample.ms)),
    during: median(writer.samplesBetween(...window.snapshot).map((sample) => sample.ms)),
  }));
  const idleMedians = perWindow.map((entry) => entry.idle).filter((value) => value !== null);
  const duringMedians = perWindow.map((entry) => entry.during).filter((value) => value !== null);
  const idleMs = idle.map((sample) => sample.ms);
  const duringMs = during.map((sample) => sample.ms);
  const lines = [
    `requests: ${idle.length} idle, ${during.length} during snapshots; failed: ${failedIdle} idle, ${failedDuring} during`,
    `latency idle:   median ${fixed(median(idleMs))} ms, p95 ${fixed(percentile(idleMs, 95))} ms, max ${fixed(Math.max(...idleMs, 0))} ms`,
    `latency during: median ${fixed(median(duringMs))} ms, p95 ${fixed(percentile(duringMs, 95))} ms, max ${fixed(Math.max(...duringMs, 0))} ms`,
    `median of per-window medians (range): idle ${fixed(median(idleMedians))} ms (${fixed(Math.min(...idleMedians))} to ${fixed(Math.max(...idleMedians))}), during ${fixed(median(duringMedians))} ms (${fixed(Math.min(...duringMedians))} to ${fixed(Math.max(...duringMedians))}); ${windows.length} interleaved idle/snapshot window pairs`,
    `one-minute load average ${loadavg()[0].toFixed(1)}; the writer, workerd, Caddy and the backup share this machine`,
    `per round (idle -> during, median ms): ${perWindow.map((entry) => `${fixed(entry.idle)}->${fixed(entry.during)}`).join(", ")}`,
  ];
  for (const line of lines) {
    note(line);
  }
  summaries.push(...lines.map((line) => `latency: ${line}`));
  assert(failedIdle === 0 && failedDuring === 0, `requests failed while snapshots were taken: ${JSON.stringify(writer.errors.slice(0, 5))}`);
  const idleMedian = median(idleMs);
  const duringMedian = median(duringMs);
  assert(duringMedian <= Math.max(idleMedian * 3, idleMedian + 50), `request latency during snapshots (median ${duringMedian} ms) is not bounded against idle (median ${idleMedian} ms)`);
  assert(percentile(duringMs, 99) < 5_000, `p99 request latency during snapshots is ${percentile(duringMs, 99)} ms`);
}

async function runQuiescedComparison(writer, index) {
  const before = writer.errors.length;
  const samplesBefore = writer.samples.length;
  const run = startScript("backup.mjs", [], { CONFAB_BACKUP_DATE: dateOf(index), CONFAB_BACKUP_MODE: "quiesced" });
  const exit = await run.exited;
  assert(exit.code === 0, `the stop-and-copy comparison failed:\n${truncate(run.output())}`);
  assert(readManifest(idOf(index)).capture.mode === "quiesced", "the comparison snapshot is not quiesced");
  writer.assertNotRateLimited();
  const failed = writer.errors.length - before;
  const worst = Math.max(...writer.samples.slice(samplesBefore).map((sample) => sample.ms), 0);
  note(`stop-and-copy comparison: ${((exit.endedAt - exit.startedAt) / 1000).toFixed(1)} s, ${failed} failed request(s), slowest request ${fixed(worst)} ms`);
  summaries.push(`comparison, stop-and-copy under the same writer: ${failed} failed request(s), slowest ${fixed(worst)} ms`);
  return { failed, worst };
}

// ---------------------------------------------------------------------------
// Checking a snapshot on the host
// ---------------------------------------------------------------------------

/** Opens a snapshot's database without letting SQLite create -wal and -shm files beside it: the snapshot must stay exactly what its manifest lists. */
function openImmutable(file) {
  return new DatabaseSync(`file:${encodeURI(file)}?immutable=1`, { readOnly: true });
}

function md5(text) {
  return crypto.createHash("md5").update(text).digest("hex");
}

function checkSnapshotOnHost(id, writer) {
  const dataDir = path.join(snapshotDir(id), "data");
  const sqliteDir = path.join(dataDir, "confab-Workspace");
  const databases = fs.readdirSync(sqliteDir).filter((name) => name.endsWith(".sqlite"));
  assert(!fs.readdirSync(sqliteDir).some((name) => /-(wal|shm)$/.test(name)), `${id}: WAL or SHM file in the snapshot`);
  let counts = null;
  for (const name of databases) {
    const database = openImmutable(path.join(sqliteDir, name));
    try {
      const integrity = database.prepare("PRAGMA integrity_check").all();
      assert(integrity.length === 1 && integrity[0].integrity_check === "ok", `${id}/${name}: integrity_check ${JSON.stringify(integrity)}`);
      assert(database.prepare("PRAGMA foreign_key_check").all().length === 0, `${id}/${name}: foreign_key_check reports violations`);
      const hasMessages = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'messages'").get() !== undefined;
      if (!hasMessages) {
        continue;
      }
      // Messages: gapless sequences per Conversation.
      for (const row of database.prepare("SELECT conversation_id AS c, MIN(sequence) AS lo, MAX(sequence) AS hi, COUNT(*) AS n FROM messages GROUP BY conversation_id").all()) {
        assert(row.lo === 1 && row.hi === row.n, `${id}: Conversation ${row.c} has a gap in its Messages (sequence ${row.lo}..${row.hi}, ${row.n} rows)`);
      }
      // Each worker's Messages are a prefix of what it sent: an acknowledged earlier send is never missing.
      const present = new Set(database.prepare("SELECT client_message_id AS c FROM messages WHERE client_message_id LIKE 'w%-%'").all().map((row) => row.c));
      writer.sentMessages.forEach((sent, index) => {
        const sentSoFar = sent.slice();
        const lastPresent = sentSoFar.reduce((last, clientMessageId, position) => (present.has(clientMessageId) ? position : last), -1);
        for (let position = 0; position <= lastPresent; position += 1) {
          assert(present.has(sentSoFar[position]), `${id}: worker ${index}'s Message ${sentSoFar[position]} is missing although a later one is present`);
        }
      });
      // Attachments: every attached row's Message exists, and every required object has the bytes the writer sent.
      const required = database.prepare("SELECT r.object_key AS key, r.kind AS kind, a.id AS attachmentId FROM r2_object_references r LEFT JOIN attachments a ON a.object_key = r.object_key WHERE r.required = 1").all();
      let attachmentsChecked = 0;
      const avatarShas = new Set();
      const emojiShas = [];
      for (const reference of required) {
        const metadataPath = path.join(dataDir, "r2", "objects", md5(`confab-attachments/${reference.key}`));
        assert(fs.existsSync(metadataPath), `${id}: required ${reference.kind} object ${reference.key} has no metadata file`);
        const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
        const bytes = Buffer.concat(metadata.blobs.map(([blobId, size]) => {
          const blob = fs.readFileSync(path.join(dataDir, "r2", "blobs", blobId));
          assert(blob.length === size, `${id}: blob ${blobId} is ${blob.length} bytes, its metadata says ${size}`);
          return blob;
        }));
        if (reference.kind === "attachment") {
          const expected = writer.attachments.get(reference.attachmentId);
          assert(expected !== undefined && expected.sha === sha256(bytes), `${id}: Attachment ${reference.attachmentId} bytes differ from what was uploaded`);
          attachmentsChecked += 1;
        } else if (reference.kind === "custom_emoji") {
          assert(writer.emoji.has(sha256(bytes)), `${id}: a Custom emoji holds bytes nobody uploaded`);
          emojiShas.push(sha256(bytes));
        } else {
          avatarShas.add(sha256(bytes));
        }
      }
      for (const avatarSha of avatarShas) {
        assert(writer.avatars.has(avatarSha), `${id}: an Avatar object holds bytes nobody uploaded`);
      }
      const listed = database.prepare("SELECT COUNT(*) AS n FROM custom_emoji").get().n;
      assert(listed === emojiShas.length, `${id}: ${listed} Custom emoji, but ${emojiShas.length} pictures`);
      if (readManifest(id).capture.mode === "online") {
        const unfinished = database.prepare("SELECT COUNT(*) AS n FROM pending_avatars p JOIN r2_object_references r ON r.object_key = p.object_key WHERE p.byte_size = ? AND r.required = 0").get(UNFINISHED_UPLOAD_BYTES).n;
        assert(unfinished === 1, `${id}: ${unfinished} reservations of the half-sent Custom emoji upload instead of 1`);
      }
      counts = { messages: database.prepare("SELECT COUNT(*) AS n FROM messages").get().n, attachmentsChecked, avatars: avatarShas.size, emoji: emojiShas.length };
    } finally {
      database.close();
    }
  }
  assert(counts !== null, `${id}: no database with Messages`);
  return counts;
}

// ---------------------------------------------------------------------------
// Restoring each snapshot into a fresh stack
// ---------------------------------------------------------------------------

async function restoreAndVerify(id, writer, expected) {
  compose(["down", "-v", "--remove-orphans", "--timeout", "30"], { timeoutMs: 120_000 });
  const run = await runScript("restore.mjs", ["--snapshot", id], { CONFAB_HEALTH_TIMEOUT_SECONDS: "30" });
  assert(run.code === 0, `restore of ${id} failed (exit ${run.code}):\n${truncate(run.output)}`);
  await waitForPublicHealth(30_000);
  const client = new StackClient({ baseUrl: `http://${LOCAL_HOST}` });
  await client.signIn({ email: ADMIN.email, password: ADMIN.password });
  const me = await client.getMe();
  const workspaceDir = path.join(snapshotDir(id), "data", "confab-Workspace");
  const database = openImmutable(path.join(workspaceDir, fs.readdirSync(workspaceDir).find((name) => name !== "metadata.sqlite" && name.endsWith(".sqlite"))));
  try {
    const attachments = database.prepare("SELECT a.id AS id, m.deleted_at AS deleted FROM attachments a JOIN messages m ON m.id = a.message_id WHERE a.stored = 1 AND a.status = 'attached'").all();
    let downloaded = 0;
    for (const row of attachments) {
      if (row.deleted !== null) {
        continue;
      }
      const response = await client.downloadAttachment(row.id);
      response.assertStatus(200, `download restored Attachment ${row.id}`);
      assert(sha256(response.rawBody) === writer.attachments.get(row.id)?.sha, `${id}: restored Attachment ${row.id} bytes differ from what was uploaded`);
      downloaded += 1;
    }
    for (const row of database.prepare("SELECT conversation_id AS c, COUNT(*) AS n, MAX(sequence) AS hi FROM messages GROUP BY conversation_id").all()) {
      const page = await client.listMessages(row.c, { limit: 50 });
      const sequences = page.messages.map((message) => message.sequence).sort((a, b) => a - b);
      assert(sequences.at(-1) === row.hi, `${id}: restored Conversation ${row.c} ends at sequence ${sequences.at(-1)}, the snapshot at ${row.hi}`);
      assert(sequences.every((sequence, position) => position === 0 || sequence === sequences[position - 1] + 1), `${id}: restored Conversation ${row.c} has a gap in its last page`);
    }
    const avatarUrl = me.user?.avatar?.imageUrl ?? null;
    if (avatarUrl !== null) {
      const response = await client.downloadAvatar(avatarUrl);
      response.assertStatus(200, "download the restored Avatar");
      assert(writer.avatars.has(sha256(response.rawBody)), `${id}: the restored Avatar holds bytes nobody uploaded`);
    }
    const emoji = await client.listCustomEmoji();
    assert(emoji.length === expected.emoji, `${id}: ${emoji.length} Custom emoji restored, the snapshot has ${expected.emoji}`);
    for (const { id: emojiId } of emoji) {
      const response = await client.downloadCustomEmoji(emojiId);
      response.assertStatus(200, `download restored Custom emoji ${emojiId}`);
      assert(writer.emoji.has(sha256(response.rawBody)), `${id}: restored Custom emoji ${emojiId} holds bytes nobody uploaded`);
    }
    note(`${id}: restored, ${expected.messages} Messages in the snapshot, ${downloaded} Attachments downloaded and matched, ${avatarUrl === null ? "no Avatar" : "Avatar matched"}, ${emoji.length} Custom emoji matched`);
  } finally {
    database.close();
  }
}

// ---------------------------------------------------------------------------
// Guards, each against the real stack
// ---------------------------------------------------------------------------

/** A docker shim on PATH: holds the helper container for DELAY seconds before it runs the helper. */
function writeDelayShim(delaySeconds, markerFile) {
  fs.mkdirSync(shimDir, { recursive: true });
  const realDocker = spawnSync("which", ["docker"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/docker";
  fs.writeFileSync(
    path.join(shimDir, "docker"),
    `#!${process.execPath}
import { spawn } from "node:child_process";
import fs from "node:fs";
let args = process.argv.slice(2);
const index = args.indexOf("--entrypoint");
if (args[0] === "run" && index >= 0 && args.some((arg) => arg.startsWith("confab-online-snapshot-")) && args[index + 1] === "node") {
  fs.writeFileSync(${JSON.stringify(markerFile)}, "1");
  const imageAt = index + 2;
  args = [...args.slice(0, index + 1), "sh", args[imageAt], "-c", 'sleep ${delaySeconds}; exec node "$@"', "sh", ...args.slice(imageAt + 1)];
}
const child = spawn(${JSON.stringify(realDocker)}, args, { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.on(signal, () => child.kill(signal));
child.on("close", (code, signal) => process.exit(code ?? (signal ? 128 + 15 : 1)));
`,
    { mode: 0o755 },
  );
  return shimDir;
}

/** A docker shim on PATH: runs the helper, then adds one file to the file count its successful report claims, as a helper that lies would. */
function writeLyingReportShim() {
  const directory = path.join(tmpDir, "shim-lying");
  fs.mkdirSync(directory, { recursive: true });
  const realDocker = spawnSync("which", ["docker"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/docker";
  fs.writeFileSync(
    path.join(directory, "docker"),
    `#!${process.execPath}
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const helper = args[0] === "run" && args.some((arg) => arg.startsWith("confab-online-snapshot-"));
const child = spawn(${JSON.stringify(realDocker)}, args, { stdio: ["inherit", helper ? "pipe" : "inherit", "inherit"] });
let out = "";
child.stdout?.on("data", (chunk) => (out += chunk));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.on(signal, () => child.kill(signal));
child.on("close", (code, signal) => {
  if (helper) {
    const lines = out.trim().split("\\n");
    const report = JSON.parse(lines.pop());
    if (report.ok === true) report.fileCount += 1;
    process.stdout.write([...lines, JSON.stringify(report)].join("\\n") + "\\n");
  }
  process.exit(code ?? (signal ? 128 + 15 : 1));
});
`,
    { mode: 0o755 },
  );
  return directory;
}

/** Runs `script` in a shell on the live data volume, read-only unless `writable`, as workerd's account. */
function onDataVolume(script, { writable = false, timeoutMs = 60_000 } = {}) {
  return runDocker(
    ["run", "--rm", "--network", "none", "--user", "65532:65532", "-v", `${projectName}_data:/data${writable ? "" : ":ro"}`, "--entrypoint", "sh", HELPER_IMAGE, "-c", script],
    { allowFailure: true, timeoutMs },
  );
}

/** Waits until workerd has closed the Workspace database: an idle Durable Object is evicted, and SQLite deletes its -wal on the last close. */
function waitForWorkspaceDatabaseClosed() {
  const closed = onDataVolume(
    `n=0; while ls /data/confab-Workspace | grep -v '^metadata\\.' | grep -q '\\.sqlite-wal$'; do n=$((n+1)); [ $n -ge 900 ] && exit 3; sleep 0.2; done; ls /data/confab-Workspace`,
    { timeoutMs: 240_000 },
  );
  assert(closed.status === 0, `workerd never closed the Workspace database (the Durable Object was not evicted in 180 s): ${closed.stdout} ${closed.stderr}`);
}

/** Waits until the shim has started the helper container, or fails with what the backup said if it ended first. */
async function waitForHelper(started, marker) {
  let ended = null;
  started.exited.then((exit) => (ended = exit));
  await ops.poll(
    () => {
      if (ended !== null) {
        throw new Error(`the backup ended (exit ${ended.code}) before a helper container started:\n${truncate(started.output())}`);
      }
      return fs.existsSync(marker) && helperContainers().length > 0 ? true : undefined;
    },
    "the helper container to start",
    120_000,
    100,
  );
}

async function runGuardPhase(guardDates) {
  let dateIndex = guardDates;
  const next = () => dateOf(dateIndex++);
  const baseline = workerdContainer();

  // 1. No helper image: the run falls back to stop-and-copy in the same run.
  const missingImage = "confab-no-such-helper:0";
  let run = await runScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), CONFAB_SNAPSHOT_HELPER_IMAGE: missingImage });
  assert(run.code === 0, `fallback run failed:\n${truncate(run.output)}`);
  let manifest = readManifest(`nightly-${dateOf(dateIndex - 1)}`);
  assert(manifest.capture.mode === "quiesced", "the fallback snapshot is not quiesced");
  assert(readStatus().local.onlineFallback === "online_impossible", `status.json onlineFallback is ${readStatus().local.onlineFallback}`);
  assert(run.output.includes("Taking the stop-and-copy snapshot instead"), "the run did not say it fell back");
  await assertNothingLeftBehind("helper image missing, falling back");
  note("no helper image: online_impossible recorded, the same run took a stop-and-copy snapshot");

  // 2. Online only: the same condition fails the run and never stops workerd.
  const before = workerdContainer();
  run = await runScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), CONFAB_SNAPSHOT_HELPER_IMAGE: missingImage, CONFAB_BACKUP_ONLINE_FALLBACK: "fail" });
  assert(run.code !== 0, "online-only with no helper image exited 0");
  const status = readStatus();
  assert(status.local.failureCode === "online_impossible" && status.local.onlineFallback === "online_impossible", `online-only status.json: ${JSON.stringify(status.local)}`);
  assert(!fs.existsSync(snapshotDir(`nightly-${dateOf(dateIndex - 1)}`)), "online-only failure committed a snapshot");
  await assertNothingLeftBehind("online only", { sameWorkerd: before });
  note("online-only: failed with online_impossible, no snapshot, workerd untouched");

  // 3. workerd restarts while the helper runs: the snapshot is refused.
  const marker = path.join(tmpDir, "helper-started");
  fs.rmSync(marker, { force: true });
  const binDir = writeDelayShim(8, marker);
  const pathWithShim = `${binDir}:${process.env.PATH ?? ""}`;
  const restartCase = async (fallback) => {
    fs.rmSync(marker, { force: true });
    const started = startScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), PATH: pathWithShim, CONFAB_BACKUP_ONLINE_FALLBACK: fallback });
    await waitForHelper(started, marker);
    runDocker(["restart", "--time", "20", workerdContainer().id], { timeoutMs: 120_000 });
    return { exit: await started.exited, output: started.output() };
  };
  let result = await restartCase("fail");
  assert(result.exit.code !== 0, "a snapshot was committed although workerd restarted during the helper's run");
  assert(readStatus().local.failureCode === "online_impossible", `restart guard status.json: ${JSON.stringify(readStatus().local)}`);
  assert(/restarted/.test(result.output), `the failure does not say workerd restarted:\n${truncate(result.output)}`);
  await assertNothingLeftBehind("workerd restarted, online only");
  result = await restartCase("quiesced");
  assert(result.exit.code === 0, `restart with fallback failed:\n${truncate(result.output)}`);
  assert(readManifest(`nightly-${dateOf(dateIndex - 1)}`).capture.mode === "quiesced" && readStatus().local.onlineFallback === "online_impossible", "restart fallback did not record a stop-and-copy snapshot");
  await assertNothingLeftBehind("workerd restarted, falling back");
  note("workerd restarted during the helper: refused online-only, fell back otherwise, nothing left");

  // 4. A signal while the helper runs: the helper container is removed, workerd was never stopped.
  for (const [signalName, exitCode] of [["SIGTERM", 143], ["SIGINT", 130]]) {
    fs.rmSync(marker, { force: true });
    const keep = workerdContainer();
    const started = startScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), PATH: pathWithShim });
    await waitForHelper(started, marker);
    const signalledAt = performance.now();
    started.child.kill(signalName);
    const exit = await started.exited;
    assert(exit.endedAt - signalledAt < 6_000, `${signalName} during the helper: the run took ${Math.round(exit.endedAt - signalledAt)} ms to stop; the helper (held 8 s) was not removed at once`);
    assert(exit.code === exitCode, `${signalName} during the helper: exit ${exit.code}, not ${exitCode}:\n${truncate(started.output())}`);
    assert(readStatus().local.failureCode === "interrupted", `${signalName}: status.json local ${JSON.stringify(readStatus().local)}`);
    await assertNothingLeftBehind(`${signalName} during the helper`, { sameWorkerd: keep });
    note(`${signalName} during the helper: exit ${exitCode}, helper container removed, workerd untouched, no lock, no staging`);
  }

  // 5. A helper whose report does not match the staging tree: online_check_failed, which falls back like every online failure.
  const lyingPath = `${writeLyingReportShim()}:${process.env.PATH ?? ""}`;
  run = await runScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), PATH: lyingPath });
  assert(run.code === 0, `a staging tree that differs from the report did not fall back:\n${truncate(run.output)}`);
  assert(readManifest(`nightly-${dateOf(dateIndex - 1)}`).capture.mode === "quiesced", "the fallback after a lying report is not a stop-and-copy snapshot");
  assert(readStatus().local.onlineFallback === "online_check_failed", `lying report status.json: ${JSON.stringify(readStatus().local)}`);
  assert(run.output.includes("Taking the stop-and-copy snapshot instead"), `the run did not say it fell back:\n${truncate(run.output)}`);
  await assertNothingLeftBehind("a lying report, falling back");
  const keepForLie = workerdContainer();
  run = await runScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), PATH: lyingPath, CONFAB_BACKUP_ONLINE_FALLBACK: "fail" });
  assert(run.code !== 0, "online-only with a lying report exited 0");
  assert(readStatus().local.failureCode === "online_check_failed" && readStatus().local.onlineFallback === "online_check_failed", `lying report, online only: ${JSON.stringify(readStatus().local)}`);
  assert(!fs.existsSync(snapshotDir(`nightly-${dateOf(dateIndex - 1)}`)), "online-only with a lying report committed a snapshot");
  await assertNothingLeftBehind("a lying report, online only", { sameWorkerd: keepForLie });
  note("a report that does not match the staging tree: online_check_failed, fell back to stop-and-copy, and failed online-only with workerd untouched");

  // 6. The online attempt fails and the stop-and-copy that follows fails too: status.json keeps the online code.
  //    A non-empty write-ahead log beside a database is still refused by the stop-and-copy checks.
  const planted = onDataVolume("printf 'SQLite format 3\\000' > /data/confab-Workspace/planted.sqlite && head -c 64 /dev/urandom > /data/confab-Workspace/planted.sqlite-wal && echo planted", { writable: true });
  assert(planted.status === 0 && planted.stdout.includes("planted"), `could not plant a write-ahead log:\n${planted.stderr}`);
  run = await runScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), CONFAB_SNAPSHOT_HELPER_IMAGE: missingImage });
  const unplanted = onDataVolume("rm /data/confab-Workspace/planted.sqlite /data/confab-Workspace/planted.sqlite-wal && echo removed", { writable: true });
  assert(unplanted.status === 0 && unplanted.stdout.includes("removed"), `could not remove the planted files:\n${unplanted.stderr}`);
  assert(run.code !== 0, `a snapshot with a non-empty write-ahead log was committed:\n${truncate(run.output)}`);
  assert(/1 SQLite WAL/.test(run.output), `the failure does not name the write-ahead log:\n${truncate(run.output)}`);
  assert(readStatus().local.failureCode === "copy_failed" && readStatus().local.onlineFallback === "online_impossible", `both methods failed, status.json: ${JSON.stringify(readStatus().local)}`);
  assert(!fs.existsSync(snapshotDir(`nightly-${dateOf(dateIndex - 1)}`)), "a failed stop-and-copy committed a snapshot");
  await assertNothingLeftBehind("online and stop-and-copy both failed");
  note("online failed, then stop-and-copy failed on a non-empty write-ahead log: copy_failed, with onlineFallback online_impossible kept");

  // 7. A stored object missing from the volume: the online snapshot refuses it.
  const client = new StackClient({ baseUrl: `http://${LOCAL_HOST}` });
  await client.signIn({ email: ADMIN.email, password: ADMIN.password });
  const general = await client.getGeneralChannel();
  const bytes = crypto.randomBytes(5000);
  const upload = await client.uploadAttachment({ bytes, filename: "to-be-lost.bin" });
  await client.sendMessage(general.id, { body: "an Attachment whose file will go missing", attachmentIds: [upload.attachment.id], expectedStatus: 201 });
  const volume = `${projectName}_data`;
  const removal = runDocker([
    "run", "--rm", "--network", "none", "--user", "65532:65532", "-v", `${volume}:/data`, "--entrypoint", "node", HELPER_IMAGE, "-e",
    `const fs=require("fs");const d="/data/r2/objects/";const crypto=require("crypto");const f=crypto.createHash("md5").update("confab-attachments/"+process.argv[1]).digest("hex");const m=JSON.parse(fs.readFileSync(d+f,"utf8"));for(const [b] of m.blobs)fs.unlinkSync("/data/r2/blobs/"+b);console.log("removed")`,
    await objectKeyOf(upload.attachment.id),
  ], { allowFailure: true });
  assert(removal.status === 0 && removal.stdout.includes("removed"), `could not remove the object:\n${removal.stderr}`);
  const keep = workerdContainer();
  run = await runScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), CONFAB_BACKUP_ONLINE_FALLBACK: "fail" });
  assert(run.code !== 0, "a snapshot was taken although a required file is missing");
  assert(readStatus().local.failureCode === "reference_missing", `missing-object status.json: ${JSON.stringify(readStatus().local)}`);
  assert(run.output.includes(`Attachment ${upload.attachment.id}`), `the failure does not name the Attachment:\n${truncate(run.output)}`);
  await assertNothingLeftBehind("a required file missing", { sameWorkerd: keep });
  note("a stored file missing from the volume: reference_missing, names the Attachment, no snapshot, workerd untouched");

  // 8. The Workspace database closed: with nothing reaching it (Caddy's health probe stopped), workerd evicts the idle
  //    Durable Object and SQLite deletes its -wal. The helper's read-only reader then recreates an empty -wal and a -shm
  //    it cannot delete, and workerd's stop does not remove them. The stop-and-copy fallback in the same run (the missing
  //    file above fails the online attempt after the read) must leave that empty pair out and commit.
  compose(["stop", "caddy"], { timeoutMs: 120_000 });
  let leftOut = false;
  for (let attempt = 1; attempt <= 3 && !leftOut; attempt += 1) {
    waitForWorkspaceDatabaseClosed();
    run = await runScript("backup.mjs", [], { CONFAB_BACKUP_DATE: next(), CONFAB_HEALTH_URL: "" });
    assert(run.code === 0, `the stop-and-copy fallback after reading a closed database failed:\n${truncate(run.output)}`);
    assert(readManifest(`nightly-${dateOf(dateIndex - 1)}`).capture.mode === "quiesced" && readStatus().local.onlineFallback === "reference_missing", `closed database fallback: ${JSON.stringify(readStatus().local)}`);
    // workerd reopening the database before the stop (an alarm) removes the pair itself; then the case is tried again.
    leftOut = /Left out confab-Workspace\/[^ ]+\.sqlite-wal/.test(run.output);
    note(`closed database, attempt ${attempt}: ${leftOut ? "the empty -wal and its -shm were left out of the copy" : "workerd reopened the database first"}`);
  }
  assert(leftOut, "in three attempts the helper never left an empty -wal beside a closed database");
  compose(["start", "caddy"], { timeoutMs: 120_000 });
  await assertNothingLeftBehind("a closed database, falling back");
  note("a database workerd had closed: the helper's empty -wal and -shm were left out, and the stop-and-copy snapshot committed");

  // 9. What the helper can and cannot do, on a scratch volume shaped like /data: it writes the SQLite directory and nothing else.
  const probeVolume = `${projectName}_probe`;
  runDocker(["volume", "create", probeVolume]);
  runDocker(["run", "--rm", "--user", "0:0", "-v", `${probeVolume}:/data`, "--entrypoint", "sh", HELPER_IMAGE, "-c", "mkdir -p /data/confab-Workspace /data/r2 && chown -R 65532:65532 /data"]);
  const probeOut = path.join(tmpDir, "probe-out");
  fs.mkdirSync(probeOut, { recursive: true });
  const probeArgs = helperDockerArgs({ name: `confab-online-snapshot-probe-${suffix}`, dataMount: { type: "volume", name: probeVolume }, sqliteDir: "confab-Workspace", outDir: probeOut, helperImage: HELPER_IMAGE, config: {} });
  const entry = probeArgs.indexOf("--entrypoint");
  const script = [
    "id -u", "touch /data/r2/probe 2>/dev/null; echo r2=$?", "touch /data/top 2>/dev/null; echo top=$?", "touch /data/confab-Workspace/probe 2>/dev/null; echo sqlite=$?",
    "touch /root-probe 2>/dev/null; echo rootfs=$?", "grep CapBnd /proc/self/status", "grep NoNewPrivs /proc/self/status",
    `node -e "require('net').connect(443,'1.1.1.1').on('connect',()=>console.log('net=connected')).on('error',(e)=>console.log('net='+e.code))"`,
  ].join("; ");
  const probe = runDocker([...probeArgs.slice(0, entry), "--entrypoint", "sh", HELPER_IMAGE, "-c", script], { allowFailure: true });
  const facts = Object.fromEntries(probe.stdout.split("\n").map((line) => line.trim().split(/[=:\s]+/)).filter((parts) => parts.length >= 2).map((parts) => [parts[0], parts.slice(1).join(" ")]));
  assert(probe.status === 0, `the probe container failed:\n${probe.stderr}`);
  assert(probe.stdout.split("\n")[0] === "65532", `the helper's account is ${probe.stdout.split("\n")[0]}, not 65532`);
  assert(facts.r2 !== "0" && facts.top !== "0" && facts.rootfs !== "0", `the helper could write outside the SQLite directory: ${JSON.stringify(facts)}`);
  assert(facts.sqlite === "0", `the helper could not write the SQLite directory (SQLite needs the wal-index): ${JSON.stringify(facts)}`);
  assert(/^0+$/.test(facts.CapBnd ?? ""), `the helper may gain capabilities (bounding set ${facts.CapBnd})`);
  assert(facts.NoNewPrivs === "1", `no-new-privileges is not set: ${JSON.stringify(facts)}`);
  assert(facts.net !== undefined && facts.net !== "connected", `the helper reached the network: ${facts.net}`);
  runDocker(["volume", "rm", "-f", probeVolume], { allowFailure: true });
  note(`the helper's own limits, on a scratch volume: account 65532, no capabilities, no-new-privileges, no network (${facts.net}), read-only root, /data/r2 and /data read-only, only the SQLite directory writable`);
  void baseline;
}

async function objectKeyOf(attachmentId) {
  const rows = runDocker([
    "run", "--rm", "--network", "none", "--user", "65532:65532", "-v", `${projectName}_data:/data`, "--entrypoint", "node", HELPER_IMAGE, "-e",
    `const {DatabaseSync}=require("node:sqlite");const fs=require("fs");const dir="/data/confab-Workspace/";for(const n of fs.readdirSync(dir)){if(!n.endsWith(".sqlite")||n==="metadata.sqlite")continue;const db=new DatabaseSync(dir+n,{readOnly:true});const row=db.prepare("SELECT object_key k FROM attachments WHERE id=?").get(process.argv[1]);if(row)console.log(row.k)}`,
    attachmentId,
  ], { allowFailure: true });
  const key = rows.stdout.trim();
  assert(key !== "", `could not read the object key of ${attachmentId}: ${rows.stderr}`);
  return key;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function forceRemoveProjectResources() {
  const helpers = [...helperContainers(), ...postContainers()];
  if (helpers.length > 0) {
    runDocker(["rm", "-f", ...helpers], { allowFailure: true });
  }
  const labelled = runDocker(["ps", "-a", "-q", "--filter", `label=${ops.dataHelperLabel({ type: "volume", name: `${projectName}_data` })}`], { allowFailure: true }).stdout.split(/\s+/).filter(Boolean);
  if (labelled.length > 0) {
    runDocker(["rm", "-f", ...labelled], { allowFailure: true });
  }
  const containers = ops.listComposeContainers(projectName);
  if (containers.length > 0) {
    runDocker(["rm", "-f", ...containers], { allowFailure: true });
  }
  runDocker(["volume", "rm", "-f", `${projectName}_probe`], { allowFailure: true });
  for (const [kind, remove] of [["volume", ["volume", "rm", "-f"]], ["network", ["network", "rm"]]]) {
    const ids = runDocker([kind, "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`], { allowFailure: true }).stdout.split(/\s+/).filter(Boolean);
    if (ids.length > 0) {
      runDocker([...remove, ...ids], { allowFailure: true });
    }
  }
}

async function cleanup() {
  if (KEEP) {
    process.stdout.write(`\nBACKUP_TEST_KEEP=1: leaving project ${projectName} (env ${envFile}, backups ${backupDir}).\n`);
    return;
  }
  try {
    compose(["down", "-v", "--remove-orphans", "--timeout", "30"], { allowFailure: true, timeoutMs: 120_000 });
  } catch (error) {
    process.stderr.write(`Warning: compose down during cleanup failed: ${ops.formatError(error)}\n`);
  }
  forceRemoveProjectResources();
  const leftover = [
    ...ops.listComposeContainers(projectName),
    ...runDocker(["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`], { allowFailure: true }).stdout.split(/\s+/).filter(Boolean),
    ...helperContainers(),
  ];
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (leftover.length > 0) {
    throw new Error(`Test cleanup left resources behind: ${leftover.join(", ")}`);
  }
}

async function run() {
  // A misspelled value would run everything or, worse, nothing.
  assert([null, "load", "guards"].includes(ONLY), `ONLINE_TEST_ONLY is ${JSON.stringify(ONLY)}; expected load or guards`);
  step("Starting the production stack with a 30 s R2 delete grace");
  await startStack();
  step("First-run setup, two Channels, and four signed-in writers");
  const { client, clients, conversationIds } = await setupWorkspace();
  if (ONLY !== "load") {
    step("Backup status: a run posts it, a refused post fails nothing, and a signal leaves no container");
    await runStatusPhase(client);
    summaries.push("status: a run with a token posted and the Admin route showed its snapshot id; a wrong token left the run successful; a failed run that could not write status.json showed as failed, after a passing restore drill too; SIGTERM during a post left no container");
  }
  const writer = new Writer({ clients, conversationIds });
  let usedDates = 0;
  if (ONLY !== "guards") {
    step(`Taking ${ROUNDS} online snapshots while the writer sends Messages, uploads and deletes Attachments, and changes the Avatar`);
    let snapshots;
    writer.start();
    try {
      await sleep(3_000);
      const unfinished = await startUnfinishedUpload(clients[0]);
      const load = await runLoadPhase(writer).finally(unfinished.end);
      assert(unfinished.answered() === null, `the half-sent Custom emoji upload was answered with ${unfinished.answered()}`);
      snapshots = load.snapshots;
      reportLatency(writer, load.windows);
      usedDates = ROUNDS;
      step("One stop-and-copy snapshot under the same writer, for comparison");
      await runQuiescedComparison(writer, usedDates);
      usedDates += 1;
    } finally {
      // Also after a failure: workers that still run keep this process alive after it has reported FAIL.
      await writer.stop();
    }
    await sleep(500);
    summaries.push(`${snapshots.length} online snapshots under load, copy phase ${snapshots.map((entry) => entry.copyElapsedMs).join("/")} ms, helper-to-commit ${snapshots.map((entry) => Math.round(entry.wallMs)).join("/")} ms wall`);

    step("Checking every snapshot on the host");
    const expectedCounts = new Map();
    for (let index = 0; index < usedDates; index += 1) {
      const counts = checkSnapshotOnHost(idOf(index), writer);
      expectedCounts.set(idOf(index), counts);
      note(`${idOf(index)} (${readManifest(idOf(index)).capture.mode}): ${counts.messages} Messages gapless and a prefix per writer, ${counts.attachmentsChecked} Attachments matched what was uploaded, ${counts.avatars} Avatar object(s), ${counts.emoji} Custom emoji`);
    }
    summaries.push(`${usedDates} snapshots checked: integrity_check, foreign_key_check, gapless Message sequences, per-writer prefix, every required object byte-for-byte`);

    step("Restoring every snapshot into a fresh stack and reading it through the public API");
    for (let index = 0; index < usedDates; index += 1) {
      await restoreAndVerify(idOf(index), writer, expectedCounts.get(idOf(index)));
    }
    summaries.push(`${usedDates} snapshots restored with the unchanged restore and verified through the API`);
  }

  if (ONLY !== "load") {
    step("Guards: no helper image, online only, workerd restarted, signals, a lying report, both methods failing, a missing object, a closed database");
    await runGuardPhase(usedDates);
    summaries.push("guards: missing helper image (fallback and online only), workerd restart (refused and fell back), SIGTERM and SIGINT during the helper, a report that does not match the staging tree (fell back and online only), online and stop-and-copy both failing (onlineFallback kept), a missing required file, a database workerd had closed (empty -wal and -shm left out of the fallback copy), the helper's own limits (account, capabilities, network, mounts)");
  }
}

let exitCode = 0;
const startedAt = Date.now();
try {
  await run();
  process.stdout.write("\n=== Online backup test passed ===\n");
  for (const summary of summaries) {
    note(`ok ${summary}`);
  }
  process.stdout.write(`\nPASS: online backup test completed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`);
} catch (error) {
  exitCode = 1;
  process.stderr.write(`\nFAIL during "${currentStep}": ${ops.formatError(error)}\n`);
  if (process.env.BACKUP_TEST_DEBUG === "1" && error instanceof Error && error.stack) {
    process.stderr.write(`${error.stack}\n`);
  }
  try {
    const container = workerdContainer();
    if (container !== null) {
      process.stderr.write(`\n--- workerd logs (tail) ---\n${truncate(ops.containerLogTail(container.id, { tail: 40, maxLength: 6_000 }), 6_000)}\n`);
    }
  } catch {
    // best effort
  }
} finally {
  try {
    await cleanup();
  } catch (cleanupError) {
    exitCode = 1;
    process.stderr.write(`FAIL: cleanup failed: ${ops.formatError(cleanupError)}\n`);
  }
}
process.exitCode = exitCode;
