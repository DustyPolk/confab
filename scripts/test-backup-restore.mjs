#!/usr/bin/env node
// Operational backup/restore test for the self-hosted Confab production stack.
//
// This drives the real host-side scripts against a real production-like stack
// on loopback (Caddy on plain HTTP at http://127.0.0.1):
//   1. Builds the pinned production image and starts compose.yaml on loopback
//      with Caddy in front of workerd (same image, stack, and boundary). The
//      env file is set up as docs/deployment.md says: mode 0640, owned by the
//      account running the test, group 65532 (set through the root helper).
//   2. Completes first-run setup, invites and accepts a second Member, uploads a
//      User Avatar (migration 13 metadata + local R2 bytes), sends root
//      Messages, a Thread Reply, and an Attachment in #general, plus two roots,
//      a partial read position, a Reaction, and a Reply Mention in a second
//      Channel through the public HTTP API, and exercises v0.2 (migration 16)
//      FTS5 Search (body, Attachment filename, Reply, Tombstone exclusion),
//      Channel topics, Conversation Pins, and Notification preferences. Together
//      these prove migrations 9–16 data restores with the rest of /data.
//   3. Runs the real backup script for 11 injected backup dates (5 Sundays and
//      6 other days), verifying 7 nightly + 4 weekly retention, weekly
//      promotion independence, and integrity of every retained snapshot. It
//      also injects a docker-cp failure to verify the backup exits non-zero,
//      restarts workerd, cleans up partial artifacts, and preserves prior good
//      snapshots without pruning.
//   4. Drifts the env file, wipes the live containers/volume (`compose down -v`),
//      and runs the real restore script from the latest nightly snapshot. It
//      verifies restored configuration (the env file keeps its owner, group
//      65532, and mode 0640), 65532:65532 /data ownership, the same
//      pinned image ID, and health, sign-in, Message history, Thread Reply,
//      Attachment bytes, User Avatar metadata and bytes, read state, Reactions,
//      and Mentions through the public boundary.
//   5. Sends a post-restore live Message and uploads a post-restore live User
//      Avatar, drifts the env file, and runs a deliberately failing restore
//      (unreachable health URL) to verify rollback restores the pre-restore
//      data, configuration (env file ownership included), and stack; the live
//      Message, Attachment, and User Avatars survive and health recovers.
//   6. Verifies that corrupt, image-mismatched, and tampered snapshots are
//      rejected before touching live state.
//   7. Wipes the stack and deletes the env file, as on a new host, and runs a
//      failing restore: the rollback deletes the env file it created and
//      leaves no restored container.
//   8. Removes all containers, volumes, networks, and temporary files.
//
// Requirements: Docker + Compose, the pinned images already buildable locally
// (the test builds the app image from docker/production.Dockerfile), and
// free loopback TCP ports 80 and 443 (same prerequisite as pnpm smoke:production).
//
// Usage: pnpm test:backup-restore
//        BACKUP_TEST_KEEP=1 pnpm test:backup-restore   # leave stack for debugging
//        BACKUP_TEST_SKIP_BUILD=1 pnpm test:backup-restore  # reuse the image already built
//        BACKUP_TEST_ONLY=crash-matrix pnpm test:backup-restore
//          # while you work on one phase: takes one snapshot instead of testing
//          # retention, then runs only the named phases (comma-separated; an
//          # unknown name lists them all). It does not replace the full run.
//        BACKUP_TEST_PART=3/6 pnpm test:backup-restore
//          # one of the parts that CI runs side by side: together they are the full run
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DATA_HELPER_LABEL,
  DEFAULT_RETENTION,
  MANIFEST_FILE_NAME,
  RESTORE_DONE_DIR_NAME,
  RESTORE_PHASE_FILE_NAME,
  RESTORE_RESERVED_NAMES,
  RESTORE_SAFETY_DIR_NAME,
  snapshotRelativePath,
} from "./lib/backup.mjs";
import { parseDestinations } from "./lib/destination-config.mjs";
import { createHarnessProject, scrubComposeEnvironment } from "./lib/harness-project.mjs";
import { initDestination } from "./lib/init-destination.mjs";
import * as ops from "./lib/ops.mjs";
import { resticCommands } from "./lib/restic-commands.mjs";
import { loadSecrets, openResticSession, runStep } from "./lib/restic.mjs";
import {
  StackClient,
  assertAvatarDownloadResponse,
  makeAvatarPng,
  waitForSetupToken,
} from "./lib/stack-client.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE = ops.PINNED_IMAGES.app;
const WORKERD_IMAGE = ops.PINNED_IMAGES.workerd;
const CADDY_IMAGE = ops.PINNED_IMAGES.caddy;
const LOCAL_HOST = "127.0.0.1";
const HEALTH_URL = `http://${LOCAL_HOST}/api/health`;
const KEEP = process.env.BACKUP_TEST_KEEP === "1";
const SKIP_BUILD = process.env.BACKUP_TEST_SKIP_BUILD === "1";
const ONLY = (process.env.BACKUP_TEST_ONLY ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "");
const PART = process.env.BACKUP_TEST_PART || null;

// Injected backup dates: five Sundays (weekly promotion) plus six other days.
// Final retention is expected to keep 2026-12-07..13 nightly and W47..W50
// weekly, pruning nightly 2026-11-15/22/29 and 2026-12-06 and weekly W46.
const BACKUP_DATES = [
  "2026-11-15",
  "2026-11-22",
  "2026-11-29",
  "2026-12-06",
  "2026-12-07",
  "2026-12-08",
  "2026-12-09",
  "2026-12-10",
  "2026-12-11",
  "2026-12-12",
  "2026-12-13",
];
const FAILED_BACKUP_DATE = "2026-11-23";
const RESTORE_SNAPSHOT_ID = "nightly-2026-12-13";
const CORRUPT_SNAPSHOT_ID = "nightly-2026-12-14";
const IMAGE_MISMATCH_SNAPSHOT_ID = "nightly-2026-12-15";
const TAMPERED_SNAPSHOT_ID = "nightly-2026-12-16";
const EXPECTED_KEPT_NIGHTLY = [
  "nightly-2026-12-13",
  "nightly-2026-12-12",
  "nightly-2026-12-11",
  "nightly-2026-12-10",
  "nightly-2026-12-09",
  "nightly-2026-12-08",
  "nightly-2026-12-07",
];
const EXPECTED_KEPT_WEEKLY = [
  "weekly-2026-W50",
  "weekly-2026-W49",
  "weekly-2026-W48",
  "weekly-2026-W47",
];
const EXPECTED_PRUNED = [
  "nightly/nightly-2026-11-14",
  "nightly/nightly-2026-11-15",
  "nightly/nightly-2026-11-22",
  "nightly/nightly-2026-11-29",
  "nightly/nightly-2026-12-06",
  "weekly/weekly-2026-W46",
];
const REPO_CONFIG_PATHS = [
  "compose.yaml",
  "docker/Caddyfile",
  "docker/production.Dockerfile",
  "wrangler.jsonc",
  "package.json",
  "pnpm-lock.yaml",
  "scripts/build.mjs",
];

const suffix = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
const projectName = `confab-backup-test-${suffix}`;
const tmpDir = fs.mkdtempSync(path.join(tmpdir(), "confab-backup-restore-"));
const envFile = path.join(tmpDir, "production.env");
const backupDir = path.join(tmpDir, "backups");
const failBinDir = path.join(tmpDir, "fail-bin");

// The backup and restore run against a project directory of the test's own,
// never the checkout: a developer's .env, compose.override.yaml, or exported
// COMPOSE_FILE cannot change what they see, and a restore writes its
// repository files back into these copies (scripts/lib/harness-project.mjs).
scrubComposeEnvironment();
const { projectDir, composeFile } = createHarnessProject({
  sourceRoot: PROJECT_ROOT,
  projectDir: path.join(tmpDir, "project"),
  projectName,
  files: REPO_CONFIG_PATHS,
  envFile,
});

const composeEnv = {
  ...process.env,
  CONFAB_ENV_FILE: envFile,
  CONFAB_HTTP_BIND: LOCAL_HOST,
  CONFAB_HTTPS_BIND: LOCAL_HOST,
};

let currentStep = "startup";
let seeded = null;
let originalEnvContent = null;
let repoHashesBefore = null;
const checkSummaries = [];
const OPERATOR_ENV_OWNER = { uid: process.getuid(), gid: 65532 };
/** The NAS destination's settings once the destination phase has made it: what a restore from it needs. */
let nasEnv = null;
const RESTIC_IMAGE = ops.PINNED_IMAGES.restic;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

const poll = ops.poll;

function step(title) {
  currentStep = title;
  process.stdout.write(`\n=== ${title} ===\n`);
}

function assertEnvFileOwnership(label) {
  const stats = fs.statSync(envFile);
  const found = `${stats.uid}:${stats.gid} mode 0${(stats.mode & 0o7777).toString(8)}`;
  const expected = `${OPERATOR_ENV_OWNER.uid}:${OPERATOR_ENV_OWNER.gid} mode 0640`;
  assert(found === expected, `${label}: env file is ${found}; expected ${expected}, which workerd (65532) can read and the operator can edit`);
}

function note(message) {
  process.stdout.write(`  ${message}\n`);
}

function runDocker(args, options = {}) {
  return ops.run("docker", args, { cwd: PROJECT_ROOT, ...options });
}

// Like the scripts and an operator: from the directory that holds compose.yaml, no -f.
function composeCommand(args) {
  return ["compose", "-p", projectName, "--env-file", envFile, ...args];
}

function compose(args, options = {}) {
  return runDocker(composeCommand(args), { cwd: projectDir, env: composeEnv, ...options });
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
    // This suite is about the stop-and-copy snapshot; the online one has its own (scripts/test-backup-online.mjs).
    CONFAB_BACKUP_MODE: "quiesced",
    ...extra,
  };
}

function runNodeScript(scriptName, args = [], extraEnv = {}, options = {}) {
  const result = spawnSync(
    process.execPath,
    [path.join(PROJECT_ROOT, "scripts", scriptName), ...args],
    {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...scriptEnv(extraEnv) },
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
      timeout: options.timeoutMs ?? 300_000,
    },
  );
  if (result.error) {
    throw new Error(`Could not run ${scriptName}: ${result.error.message}`);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function combinedOutput(result) {
  return `${result.stdout}\n${result.stderr}`;
}

function truncate(text, max = 6_000) {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

async function fetchHealth() {
  const response = await ops.fetchUrl(HEALTH_URL, { timeoutMs: 3_000 });
  let body = null;
  try {
    body = JSON.parse(response.body);
  } catch {
    body = null;
  }
  return { status: response.status, body, raw: response.body };
}

async function waitForPublicHealth(timeoutMs = 30_000) {
  return poll(
    async () => {
      const health = await fetchHealth();
      return health.status === 200 && health.body?.status === "ok" ? health : undefined;
    },
    "public /api/health through Caddy to return 200",
    timeoutMs,
    250,
  );
}

function workerdContainer() {
  return ops.findServiceContainer(projectName, "workerd");
}

function repoConfigHashes() {
  const hashes = {};
  for (const relative of REPO_CONFIG_PATHS) {
    hashes[relative] = ops.sha256File(path.join(projectDir, relative));
  }
  return hashes;
}

function backupRootEntries() {
  if (!fs.existsSync(backupDir)) {
    return [];
  }
  return fs.readdirSync(backupDir).sort();
}

function assertCleanBackupRoot(label) {
  const entries = backupRootEntries();
  const allowed = new Set(["nightly", "weekly", "status.json", ".restic-cache"]);
  assert(
    entries.every((entry) => allowed.has(entry)),
    `${label}: expected only nightly/, weekly/, status.json, and .restic-cache/ in ${backupDir}, found ${JSON.stringify(entries)}`,
  );
}

function snapshotDir(kind, id) {
  return path.join(backupDir, snapshotRelativePath(kind, id));
}

function readSnapshotManifest(kind, id) {
  return JSON.parse(fs.readFileSync(path.join(snapshotDir(kind, id), MANIFEST_FILE_NAME), "utf8"));
}

function snapshotIdsFromDiscovery(discovery) {
  return {
    nightly: discovery.snapshots.filter((snapshot) => snapshot.kind === "nightly").map((snapshot) => snapshot.id),
    weekly: discovery.snapshots.filter((snapshot) => snapshot.kind === "weekly").map((snapshot) => snapshot.id),
  };
}

async function verifyAllSnapshots(label) {
  const discovery = ops.discoverSnapshots({ backupDir });
  assert(
    discovery.invalid.length === 0,
    `${label}: invalid snapshot directories: ${discovery.invalid.map((entry) => `${entry.dir} (${entry.problems.join("; ")})`).join(" | ")}`,
  );
  for (const snapshot of discovery.snapshots) {
    const integrity = await ops.verifySnapshotIntegrity({ snapshot });
    assert(
      integrity.ok,
      `${label}: snapshot ${snapshot.id} failed integrity: ${integrity.problems.join("; ")}`,
    );
  }
  return discovery;
}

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

async function assertLoopbackPortsFree() {
  for (const port of [80, 443]) {
    if (await isPortListening(port)) {
      throw new Error(
        `Loopback port ${port} is already in use. Like pnpm smoke:production, this test needs free loopback TCP ports 80 and 443. Stop the conflicting service and retry.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Stack startup, setup, and seeding
// ---------------------------------------------------------------------------

function createPublicClient() {
  return new StackClient({ baseUrl: `http://${LOCAL_HOST}` });
}

async function seedState() {
  const client = createPublicClient();
  const setupToken = await waitForSetupToken(() => {
    const container = workerdContainer();
    if (container === null) {
      return null;
    }
    return ops.getContainerLogs(container.id, { allowFailure: true });
  });
  const state = {
    workspaceName: "Backup Restore Test Workspace",
    email: `admin-${suffix}@example.test`,
    handle: `admin-${suffix}`,
    displayName: "Backup Restore Admin",
    password: `backup-restore-${suffix}-password`,
    conversationId: null,
    messages: {},
    reply: null,
    attachment: null,
    attachmentBytes: null,
    attachmentFilename: `restore-canary-${suffix}.bin`,
    attachmentContentType: "application/octet-stream",
    avatarBytes: makeAvatarPng(
      { top: [91, 33, 182], bottom: [29, 155, 209], accent: [248, 250, 252] },
      64,
    ),
    avatarImageUrl: null,
    emojiName: "restore-canary",
    emojiBytes: makeAvatarPng(
      { top: [12, 120, 40], bottom: [240, 200, 20], accent: [0, 0, 0] },
      32,
    ),
    bob: null,
    channel: null,
    roomRoot1: null,
    roomRoot2: null,
    roomReply: null,
    roomRoot1Text: `Room root one before backup ${suffix}`,
    roomRoot2Text: `Room root two before backup ${suffix}`,
    roomReactionEmoji: "🚀",
    generalTopic: `General backup topic ${suffix}`,
    channelTopic: `Backup Channel topic ${suffix}`,
    tombstonedSearchToken: `backuptombstonecanary${suffix}`,
    bobGeneralNotifPref: "all",
    bobChannelNotifPref: "muted",
  };
  state.message1Text = `Pre-backup history canary one ${suffix}`;
  state.message2Text = `Pre-backup attachment canary two ${suffix}`;
  state.replyText = `Pre-backup thread reply canary ${suffix}`;
  state.clientMessageId1 = crypto.randomUUID();
  state.clientMessageId2 = crypto.randomUUID();
  state.replyClientMessageId = crypto.randomUUID();

  await client.setupWorkspace({
    setupToken,
    workspaceName: state.workspaceName,
    email: state.email,
    handle: state.handle,
    displayName: state.displayName,
    password: state.password,
  });

  const me = await client.getMe();
  assert(me.workspace?.name === state.workspaceName, `unexpected Workspace name after setup: ${JSON.stringify(me.workspace)}`);
  assert(me.user?.email === state.email, `unexpected setup user: ${JSON.stringify(me.user)}`);
  note(`setup complete for ${state.email} in Workspace "${state.workspaceName}"`);

  // Upload a real PNG User Avatar (migration 13 SQLite metadata + local R2 bytes).
  const avatarSession = await client.uploadAvatar(state.avatarBytes);
  state.avatarImageUrl = avatarSession.user?.avatar?.imageUrl ?? null;
  assert(
    typeof state.avatarImageUrl === "string" && state.avatarImageUrl.startsWith("/api/avatars/avt_"),
    `unexpected Avatar upload response: ${JSON.stringify(avatarSession.user?.avatar)}`,
  );
  note(`uploaded Admin User Avatar ${state.avatarImageUrl} (${state.avatarBytes.length} bytes)`);

  const emoji = await client.addCustomEmoji(state.emojiName, state.emojiBytes);
  note(`added the Custom emoji :${emoji.name}: (${state.emojiBytes.length} bytes)`);

  // Second Member through the real invite flow. Bob auto-joins #general and
  // later joins a second Channel that carries the read-state, Reaction, and
  // Mention evidence (migrations 9–12), isolated from #general rollback markers.
  state.bob = {
    email: `bob-${suffix}@example.test`,
    handle: `bob-${suffix}`,
    displayName: "Backup Restore Bob",
    password: `bob-backup-restore-${suffix}-password`,
  };
  state.roomReplyText = `Room reply mention for @${state.bob.handle} ${suffix}`;
  const { client: bobClient } = await client.inviteAndAccept({
    email: state.bob.email,
    handle: state.bob.handle,
    displayName: state.bob.displayName,
    password: state.bob.password,
  });
  note(`second Member ${state.bob.email} (@${state.bob.handle}) accepted an invite`);

  assertAvatarDownloadResponse(
    await bobClient.downloadAvatar(state.avatarImageUrl),
    state.avatarBytes,
    { label: "seeded Admin User Avatar download as Bob" },
  );
  (await client.fork().downloadAvatar(state.avatarImageUrl)).assertStatus(
    401,
    "unauthenticated seeded User Avatar download",
  );

  const general = await client.getGeneralChannel();
  state.conversationId = general.id;
  note(`#general conversation id: ${state.conversationId}`);

  // Root Message 1.
  state.messages.message1 = await client.sendMessage(state.conversationId, {
    body: state.message1Text,
    clientMessageId: state.clientMessageId1,
    expectedStatus: 201,
  });
  assert(state.messages.message1?.id, `Message 1 response has no id: ${JSON.stringify(state.messages.message1)}`);

  // Upload one Attachment (binary bytes) and claim it on root Message 2.
  state.attachmentBytes = Buffer.concat([
    Buffer.from(`CONFAB_BACKUP_RESTORE_ATTACHMENT_CANARY_${suffix}:`, "utf8"),
    Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 37 + 11) & 0xff)),
  ]);
  const uploadBody = await client.uploadAttachment({
    bytes: state.attachmentBytes,
    filename: state.attachmentFilename,
    contentType: state.attachmentContentType,
  });
  state.attachment = uploadBody.attachment;
  assert(
    state.attachment?.id &&
      state.attachment.filename === state.attachmentFilename &&
      state.attachment.contentType === state.attachmentContentType &&
      state.attachment.byteSize === state.attachmentBytes.length,
    `unexpected upload response: ${JSON.stringify(uploadBody)}`,
  );
  note(`uploaded Attachment ${state.attachment.id} (${state.attachment.byteSize} bytes, ${state.attachmentFilename})`);

  state.messages.message2 = await client.sendMessage(state.conversationId, {
    body: state.message2Text,
    clientMessageId: state.clientMessageId2,
    attachmentIds: [state.attachment.id],
    expectedStatus: 201,
  });
  const attached = state.messages.message2?.attachments?.find((entry) => entry.id === state.attachment.id);
  assert(attached !== undefined, `Message 2 did not carry the Attachment: ${JSON.stringify(state.messages.message2)}`);

  // One Thread Reply on root Message 1.
  state.reply = await client.sendReply(state.conversationId, state.messages.message1.id, {
    body: state.replyText,
    clientMessageId: state.replyClientMessageId,
    expectedStatus: 201,
  });
  assert(state.reply?.id && state.reply.rootMessageId === state.messages.message1.id, `unexpected Reply response: ${JSON.stringify(state.reply)}`);

  // Second Channel: two roots, a Reaction, a partial read position (root 1 read,
  // root 2 unread), and a Reply Mention on root 1 that also creates mention-based
  // Thread participation for Bob with one unread Reply.
  state.channel = await client.createChannel({
    slug: `backup-room-${suffix}`,
    visibility: "public",
  });
  assert(state.channel?.id && state.channel.slug, `unexpected Channel creation response: ${JSON.stringify(state.channel)}`);
  await bobClient.joinChannel(state.channel.id);
  state.roomRoot1 = await client.sendMessage(state.channel.id, {
    body: state.roomRoot1Text,
    expectedStatus: 201,
  });
  state.roomRoot2 = await client.sendMessage(state.channel.id, {
    body: state.roomRoot2Text,
    expectedStatus: 201,
  });
  assert(state.roomRoot1?.id && state.roomRoot2?.id, "Room root responses are missing Message ids");
  assert(state.roomRoot1.sequence < state.roomRoot2.sequence, "Room root ordering is unexpected");
  const reactionBody = await client.addReaction(state.roomRoot1.id, state.roomReactionEmoji);
  assert(
    reactionBody.message?.reactions?.some(
      (reaction) => reaction.emoji === state.roomReactionEmoji && reaction.count === 1,
    ),
    `unexpected Reaction response: ${JSON.stringify(reactionBody)}`,
  );
  const partialRead = await bobClient.markConversationRead(state.channel.id, {
    sequence: state.roomRoot1.sequence,
  });
  assert(
    partialRead.readState?.unreadCount === 1,
    `unexpected partial read state: ${JSON.stringify(partialRead)}`,
  );
  state.roomReply = await client.sendReply(state.channel.id, state.roomRoot1.id, {
    body: state.roomReplyText,
    expectedStatus: 201,
  });
  assert(
    state.roomReply?.id && state.roomReply.rootMessageId === state.roomRoot1.id,
    `unexpected Room Reply response: ${JSON.stringify(state.roomReply)}`,
  );
  assert(
    state.roomReply.mentions?.some((mention) => mention.handle === state.bob.handle),
    `Room Reply Mention did not resolve to Bob: ${JSON.stringify(state.roomReply.mentions)}`,
  );
  const seedConversations = await bobClient.listConversations();
  const seedRoom = seedConversations.find((conversation) => conversation.id === state.channel.id);
  assert(seedRoom?.unreadCount === 1, `seeded Room unreadCount was ${seedRoom?.unreadCount}`);
  assert(seedRoom?.unreadMentionCount === 1, `seeded Room unreadMentionCount was ${seedRoom?.unreadMentionCount}`);
  const seedMentions = await bobClient.listMentions();
  assert(
    seedMentions.length === 1 &&
      seedMentions[0].messageId === state.roomReply.id &&
      seedMentions[0].unread === true &&
      seedMentions[0].thread?.rootMessageId === state.roomRoot1.id,
    `unexpected seeded Mentions: ${JSON.stringify(seedMentions)}`,
  );
  note(
    `seeded second-Channel read state (partial read), Reaction, Reply Mention, and mention-based Thread participation for @${state.bob.handle}`,
  );

  // v0.2 (migration 16): Channel topics, Conversation Pins, Notification
  // preferences, and FTS5 Search index (including Tombstone exclusion).
  const updatedGeneral = await client.updateChannelTopic(state.conversationId, state.generalTopic);
  assert(
    updatedGeneral?.topic === state.generalTopic,
    `unexpected #general Channel topic response: ${JSON.stringify(updatedGeneral)}`,
  );
  const updatedChannel = await client.updateChannelTopic(state.channel.id, state.channelTopic);
  assert(
    updatedChannel?.topic === state.channelTopic,
    `unexpected Channel topic response: ${JSON.stringify(updatedChannel)}`,
  );

  const pinnedGeneral = await client.pinMessage(state.conversationId, state.messages.message1.id, {
    expectedStatus: 201,
  });
  assert(
    pinnedGeneral.pin?.message?.id === state.messages.message1.id && pinnedGeneral.pinCount === 1,
    `unexpected #general Pin response: ${JSON.stringify(pinnedGeneral)}`,
  );
  const pinnedChannel = await client.pinMessage(state.channel.id, state.roomRoot1.id, {
    expectedStatus: 201,
  });
  assert(
    pinnedChannel.pin?.message?.id === state.roomRoot1.id && pinnedChannel.pinCount === 1,
    `unexpected Channel Pin response: ${JSON.stringify(pinnedChannel)}`,
  );

  const doomedMessage = await client.sendMessage(state.conversationId, {
    body: `Pre-backup deleted ${state.tombstonedSearchToken}`,
    expectedStatus: 201,
  });
  const preDeleteSearch = await bobClient.searchMessages(state.tombstonedSearchToken);
  assert(
    preDeleteSearch.results?.some((item) => item.messageId === doomedMessage.id),
    `seeded Search did not index temporary Message before Tombstone: ${JSON.stringify(preDeleteSearch)}`,
  );
  await client.deleteMessage(doomedMessage.id);
  const postDeleteSearch = await bobClient.searchMessages(state.tombstonedSearchToken);
  assert(
    Array.isArray(postDeleteSearch.results) && postDeleteSearch.results.length === 0,
    `seeded Search still returned Tombstoned Message: ${JSON.stringify(postDeleteSearch)}`,
  );

  await bobClient.setNotificationPreference(state.conversationId, state.bobGeneralNotifPref);
  await bobClient.setNotificationPreference(state.channel.id, state.bobChannelNotifPref);

  const seedBodySearch = await bobClient.searchMessages(`canary one ${suffix} in:#general`);
  assert(
    seedBodySearch.results?.some((item) => item.messageId === state.messages.message1.id),
    `seeded Search missed #general body match: ${JSON.stringify(seedBodySearch)}`,
  );
  const seedAttachmentSearch = await bobClient.searchMessages(
    `restore-canary-${suffix} has:attachment`,
  );
  assert(
    seedAttachmentSearch.results?.some((item) => item.messageId === state.messages.message2.id),
    `seeded Search missed Attachment filename match: ${JSON.stringify(seedAttachmentSearch)}`,
  );
  const seedReplySearch = await bobClient.searchMessages(`Room reply mention ${suffix}`);
  assert(
    seedReplySearch.results?.some((item) => item.messageId === state.roomReply.id),
    `seeded Search missed Thread Reply match: ${JSON.stringify(seedReplySearch)}`,
  );
  note(
    `seeded v0.2 Channel topics, Conversation Pins, Notification preferences (${state.bobGeneralNotifPref}/${state.bobChannelNotifPref}), and FTS5 Search index`,
  );
  note(
    `seeded Messages: root1 seq ${state.messages.message1.sequence}, root2 seq ${state.messages.message2.sequence}, reply seq ${state.reply.sequence}`,
  );
  return state;
}

/**
 * Verifies seeded Workspace state through the public boundary: health, fresh
 * sign-in, Workspace identity, User Avatar metadata & local R2 bytes, #general
 * history, Thread Reply, Attachment bytes, and (as a second Member) restored
 * read state, Reaction summaries, Mentions, and mention-created Thread
 * participation. Optionally requires extra live Message bodies (e.g. rollback
 * canary).
 */
async function verifySeededStateThroughPublicBoundary(label, { extraMessageBodies = [] } = {}) {
  const health = await waitForPublicHealth(30_000);
  assert(
    health.body?.status === "ok" &&
      health.body?.checks?.worker === "ok" &&
      health.body?.checks?.workspace === "ok" &&
      health.body?.checks?.storage === "ok" &&
      health.body?.checks?.files === "ok",
    `${label}: unexpected health body ${health.raw}`,
  );

  const client = createPublicClient();
  await client.signIn({ email: seeded.email, password: seeded.password });

  const me = await client.getMe();
  assert(me.user?.email === seeded.email, `${label}: wrong signed-in user: ${JSON.stringify(me.user)}`);
  assert(me.workspace?.name === seeded.workspaceName, `${label}: wrong Workspace name: ${JSON.stringify(me.workspace)}`);
  assert(
    me.user?.avatar?.imageUrl === seeded.avatarImageUrl,
    `${label}: restored User Avatar metadata mismatch: ${JSON.stringify(me.user?.avatar)}`,
  );

  const setupStatus = await client.getSetupStatus();
  assert(setupStatus.setupRequired === false, `${label}: setup unexpectedly re-opened after restore`);

  const conversations = await client.listConversations();
  const general = conversations.find((conversation) => conversation.id === seeded.conversationId);
  assert(general !== undefined, `${label}: restored #general Conversation missing from sidebar`);
  assert(
    general.channel?.topic === seeded.generalTopic,
    `${label}: restored #general Channel topic was ${JSON.stringify(general.channel?.topic)} (expected ${JSON.stringify(seeded.generalTopic)})`,
  );

  const timeline = await client.listMessages(seeded.conversationId, { limit: 50 });
  assert(Array.isArray(timeline.messages), `${label}: Message list response has no messages array`);
  const byId = new Map(timeline.messages.map((message) => [message.id, message]));

  const root1 = byId.get(seeded.messages.message1.id);
  const root2 = byId.get(seeded.messages.message2.id);
  assert(root1 !== undefined, `${label}: root Message 1 is missing from restored history`);
  assert(root2 !== undefined, `${label}: root Message 2 is missing from restored history`);
  assert(root1.body === seeded.message1Text, `${label}: root Message 1 body changed`);
  assert(root2.body === seeded.message2Text, `${label}: root Message 2 body changed`);
  assert(
    root1.author?.avatar?.imageUrl === seeded.avatarImageUrl,
    `${label}: root Message 1 author lost restored Avatar metadata: ${JSON.stringify(root1.author?.avatar)}`,
  );
  assert(
    root1.sequence < root2.sequence,
    `${label}: restored ordering is wrong (root1 seq ${root1.sequence}, root2 seq ${root2.sequence})`,
  );
  assert(
    timeline.messages.every((message) => message.id !== seeded.reply.id),
    `${label}: Thread Reply leaked into the main timeline`,
  );
  assert(root1.thread?.replyCount === 1, `${label}: root Message 1 reply count is ${String(root1.thread?.replyCount)}`);
  const attachmentMeta = root2.attachments?.find((entry) => entry.id === seeded.attachment.id);
  assert(attachmentMeta !== undefined, `${label}: restored Message 2 is missing Attachment metadata`);
  assert(
    attachmentMeta.filename === seeded.attachmentFilename &&
      attachmentMeta.contentType === seeded.attachmentContentType &&
      attachmentMeta.byteSize === seeded.attachmentBytes.length,
    `${label}: restored Attachment metadata changed: ${JSON.stringify(attachmentMeta)}`,
  );

  const thread = await client.getThread(seeded.conversationId, seeded.messages.message1.id);
  assert(thread.root?.id === seeded.messages.message1.id, `${label}: Thread root mismatch`);
  assert(thread.replyCount === 1, `${label}: Thread replyCount is ${String(thread.replyCount)}`);
  const restoredReply = thread.replies?.find((reply) => reply.id === seeded.reply.id);
  assert(restoredReply !== undefined, `${label}: Thread Reply missing from restored Thread`);
  assert(restoredReply.body === seeded.replyText, `${label}: restored Thread Reply body changed`);

  for (const extraBody of extraMessageBodies) {
    assert(
      timeline.messages.some((message) => message.body === extraBody),
      `${label}: expected live Message ${JSON.stringify(extraBody)} is missing from restored history`,
    );
  }

  const downloadResponse = (
    await client.downloadAttachment(seeded.attachment.id)
  ).assertStatus(200, `${label}: download restored Attachment`);
  assert(
    downloadResponse.rawBody.equals(seeded.attachmentBytes),
    `${label}: restored Attachment bytes differ from the original upload`,
  );
  assert(
    downloadResponse.header("content-type") === seeded.attachmentContentType,
    `${label}: restored Attachment content-type is ${JSON.stringify(downloadResponse.header("content-type"))}`,
  );
  assert(
    String(downloadResponse.header("content-disposition") ?? "").startsWith("attachment") &&
      String(downloadResponse.header("content-disposition") ?? "").includes(seeded.attachmentFilename),
    `${label}: restored Attachment content-disposition is ${JSON.stringify(downloadResponse.header("content-disposition"))}`,
  );
  assert(
    downloadResponse.header("x-content-type-options") === "nosniff",
    `${label}: restored Attachment is missing nosniff`,
  );

  // Second Member: a persisted partial read position (migration 10), a Reaction
  // (migration 9), a Reply Mention (migration 11), mention-created Thread
  // participation (migration 12), and the uploaded User Avatar (migration 13
  // SQLite metadata + local R2 bytes) must all survive backup/restore with the
  // same viewer-specific derived state.
  const bobClient = createPublicClient();
  await bobClient.signIn({ email: seeded.bob.email, password: seeded.bob.password });

  const avatarDownload = assertAvatarDownloadResponse(
    await bobClient.downloadAvatar(seeded.avatarImageUrl),
    seeded.avatarBytes,
    { label: `${label}: download restored User Avatar as Bob` },
  );
  const emoji = await bobClient.listCustomEmoji();
  assert(
    emoji.length === 1 && emoji[0].name === seeded.emojiName,
    `${label}: restored Custom emoji mismatch: ${JSON.stringify(emoji)}`,
  );
  assertAvatarDownloadResponse(
    await bobClient.downloadCustomEmoji(emoji[0].id),
    seeded.emojiBytes,
    { label: `${label}: download restored Custom emoji as Bob` },
  );
  (await client.fork().downloadAvatar(seeded.avatarImageUrl)).assertStatus(
    401,
    `${label}: unauthenticated User Avatar download`,
  );

  const bobConversations = await bobClient.listConversations();
  const bobGeneral = bobConversations.find((conversation) => conversation.id === seeded.conversationId);
  const bobRoom = bobConversations.find((conversation) => conversation.id === seeded.channel.id);
  assert(bobGeneral !== undefined, `${label}: Bob's #general is missing from the restored sidebar`);
  assert(bobRoom !== undefined, `${label}: Bob's Room is missing from the restored sidebar`);
  assert(
    bobGeneral.notificationPreference === seeded.bobGeneralNotifPref,
    `${label}: Bob's restored #general Notification preference was ${JSON.stringify(bobGeneral.notificationPreference)} (expected ${JSON.stringify(seeded.bobGeneralNotifPref)})`,
  );
  assert(
    bobRoom.channel?.topic === seeded.channelTopic,
    `${label}: restored Channel topic was ${JSON.stringify(bobRoom.channel?.topic)} (expected ${JSON.stringify(seeded.channelTopic)})`,
  );
  assert(
    bobRoom.notificationPreference === seeded.bobChannelNotifPref,
    `${label}: Bob's restored Channel Notification preference was ${JSON.stringify(bobRoom.notificationPreference)} (expected ${JSON.stringify(seeded.bobChannelNotifPref)})`,
  );
  assert(
    bobRoom.unreadCount === 1,
    `${label}: Bob's restored Room unreadCount was ${bobRoom.unreadCount} (expected 1 from the partial read)`,
  );
  assert(
    bobRoom.unreadMentionCount === 1,
    `${label}: Bob's restored Room unreadMentionCount was ${bobRoom.unreadMentionCount}`,
  );
  const bobTimeline = await bobClient.listMessages(seeded.channel.id, { limit: 50 });
  const roomRoot1 = bobTimeline.messages?.find((message) => message.id === seeded.roomRoot1.id);
  const roomRoot2 = bobTimeline.messages?.find((message) => message.id === seeded.roomRoot2.id);
  assert(
    roomRoot1 !== undefined && roomRoot2 !== undefined,
    `${label}: restored Room history is missing a seeded root Message`,
  );
  assert(
    roomRoot1.body === seeded.roomRoot1Text && roomRoot2.body === seeded.roomRoot2Text,
    `${label}: restored Room Message body changed`,
  );
  assert(roomRoot1.sequence < roomRoot2.sequence, `${label}: restored Room ordering is wrong`);
  const roomReaction = roomRoot1.reactions?.find(
    (reaction) => reaction.emoji === seeded.roomReactionEmoji,
  );
  assert(
    roomReaction !== undefined &&
      roomReaction.count === 1 &&
      roomReaction.reactedByMe === false &&
      roomReaction.reactors?.[0]?.handle === seeded.handle,
    `${label}: restored Reaction summary changed: ${JSON.stringify(roomReaction)}`,
  );
  assert(
    roomRoot1.thread?.replyCount === 1,
    `${label}: restored Room root replyCount was ${String(roomRoot1.thread?.replyCount)}`,
  );
  assert(
    roomRoot1.threadParticipant === true && roomRoot1.unreadReplyCount === 1,
    `${label}: restored mention-based Thread participation was lost (participant=${String(roomRoot1.threadParticipant)}, unreadReplies=${String(roomRoot1.unreadReplyCount)})`,
  );
  const bobThread = await bobClient.getThread(seeded.channel.id, seeded.roomRoot1.id);
  const roomReply = bobThread.replies?.find((reply) => reply.id === seeded.roomReply.id);
  assert(
    roomReply !== undefined && roomReply.body === seeded.roomReplyText,
    `${label}: restored Room Reply missing or body changed`,
  );
  assert(
    roomReply.mentions?.some((mention) => mention.handle === seeded.bob.handle),
    `${label}: restored Room Reply lost its structured Mention`,
  );
  assert(
    bobThread.threadState?.participant === true &&
      bobThread.threadState?.unreadReplyCount === 1 &&
      bobThread.threadState?.unreadMentionCount === 1,
    `${label}: restored Thread state was unexpected: ${JSON.stringify(bobThread.threadState)}`,
  );
  const bobMentionsResponse = (await bobClient.get("/api/mentions")).assertStatus(
    200,
    `${label}: Bob GET /api/mentions`,
  );
  const bobMentions = bobMentionsResponse.json();
  assert(
    Array.isArray(bobMentions.mentions) &&
      bobMentions.mentions.length === 1 &&
      bobMentions.mentions[0].messageId === seeded.roomReply.id &&
      bobMentions.mentions[0].unread === true &&
      bobMentions.mentions[0].thread?.rootMessageId === seeded.roomRoot1.id &&
      bobMentions.mentions[0].conversation.id === seeded.channel.id &&
      bobMentions.mentions[0].message?.author?.avatar?.imageUrl === seeded.avatarImageUrl,
    `${label}: restored Mentions view mismatch: ${JSON.stringify(bobMentions.mentions)}`,
  );
  assert(
    !bobMentionsResponse.text.includes(seeded.bob.email),
    `${label}: restored Mentions response leaked Bob's email`,
  );

  // Verify v0.2 (migration 16) Pins and FTS5 Search index survived restore.
  const generalPins = await client.listPins(seeded.conversationId);
  assert(
    generalPins.some((pin) => pin.message?.id === seeded.messages.message1.id),
    `${label}: restored #general Pins missing seeded root1: ${JSON.stringify(generalPins)}`,
  );
  const channelPins = await bobClient.listPins(seeded.channel.id);
  assert(
    channelPins.length === 1 && channelPins[0].message?.id === seeded.roomRoot1.id,
    `${label}: restored Channel Pins mismatch: ${JSON.stringify(channelPins)}`,
  );
  const restoredBodySearch = await bobClient.searchMessages(`canary one ${suffix} in:#general`);
  assert(
    restoredBodySearch.results?.some((item) => item.messageId === seeded.messages.message1.id),
    `${label}: restored Search missed #general body match: ${JSON.stringify(restoredBodySearch)}`,
  );
  const restoredAttachmentSearch = await bobClient.searchMessages(
    `restore-canary-${suffix} has:attachment`,
  );
  assert(
    restoredAttachmentSearch.results?.some((item) => item.messageId === seeded.messages.message2.id),
    `${label}: restored Search missed Attachment filename match: ${JSON.stringify(restoredAttachmentSearch)}`,
  );
  const restoredReplySearch = await bobClient.searchMessages(`Room reply mention ${suffix}`);
  assert(
    restoredReplySearch.results?.some((item) => item.messageId === seeded.roomReply.id),
    `${label}: restored Search missed Thread Reply match: ${JSON.stringify(restoredReplySearch)}`,
  );
  const restoredTombstoneSearch = await bobClient.searchMessages(seeded.tombstonedSearchToken);
  assert(
    Array.isArray(restoredTombstoneSearch.results) && restoredTombstoneSearch.results.length === 0,
    `${label}: restored Search unexpectedly returned Tombstoned Message: ${JSON.stringify(restoredTombstoneSearch)}`,
  );

  note(
    `${label}: health 200, sign-in ok, history (2 roots + 1 Reply) ok, Attachment ${seeded.attachmentBytes.length} bytes and User Avatar ${seeded.avatarBytes.length} bytes round-tripped, second-Member partial read/Reaction/Mention/Thread participation, and v0.2 Search/Channel topics/Pins/Notification preferences ok`,
  );
  return { client, timeline, thread, downloadResponse, avatarDownload, bobClient, bobRoom, bobMentions };
}

async function verifyRestoredDataVolume(label, expectedImageId) {
  const container = workerdContainer();
  assert(container !== null, `${label}: workerd container is missing`);
  assert(container.state.running, `${label}: workerd container is not running (status ${container.state.status})`);
  assert(
    container.state.imageId === expectedImageId,
    `${label}: running workerd image ${String(container.state.imageId)} differs from pinned snapshot image ${expectedImageId}`,
  );
  const dataMount = ops.containerDataMount(container.info);
  const ownership = ops.inspectDataOwnership({ dataMount, helperImage: CADDY_IMAGE });
  assert(
    ownership.offenders.length === 0,
    `${label}: /data entries not owned by 65532:65532: ${ownership.offenders.map((entry) => `${entry.path}=${entry.owner}`).join(", ")}`,
  );
  assert(ownership.rootOwner === "65532:65532", `${label}: /data root owner is ${String(ownership.rootOwner)}`);
  assert(!ownership.safetyDirPresent, `${label}: ${RESTORE_SAFETY_DIR_NAME} is still present in /data`);
  assert(ownership.topLevel.includes("confab-Workspace"), `${label}: /data lacks confab-Workspace/`);
  assert(ownership.topLevel.includes("r2"), `${label}: /data lacks r2/`);
  assert(ownership.checked > 0, `${label}: no entries inspected in /data`);
  note(
    `${label}: workerd running image ${container.state.imageId}, ${ownership.checked} /data entries owned by 65532:65532, top-level ${ownership.topLevel.join(", ")}`,
  );
  return ownership;
}

async function assertNoProjectResources(label) {
  const containers = ops.listComposeContainers(projectName);
  const volumes = runDocker(
    ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
    { allowFailure: true },
  ).stdout
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  const networks = runDocker(
    ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
    { allowFailure: true },
  ).stdout
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  assert(
    containers.length === 0 && volumes.length === 0 && networks.length === 0,
    `${label}: leftover Compose resources: containers=${JSON.stringify(containers)} volumes=${JSON.stringify(volumes)} networks=${JSON.stringify(networks)}`,
  );
}

// ---------------------------------------------------------------------------
// Backup / retention phase
// ---------------------------------------------------------------------------

function writeDockerFailureShim() {
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const realDocker = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  assert(realDocker !== "", "Could not locate the docker CLI to build the failure-injection wrapper");
  fs.mkdirSync(failBinDir, { recursive: true });
  const shim = path.join(failBinDir, "docker");
  const quoted = `'${realDocker.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    shim,
    `#!/bin/sh\nif [ "$1" = "cp" ]; then\n  echo "injected docker cp failure for backup failure test" >&2\n  exit 1\nfi\nexec ${quoted} "$@"\n`,
    { mode: 0o755 },
  );
  return failBinDir;
}

function runBackupForDate(date, extraEnv = {}) {
  return runNodeScript("backup.mjs", [], {
    CONFAB_BACKUP_DATE: date,
    ...extraEnv,
  });
}

async function assertWorkerdHealthyAfterBackup(label) {
  await waitForPublicHealth(20_000);
  const container = workerdContainer();
  assert(container !== null && container.state.running, `${label}: workerd is not running after backup`);
  return container;
}

// With a local-path destination configured, a real backup run uploads the
// committed snapshot, writes status.json, and a failing destination makes the
// run exit non-zero while the local snapshot stays committed. Runs on an
// existing date, so the retention result above is unchanged.
/** Makes the local-path destination that later phases restore from, and sets `nasEnv`. */
function initNasDestination() {
  const nasDir = path.join(tmpDir, "nas-repo");
  fs.mkdirSync(nasDir, { mode: 0o700 });
  const passwordFile = path.join(tmpDir, "nas.password");
  nasEnv = {
    CONFAB_DESTINATIONS: "NAS",
    CONFAB_DEST_NAS_REPOSITORY: nasDir,
    CONFAB_DEST_NAS_PASSWORD_FILE: passwordFile,
    CONFAB_DEST_NAS_VERIFY_PERCENT: "100",
  };
  const init = runNodeScript("backup-init-destination.mjs", ["NAS"], nasEnv);
  assert(init.status === 0, `backup:init-destination failed:\n${truncate(`${init.stdout}\n${init.stderr}`)}`);
  return { nasDir, passwordFile, init };
}

/**
 * What BACKUP_TEST_ONLY runs in place of the retention and destination phases: the snapshot that the
 * other phases restore, and its upload. The last backup has no destination, as after those phases.
 */
function prepareSnapshotForSelectedPhases() {
  initNasDestination();
  for (const destinationEnv of [nasEnv, {}]) {
    const backup = runBackupForDate(BACKUP_DATES[BACKUP_DATES.length - 1], destinationEnv);
    assert(backup.status === 0, `the backup for the selected phases failed:\n${truncate(combinedOutput(backup))}`);
  }
}

async function runDestinationPhase() {
  const { nasDir, passwordFile, init } = initNasDestination();
  const destinationEnv = nasEnv;
  const date = BACKUP_DATES[BACKUP_DATES.length - 1];
  const nightlyId = `nightly-${date}`;
  const password = fs.readFileSync(passwordFile, "utf8").trim();
  assert(!`${init.stdout}${init.stderr}`.includes(password), "init printed the repository password");

  const good = runBackupForDate(date, destinationEnv);
  assert(good.status === 0, `backup with a destination failed:\n${truncate(`${good.stdout}\n${good.stderr}`)}`);
  const statusPath = path.join(backupDir, "status.json");
  const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert((fs.statSync(statusPath).mode & 0o777) === 0o600, "status.json is not mode 0600");
  assert(status.local.lastOutcome === "ok" && status.local.snapshotId === nightlyId, "status.json does not record the local snapshot");
  assert(status.local.mode === "quiesced" && status.local.outageMs >= 0, "status.json does not record the outage");
  const nas = status.destinations.NAS;
  assert(nas?.lastOutcome === "ok" && nas.snapshotId === nightlyId && /^[0-9a-f]{8,64}$/.test(nas.resticSnapshot) && nas.lastVerifiedAt !== null, `status.json destination entry: ${JSON.stringify(nas)}`);
  assert(!fs.readFileSync(statusPath, "utf8").includes(password), "status.json holds the password");
  assert(!`${good.stdout}${good.stderr}`.includes(password), "the backup printed the repository password");
  const discovery = await verifyAllSnapshots("after the destination upload");
  assert(discovery.snapshots.some((snapshot) => snapshot.id === nightlyId), "the local snapshot is missing after the upload");
  assert(fs.existsSync(path.join(nasDir, "config")) && fs.existsSync(path.join(nasDir, "snapshots")), "the destination repository was not written");

  // One destination's password file becomes unusable (a rotated file left at 0640): the local snapshot
  // is still taken, the other destination still uploads, and the run exits non-zero.
  const nas2Dir = path.join(tmpDir, "nas2-repo");
  fs.mkdirSync(nas2Dir, { mode: 0o700 });
  const twoEnv = {
    ...destinationEnv,
    CONFAB_DESTINATIONS: "NAS,NAS2",
    CONFAB_DEST_NAS2_REPOSITORY: nas2Dir,
    CONFAB_DEST_NAS2_PASSWORD_FILE: path.join(tmpDir, "nas2.password"),
  };
  const init2 = runNodeScript("backup-init-destination.mjs", ["NAS2"], twoEnv);
  assert(init2.status === 0, `backup:init-destination NAS2 failed:\n${truncate(`${init2.stdout}\n${init2.stderr}`)}`);
  const snapshotDirMtime = () => fs.statSync(path.join(backupDir, "nightly", nightlyId, "manifest.json")).mtimeMs;
  const beforeBad = snapshotDirMtime();
  fs.chmodSync(passwordFile, 0o640);
  const bad = runBackupForDate(date, twoEnv);
  assert(bad.status !== 0, "a backup with an unusable password file exited 0");
  assert(/must be 0600 or 0400/.test(bad.stderr), `unexpected failure text:\n${truncate(bad.stderr)}`);
  assert(/Destination NAS does not upload this run/.test(bad.stderr), `the run did not say NAS was skipped:\n${truncate(bad.stderr)}`);
  assert(!bad.stderr.includes(password), "the failure printed the repository password");
  const keptStatus = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(snapshotDirMtime() > beforeBad, "the local snapshot was not taken again");
  assert(keptStatus.local.lastOutcome === "ok" && keptStatus.local.snapshotId === nightlyId, `status.json local: ${JSON.stringify(keptStatus.local)}`);
  assert(keptStatus.destinations.NAS?.failureCode === "config_invalid" && keptStatus.destinations.NAS.lastSuccessAt === nas.lastSuccessAt, `status.json NAS: ${JSON.stringify(keptStatus.destinations.NAS)}`);
  assert(keptStatus.destinations.NAS2?.lastOutcome === "ok", `status.json NAS2: ${JSON.stringify(keptStatus.destinations.NAS2)}`);
  fs.chmodSync(passwordFile, 0o600);

  // A problem that belongs to no one destination (a typo in a setting's name): the local snapshot is
  // still taken, every destination is config_invalid, and nothing uploads.
  const beforeTypo = snapshotDirMtime();
  const typo = runBackupForDate(date, { ...twoEnv, CONFAB_DEST_NAS_KEEP_DAYLY: "3" });
  assert(typo.status !== 0, "a backup with an unknown destination setting exited 0");
  assert(/no destination uploads this run; the local snapshot is still taken/.test(typo.stderr), `unexpected failure text:\n${truncate(typo.stderr)}`);
  const typoStatus = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(snapshotDirMtime() > beforeTypo && typoStatus.local.lastOutcome === "ok", "the local snapshot was not taken with a global settings problem");
  assert(["NAS", "NAS2"].every((id) => typoStatus.destinations[id]?.failureCode === "config_invalid"), `status.json destinations: ${JSON.stringify(typoStatus.destinations)}`);
  assert(typoStatus.destinations.NAS2.lastSuccessAt === keptStatus.destinations.NAS2.lastSuccessAt, "NAS2 uploaded despite a global settings problem");

  // A run-wide problem that names no destination (an ID that is not an ID): no destination can be
  // recorded as failed, yet the run still exits non-zero, takes the local snapshot, and keeps status.json's entries.
  const beforeUnnamed = snapshotDirMtime();
  const unnamed = runBackupForDate(date, { ...twoEnv, CONFAB_DESTINATIONS: "loc" });
  assert(unnamed.status !== 0, "a backup whose destination list names no usable ID exited 0");
  assert(/the backup destination settings are invalid \(see above\)/.test(unnamed.stderr), `the run did not end on the settings-invalid branch:\n${truncate(unnamed.stderr)}`);
  assert(/no destination uploads this run; the local snapshot is still taken/.test(unnamed.stderr), `unexpected failure text:\n${truncate(unnamed.stderr)}`);
  assert(!/destination\(s\) failed/.test(unnamed.stderr), "the run named failed destinations though none could be named");
  const unnamedStatus = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(snapshotDirMtime() > beforeUnnamed && unnamedStatus.local.lastOutcome === "ok", "the local snapshot was not taken with a destination list that names no ID");
  assert(["NAS", "NAS2"].every((id) => unnamedStatus.destinations[id]?.lastSuccessAt === typoStatus.destinations[id]?.lastSuccessAt), `status.json lost a destination's entry: ${JSON.stringify(unnamedStatus.destinations)}`);

  // A ping URL typed without https://: a warning, the snapshot, and a non-zero exit.
  const beforePing = snapshotDirMtime();
  const badPing = runBackupForDate(date, { ...destinationEnv, CONFAB_BACKUP_PING_URL: "hc-ping.com/abc-not-a-url" });
  assert(badPing.status !== 0, "a backup with a malformed ping URL exited 0");
  assert(/CONFAB_BACKUP_PING_URL must be an http or https URL/.test(badPing.stderr), `unexpected failure text:\n${truncate(badPing.stderr)}`);
  assert(!badPing.stderr.includes("abc-not-a-url"), "the run printed the ping URL");
  const pingStatus = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(snapshotDirMtime() > beforePing && pingStatus.local.lastOutcome === "ok" && pingStatus.destinations.NAS?.lastOutcome === "ok", "a malformed ping URL stopped the snapshot or the upload");
  await assertWorkerdHealthyAfterBackup("after the settings-problem runs");
  const broken = path.join(tmpDir, "nas-gone");
  const failing = runBackupForDate(date, { ...destinationEnv, CONFAB_DEST_NAS_REPOSITORY: broken });
  assert(failing.status !== 0, "a backup to a missing local repository exited 0");
  const failedStatus = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(failedStatus.destinations.NAS.lastOutcome === "failed", "status.json does not record the failed destination");
  assert(failedStatus.destinations.NAS.lastSuccessAt === pingStatus.destinations.NAS.lastSuccessAt, "status.json lost the last success");
  await verifyAllSnapshots("after a failed destination");
  checkSummaries.push(
    "local-path destination: init, upload, listing and read-back verification, status.json (0600, no secret), and a failing destination exits non-zero with the local snapshot committed",
    "a wrong secret file rejects only its destination, an unknown setting rejects every destination, a destination list that names no usable ID fails the run without naming one, and a malformed ping URL warns: each run still takes the local snapshot and exits non-zero",
  );
  await runLocalSignalPhase(date);
}

/**
 * Starts a backup in its own process group and resolves when it exits. A shim
 * docker on PATH holds `docker cp` for a few seconds, after touching a marker,
 * so a signal can land while workerd is stopped and the copy is running.
 */
function startSlowCopyBackup(date, marker) {
  const binDir = path.join(tmpDir, "slow-cp-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const realDocker = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  const quoted = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!/bin/sh\nif [ "$1" = "cp" ]; then\n  touch ${quoted(marker)}\n  sleep 6\nfi\nexec ${quoted(realDocker)} "$@"\n`,
    { mode: 0o755 },
  );
  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "scripts", "backup.mjs")], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...scriptEnv({ CONFAB_BACKUP_DATE: date, PATH: `${binDir}:${process.env.PATH ?? ""}` }) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => output };
}

// A signal while workerd is stopped for the copy: workerd is restarted, the
// partial staging and the lock are removed, status.json records interrupted,
// and the exit status is 128 plus the signal number. SIGHUP goes to the whole
// process group with stdout and stderr closed, as a dropped SSH session
// delivers it (the docker cp child dies with it); SIGTERM and SIGQUIT go to
// the node process alone, so the copy runs to its end first.
async function runLocalSignalPhase(date) {
  const cases = [
    { name: "SIGHUP", exitCode: 129, toGroup: true },
    { name: "SIGTERM", exitCode: 143, toGroup: false },
    { name: "SIGQUIT", exitCode: 131, toGroup: false },
  ];
  for (const { name, exitCode, toGroup } of cases) {
    const marker = path.join(tmpDir, `copy-started-${name}`);
    fs.rmSync(marker, { force: true });
    const statusBefore = JSON.parse(fs.readFileSync(path.join(backupDir, "status.json"), "utf8"));
    const run = startSlowCopyBackup(date, marker);
    await ops.poll(() => (fs.existsSync(marker) ? true : undefined), `${name}: the copy to start`, 120_000, 100);
    const container = workerdContainer();
    assert(container !== null && !container.state.running, `${name}: workerd is not stopped during the copy`);
    if (toGroup) {
      run.child.stdout.destroy();
      run.child.stderr.destroy();
      process.kill(-run.child.pid, name);
    } else {
      run.child.kill(name);
    }
    const exit = await run.exited;
    assert(exit.code === exitCode, `${name}: the run exited ${exit.code} (signal ${exit.signal}), not ${exitCode}:\n${truncate(run.output())}`);
    await assertWorkerdHealthyAfterBackup(`after ${name} during the copy`);
    assert(!fs.existsSync(path.join(backupDir, ".backup.lock")), `${name}: the backup lock is still there`);
    const leftovers = fs.readdirSync(backupDir).filter((entry) => entry.startsWith(".staging") || entry.startsWith(".replaced"));
    assert(leftovers.length === 0, `${name}: partial staging left behind: ${leftovers.join(", ")}`);
    const status = JSON.parse(fs.readFileSync(path.join(backupDir, "status.json"), "utf8"));
    assert(status.local.lastOutcome === "failed" && status.local.failureCode === "interrupted", `${name}: status.json local: ${JSON.stringify(status.local)}`);
    assert(status.local.lastSuccessAt === statusBefore.local.lastSuccessAt, `${name}: status.json lost the last success`);
    await verifyAllSnapshots(`after ${name} during the copy`);
    note(`${name} ${toGroup ? "to the process group" : "to the backup process"} during docker cp: exit ${exit.code}, workerd healthy, no lock, no staging, status.json interrupted`);
  }
  const next = runBackupForDate(date);
  assert(next.status === 0, `the backup after the interrupted runs failed:\n${truncate(combinedOutput(next))}`);
  checkSummaries.push("SIGHUP to the process group (output closed), and SIGTERM and SIGQUIT to the process, during the copy: workerd restarted and healthy, no lock or staging left, status.json interrupted, exit 128 + signal, next run ok");
}

async function runRetentionPhase() {
  let failureInjected = false;

  // A destination inside the live data volume must be refused before any
  // service disruption or snapshot directory creation.
  const volumeMount = runDocker([
    "volume",
    "inspect",
    `${projectName}_data`,
    "--format",
    "{{.Mountpoint}}",
  ]).stdout.trim();
  assert(volumeMount.startsWith("/"), `unexpected data volume mountpoint: ${JSON.stringify(volumeMount)}`);
  const destinationInsideVolume = path.join(volumeMount, "backups");
  const insideResult = runNodeScript("backup.mjs", [], {
    CONFAB_BACKUP_DATE: BACKUP_DATES[0],
    CONFAB_BACKUP_DIR: destinationInsideVolume,
  });
  assert(
    insideResult.status !== 0,
    `backup with a destination inside the live data volume should be refused:\n${combinedOutput(insideResult)}`,
  );
  assert(
    /inside the live data volume/i.test(combinedOutput(insideResult)),
    `backup destination separation error is missing:\n${combinedOutput(insideResult)}`,
  );
  await assertWorkerdHealthyAfterBackup("after rejected in-volume backup destination");
  assert(
    !fs.existsSync(backupDir),
    "a refused backup destination must not create a snapshot directory",
  );
  note(
    `backup destination inside the live data volume (${destinationInsideVolume}) refused before stopping workerd; service untouched`,
  );
  checkSummaries.push("backup destination inside live data volume refused before any service disruption");

  // A pre-stopped workerd: the data is already quiescent, so the backup copies
  // it and leaves the service as it found it (stopped). The 2026-11-14
  // snapshot is older than the rest and is pruned by the final retention pass.
  compose(["stop", "--timeout", "30", "workerd"], { timeoutMs: 60_000 });
  const stoppedContainer = workerdContainer();
  assert(
    stoppedContainer !== null &&
      !stoppedContainer.state.running &&
      stoppedContainer.state.exitCode === 0,
    `workerd should be stopped cleanly before the pre-stopped backup check (state ${stoppedContainer?.state.status}, exit ${String(stoppedContainer?.state.exitCode)})`,
  );
  const stoppedBackup = runBackupForDate("2026-11-14");
  assert(
    stoppedBackup.status === 0,
    `backup with workerd already stopped failed (exit ${stoppedBackup.status}):\n${truncate(combinedOutput(stoppedBackup))}`,
  );
  assert(
    /already stopped/i.test(combinedOutput(stoppedBackup)),
    `already-stopped backup should say it left workerd stopped:\n${truncate(combinedOutput(stoppedBackup))}`,
  );
  const stillStopped = workerdContainer();
  assert(
    stillStopped !== null && !stillStopped.state.running,
    "backup must leave an already-stopped workerd stopped",
  );
  const stoppedManifest = readSnapshotManifest("nightly", "nightly-2026-11-14");
  assert(
    stoppedManifest.capture.mode === "quiesced" && stoppedManifest.capture.workerdWasRunning === false,
    "already-stopped backup manifest should record workerdWasRunning=false",
  );
  assertCleanBackupRoot("after already-stopped backup");
  compose(["start", "workerd"], { timeoutMs: 60_000 });
  await waitForPublicHealth(30_000);
  note(
    "backup with workerd already stopped: copied quiescent data, left workerd stopped (workerdWasRunning=false), then restarted the stack and verified health",
  );
  checkSummaries.push("already-stopped workerd: quiescent backup succeeds and leaves the service stopped without restarting it");

  for (const date of BACKUP_DATES) {
    if (!failureInjected && date === "2026-11-29") {
      // Inject a real docker-cp failure via a PATH wrapper after two good
      // snapshots exist, proving failures are visible, workerd restarts, and
      // prior snapshots are neither pruned nor deleted.
      const before = await verifyAllSnapshots("before injected backup failure");
      const beforeIds = snapshotIdsFromDiscovery(before);
      const beforeManifests = new Map(
        before.snapshots.map((snapshot) => [snapshot.id, JSON.stringify(snapshot.manifest)]),
      );
      const failBin = writeDockerFailureShim();
      const failed = runBackupForDate(FAILED_BACKUP_DATE, {
        PATH: `${failBin}:${process.env.PATH ?? ""}`,
      });
      assert(
        failed.status !== 0,
        `injected docker cp failure should make backup exit non-zero; got exit 0:\n${combinedOutput(failed)}`,
      );
      assert(
        /injected docker cp failure/i.test(combinedOutput(failed)),
        `backup failure output should surface the injected docker cp error:\n${combinedOutput(failed)}`,
      );
      assert(
        /workerd (?:was )?restarted/i.test(combinedOutput(failed)),
        `backup failure output should report that workerd was restarted:\n${combinedOutput(failed)}`,
      );
      await assertWorkerdHealthyAfterBackup("after injected backup failure");
      assert(
        !fs.existsSync(snapshotDir("nightly", `nightly-${FAILED_BACKUP_DATE}`)),
        `failed backup unexpectedly left a snapshot for ${FAILED_BACKUP_DATE}`,
      );
      assertCleanBackupRoot("after injected backup failure");
      const afterFailed = await verifyAllSnapshots("after injected backup failure");
      assert(
        JSON.stringify(snapshotIdsFromDiscovery(afterFailed)) === JSON.stringify(beforeIds),
        `failed backup changed existing snapshots: before ${JSON.stringify(beforeIds)}, after ${JSON.stringify(snapshotIdsFromDiscovery(afterFailed))}`,
      );
      for (const snapshot of afterFailed.snapshots) {
        assert(
          beforeManifests.get(snapshot.id) === JSON.stringify(snapshot.manifest),
          `failed backup modified manifest of prior snapshot ${snapshot.id}`,
        );
      }
      note(
        `injected docker cp failure: backup exited ${failed.status}, workerd restarted, health 200, no partial snapshot, prior ${beforeIds.nightly.length} nightly + ${beforeIds.weekly.length} weekly preserved`,
      );
      checkSummaries.push("backup copy-failure path: non-zero exit, workerd restarted, prior snapshots preserved and unpruned");
      failureInjected = true;
    }

    const result = runBackupForDate(date);
    assert(
      result.status === 0,
      `backup for ${date} failed (exit ${result.status}):\n${truncate(combinedOutput(result))}`,
    );
    assert(
      combinedOutput(result).includes(`nightly-${date}`),
      `backup output for ${date} does not mention nightly-${date}:\n${truncate(combinedOutput(result))}`,
    );
    const container = await assertWorkerdHealthyAfterBackup(`backup ${date}`);
    assertCleanBackupRoot(`after backup ${date}`);
    const manifest = readSnapshotManifest("nightly", `nightly-${date}`);
    assert(manifest.backupDate === date, `nightly-${date} manifest backupDate is ${manifest.backupDate}`);
    assert(manifest.image.app.id === container.state.imageId, `nightly-${date} manifest image id differs from running image`);
    const weekly = manifest.weekday === 7 ? `weekly-${manifest.week}` : null;
    if (weekly !== null) {
      assert(
        fs.existsSync(snapshotDir("weekly", weekly)),
        `Sunday backup ${date} was not promoted to ${weekly}`,
      );
    }
    note(
      `backup ${date}: nightly-${date}${weekly === null ? "" : ` + ${weekly}`} committed, workerd healthy (outage ${manifest.capture.maintenanceWindowMs}ms)`,
    );
  }

  assert(failureInjected, "backup failure injection did not run");
  const discovery = await verifyAllSnapshots("final retention");
  const ids = snapshotIdsFromDiscovery(discovery);
  assert(
    JSON.stringify(ids.nightly) === JSON.stringify(EXPECTED_KEPT_NIGHTLY),
    `nightly retention mismatch:\n  expected ${JSON.stringify(EXPECTED_KEPT_NIGHTLY)}\n  actual   ${JSON.stringify(ids.nightly)}`,
  );
  assert(
    JSON.stringify(ids.weekly) === JSON.stringify(EXPECTED_KEPT_WEEKLY),
    `weekly retention mismatch:\n  expected ${JSON.stringify(EXPECTED_KEPT_WEEKLY)}\n  actual   ${JSON.stringify(ids.weekly)}`,
  );
  for (const pruned of EXPECTED_PRUNED) {
    assert(!fs.existsSync(path.join(backupDir, ...pruned.split("/"))), `expected pruned snapshot to be gone: ${pruned}`);
  }
  assert(
    fs.existsSync(snapshotDir("weekly", "weekly-2026-W47")),
    "weekly-2026-W47 (promoted from pruned nightly-2026-11-22) did not survive nightly pruning",
  );
  assert(
    !fs.existsSync(snapshotDir("nightly", "nightly-2026-11-22")),
    "nightly-2026-11-22 should have been pruned while its weekly promotion remains",
  );

  // Retained snapshot manifests must record consistent image, Worker layout,
  // config metadata, and Caddy-volume exclusions.
  const container = workerdContainer();
  for (const snapshot of discovery.snapshots) {
    const manifest = snapshot.manifest;
    assert(manifest.image.app.id === container.state.imageId, `${snapshot.id}: image id mismatch`);
    assert(manifest.image.pinned.workerd === "1.20261217.1", `${snapshot.id}: unexpected workerd ${manifest.image.pinned.workerd}`);
    assert(manifest.image.pinned.caddy === "2.11.9", `${snapshot.id}: unexpected caddy ${manifest.image.pinned.caddy}`);
    assert(manifest.worker.name === "confab" && manifest.worker.sqliteDir === "confab-Workspace", `${snapshot.id}: wrong Worker layout`);
    assert(manifest.config.files.some((file) => file.name === "compose"), `${snapshot.id}: compose config missing`);
    assert(manifest.config.files.some((file) => file.name === "env"), `${snapshot.id}: env config missing`);
    assert(manifest.config.files.some((file) => file.name === "wrangler"), `${snapshot.id}: wrangler config missing`);
    assert(
      manifest.config.excludedVolumes.includes(`${projectName}_proxy-data`) &&
        manifest.config.excludedVolumes.includes(`${projectName}_proxy-config`),
      `${snapshot.id}: Caddy certificate volumes were not recorded as excluded: ${JSON.stringify(manifest.config.excludedVolumes)}`,
    );
    assert(
      !manifest.config.files.some((file) => /caddy-(?:data|config)/.test(file.storage)),
      `${snapshot.id}: Caddy certificate volumes must not be captured as config files`,
    );
  }
  const weeklyW47 = readSnapshotManifest("weekly", "weekly-2026-W47");
  assert(weeklyW47.promotedFrom === "nightly-2026-11-22", "weekly-2026-W47 promotion source mismatch");
  assert(weeklyW47.kind === "weekly" && weeklyW47.week === "2026-W47", "weekly-2026-W47 identity mismatch");
  assert(weeklyW47.data.files.length > 0 && weeklyW47.data.totalBytes > 0, "weekly-2026-W47 has empty data");

  assert(discovery.snapshots.length === DEFAULT_RETENTION.nightly + DEFAULT_RETENTION.weekly, `expected 11 retained snapshots, found ${discovery.snapshots.length}`);
  const expectedRetainedSnapshots = EXPECTED_KEPT_NIGHTLY.length + EXPECTED_KEPT_WEEKLY.length;
  note(
    `retention verified: ${ids.nightly.length} nightly (${ids.nightly.join(", ")}) + ${ids.weekly.length} weekly (${ids.weekly.join(", ")}); pruned ${EXPECTED_PRUNED.length} (${EXPECTED_PRUNED.join(", ")}); all ${expectedRetainedSnapshots} retained snapshots pass full manifest/data/config checksum verification`,
  );
  checkSummaries.push(
    `retention: ${EXPECTED_KEPT_NIGHTLY.length} nightly + ${EXPECTED_KEPT_WEEKLY.length} weekly kept, ${EXPECTED_PRUNED.length} pruned, weekly-2026-W47 survives pruned source nightly; all retained snapshots checksum-valid`,
  );
  return { ids, totalBytes: discovery.snapshots.reduce((sum, snapshot) => sum + snapshot.manifest.data.totalBytes, 0) };
}

// ---------------------------------------------------------------------------
// Restore phases
// ---------------------------------------------------------------------------

async function runRestoreSuccessPhase() {
  const driftedEnv = Buffer.concat([
    originalEnvContent,
    Buffer.from(`# drifted configuration before restore ${suffix}\n`),
  ]);
  fs.writeFileSync(envFile, driftedEnv);
  note("drifted the env file and removed all containers, networks, and the live data volume (compose down -v)");
  compose(["down", "-v", "--remove-orphans", "--timeout", "30"], { timeoutMs: 120_000 });
  await assertNoProjectResources("after wiping live data");
  assert(fs.existsSync(backupDir), "backup directory disappeared when live data was wiped");

  const result = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID], {
    CONFAB_HEALTH_TIMEOUT_SECONDS: "30",
  });
  assert(
    result.status === 0,
    `restore of ${RESTORE_SNAPSHOT_ID} failed (exit ${result.status}):\n${truncate(combinedOutput(result))}`,
  );
  assert(
    combinedOutput(result).includes("Restore complete"),
    `restore output is missing completion summary:\n${truncate(combinedOutput(result))}`,
  );
  assert(
    combinedOutput(result).includes("owned by 65532:65532"),
    `restore output does not confirm 65532:65532 ownership:\n${truncate(combinedOutput(result))}`,
  );

  assert(
    fs.readFileSync(envFile).equals(originalEnvContent),
    "restore did not restore the snapshot's env file contents",
  );
  assertEnvFileOwnership("after restore");
  const repoHashesAfter = repoConfigHashes();
  for (const relative of REPO_CONFIG_PATHS) {
    assert(
      repoHashesAfter[relative] === repoHashesBefore[relative],
      `restore changed repository deployment config ${relative}`,
    );
  }
  note("restored deployment configuration matches the snapshot; drifted env file replaced; repository config unchanged");

  const manifest = readSnapshotManifest("nightly", RESTORE_SNAPSHOT_ID);
  const ownership = await verifyRestoredDataVolume("post-restore", manifest.image.app.id);
  const boundary = await verifySeededStateThroughPublicBoundary("post-restore");
  checkSummaries.push(
    `restore after wiping live data: config restored, /data ${ownership.checked} entries owned 65532:65532, pinned image ${manifest.image.app.id}, health/sign-in/history/Reply/Attachment plus migrations 9–16 read-state/Reaction/Mention/Thread-participation/User-Avatar/Search/Channel-topic/Pin/Notification-preference data verified`,
  );
  return { boundary, manifest, ownership };
}

async function runRollbackFailurePhase(restored) {
  const markerText = `post-restore live marker ${suffix}`;
  const marker = await restored.boundary.client.sendMessage(seeded.conversationId, {
    body: markerText,
    expectedStatus: 201,
  });
  assert(marker?.id, "marker Message response is missing an id");
  note(`created live marker Message ${marker.id} not present in the snapshot`);

  const liveBobAvatarBytes = makeAvatarPng(
    { top: [190, 18, 60], bottom: [234, 88, 12], accent: [255, 247, 237] },
    64,
  );
  const liveBobAvatarSession = await restored.boundary.bobClient.uploadAvatar(liveBobAvatarBytes);
  const liveBobAvatarUrl = liveBobAvatarSession.user?.avatar?.imageUrl ?? null;
  assert(
    typeof liveBobAvatarUrl === "string" && liveBobAvatarUrl.startsWith("/api/avatars/avt_"),
    `unexpected live Bob Avatar upload response: ${JSON.stringify(liveBobAvatarSession.user?.avatar)}`,
  );
  note(`uploaded post-restore live User Avatar ${liveBobAvatarUrl} for Bob not present in the snapshot`);

  // Also add post-restore v0.2 state (Pin on live marker, new Channel with topic,
  // and Admin's Notification preference on #general) to prove rollback preserves
  // Search, Channel topics, Pins, and Notification preferences cleanly.
  await restored.boundary.client.pinMessage(seeded.conversationId, marker.id, {
    expectedStatus: 201,
  });
  const liveRollbackTopic = `Post-restore rollback Channel topic ${suffix}`;
  const rollbackChannel = await restored.boundary.client.createChannel({
    slug: `rollback-channel-${suffix}`,
    visibility: "public",
  });
  await restored.boundary.client.updateChannelTopic(rollbackChannel.id, liveRollbackTopic);
  await restored.boundary.client.setNotificationPreference(seeded.conversationId, "all");
  note(
    `created post-restore live Pin on ${marker.id}, Channel #${rollbackChannel.slug} with topic, and Admin #general Notification preference "all"`,
  );

  const envWithCanary = Buffer.concat([
    originalEnvContent,
    Buffer.from(`# rollback canary before failed restore ${suffix}\n`),
  ]);
  fs.writeFileSync(envFile, envWithCanary);
  const failingHealthUrl = `http://${LOCAL_HOST}/api/health-unavailable`;
  const failure = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID], {
    CONFAB_HEALTH_URL: failingHealthUrl,
    CONFAB_HEALTH_TIMEOUT_SECONDS: "3",
  });
  assert(
    failure.status !== 0,
    `restore with a failing health URL unexpectedly exited 0:\n${truncate(combinedOutput(failure))}`,
  );
  assert(
    /rollback/i.test(combinedOutput(failure)),
    `failed restore output does not report a rollback:\n${truncate(combinedOutput(failure))}`,
  );
  await waitForPublicHealth(30_000);
  const container = workerdContainer();
  assert(container !== null && container.state.running, "workerd is not running after restore rollback");
  assert(
    container.state.imageId === restored.manifest.image.app.id,
    "workerd image changed after restore rollback",
  );

  assert(
    fs.readFileSync(envFile).equals(envWithCanary),
    "failed restore did not roll back the env file configuration",
  );
  assertEnvFileOwnership("after rollback");
  const afterRollback = await verifySeededStateThroughPublicBoundary("post-rollback", {
    extraMessageBodies: [markerText],
  });
  const markerStillPresent = afterRollback.timeline.messages.some((message) => message.id === marker.id && message.body === markerText);
  assert(markerStillPresent, "rollback lost the pre-restore live marker Message");
  const bobMeAfterRollback = await afterRollback.bobClient.getMe();
  assert(
    bobMeAfterRollback.user?.avatar?.imageUrl === liveBobAvatarUrl,
    `rollback lost Bob's pre-restore live Avatar metadata: ${JSON.stringify(bobMeAfterRollback.user?.avatar)}`,
  );
  assertAvatarDownloadResponse(
    await afterRollback.client.downloadAvatar(liveBobAvatarUrl),
    liveBobAvatarBytes,
    { label: "post-rollback live Bob User Avatar download" },
  );
  const rollbackMarkerSearch = await afterRollback.client.searchMessages(
    `post-restore live marker ${suffix}`,
  );
  assert(
    rollbackMarkerSearch.results?.some((item) => item.messageId === marker.id),
    `rollback lost Search index entry for live marker Message ${marker.id}: ${JSON.stringify(rollbackMarkerSearch)}`,
  );
  const rollbackGeneralPins = await afterRollback.client.listPins(seeded.conversationId);
  assert(
    rollbackGeneralPins.some((pin) => pin.message?.id === marker.id),
    `rollback lost live marker Pin ${marker.id}: ${JSON.stringify(rollbackGeneralPins)}`,
  );
  const rollbackAdminConversations = await afterRollback.client.listConversations();
  const rollbackAdminGeneral = rollbackAdminConversations.find((c) => c.id === seeded.conversationId);
  const rollbackChannelAfter = rollbackAdminConversations.find((c) => c.id === rollbackChannel.id);
  assert(
    rollbackAdminGeneral?.notificationPreference === "all",
    `rollback lost Admin's live #general Notification preference: ${JSON.stringify(rollbackAdminGeneral?.notificationPreference)}`,
  );
  assert(
    rollbackChannelAfter?.channel?.topic === liveRollbackTopic,
    `rollback lost live rollback Channel topic: ${JSON.stringify(rollbackChannelAfter?.channel)}`,
  );
  await verifyRestoredDataVolume("post-rollback", restored.manifest.image.app.id);
  note(
    `failed restore exited ${failure.status}; rolled back data, configuration, and stack; health 200, pre-restore live Message ${marker.id}, Attachment, seeded & live User Avatars, and live Search/Channel-topic/Pin/Notification-preference state still intact`,
  );
  checkSummaries.push(
    "failed restore rollback: non-zero exit, pre-restore data (live marker Message + Attachment + seeded & live User Avatars + read-state/Mention + v0.2 Search/Channel-topic/Pin/Notification-preference state), env configuration, and prior stack restored",
  );
}

async function runCorruptSnapshotPreflightPhase(restored) {
  const source = snapshotDir("nightly", RESTORE_SNAPSHOT_ID);
  const target = snapshotDir("nightly", CORRUPT_SNAPSHOT_ID);
  assert(!fs.existsSync(target), `corrupt snapshot target already exists: ${target}`);
  fs.cpSync(source, target, { recursive: true });
  // Make the copy a valid-looking nightly for 2026-12-14 (Monday), then corrupt
  // one data byte so only the checksum verification can catch it.
  const manifestPath = path.join(target, MANIFEST_FILE_NAME);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.id = CORRUPT_SNAPSHOT_ID;
  manifest.backupDate = "2026-12-14";
  manifest.weekday = 1;
  manifest.week = "2026-W51";
  manifest.createdAt = new Date().toISOString();
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const victimRelative = manifest.data.files.find((file) => file.path.startsWith("r2/"))?.path ?? manifest.data.files[0].path;
  const victimPath = path.join(target, "data", ...victimRelative.split("/"));
  const bytes = fs.readFileSync(victimPath);
  bytes[0] = bytes[0] ^ 0xff;
  fs.writeFileSync(victimPath, bytes);

  try {
    const failure = runNodeScript("restore.mjs", ["--snapshot", CORRUPT_SNAPSHOT_ID], {
      CONFAB_HEALTH_TIMEOUT_SECONDS: "5",
    });
    assert(
      failure.status !== 0,
      `restore of corrupted snapshot unexpectedly exited 0:\n${truncate(combinedOutput(failure))}`,
    );
    assert(
      /integrity verification|checksum mismatch/i.test(combinedOutput(failure)),
      `corrupt snapshot rejection did not mention integrity/checksum:\n${truncate(combinedOutput(failure))}`,
    );
    assert(
      /no live state was changed/i.test(combinedOutput(failure)),
      `corrupt snapshot rejection should state that live state was untouched:\n${truncate(combinedOutput(failure))}`,
    );
    assertCleanBackupRoot("after corrupt snapshot rejection");
    await verifySeededStateThroughPublicBoundary("post-corrupt-rejection");
    await verifyRestoredDataVolume("post-corrupt-rejection", restored.manifest.image.app.id);
    note(`corrupt snapshot ${CORRUPT_SNAPSHOT_ID} rejected before touching live state; prior live state and health intact`);
    checkSummaries.push("corrupt snapshot preflight: rejected on checksum mismatch with no live-state changes (including read-state/Mention state)");
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

async function runImageMismatchPreflightPhase(restored) {
  const source = snapshotDir("nightly", RESTORE_SNAPSHOT_ID);
  const target = snapshotDir("nightly", IMAGE_MISMATCH_SNAPSHOT_ID);
  assert(!fs.existsSync(target), `image-mismatch snapshot target already exists: ${target}`);
  fs.cpSync(source, target, { recursive: true });
  // Make the copy a valid-looking nightly for 2026-12-15 (Tuesday) but record
  // a different pinned app image ID, so only the pinned-image preflight can
  // reject it.
  const manifestPath = path.join(target, MANIFEST_FILE_NAME);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.id = IMAGE_MISMATCH_SNAPSHOT_ID;
  manifest.backupDate = "2026-12-15";
  manifest.weekday = 2;
  manifest.week = "2026-W51";
  manifest.createdAt = new Date().toISOString();
  manifest.image.app.id = `sha256:${"0".repeat(64)}`;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  try {
    const failure = runNodeScript("restore.mjs", ["--snapshot", IMAGE_MISMATCH_SNAPSHOT_ID], {
      CONFAB_HEALTH_TIMEOUT_SECONDS: "5",
    });
    assert(
      failure.status !== 0,
      `restore with a mismatched pinned image unexpectedly exited 0:\n${truncate(combinedOutput(failure))}`,
    );
    assert(
      /does not match the snapshot's recorded pinned image/i.test(combinedOutput(failure)),
      `pinned-image rejection message is missing:\n${truncate(combinedOutput(failure))}`,
    );
    assert(
      /Restore requires the same pinned version/i.test(combinedOutput(failure)),
      `pinned-image rejection should require the same pinned version:\n${truncate(combinedOutput(failure))}`,
    );
    assertCleanBackupRoot("after image-mismatch rejection");
    await verifySeededStateThroughPublicBoundary("post-image-mismatch-rejection");
    await verifyRestoredDataVolume("post-image-mismatch-rejection", restored.manifest.image.app.id);
    note(
      `snapshot ${IMAGE_MISMATCH_SNAPSHOT_ID} with a different recorded pinned image ID rejected before touching live state`,
    );
    checkSummaries.push("pinned image mismatch preflight: rejected before stopping workerd; live state unchanged (including read-state/Mention state)");
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

async function runTamperedSnapshotPreflightPhase(restored) {
  const source = snapshotDir("nightly", RESTORE_SNAPSHOT_ID);
  const target = snapshotDir("nightly", TAMPERED_SNAPSHOT_ID);
  const sentinelEnvPath = path.join(tmpDir, "tampered-sentinel.env");
  const escapeTarget = path.join(tmpDir, "tampered-escape-file");

  const runCase = (label, mutateSnapshot, expectedPattern) => {
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(escapeTarget, { force: true });
    fs.writeFileSync(sentinelEnvPath, "# untouched sentinel\n", { mode: 0o640 });
    fs.cpSync(source, target, { recursive: true });
    const manifestPath = path.join(target, MANIFEST_FILE_NAME);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.id = TAMPERED_SNAPSHOT_ID;
    manifest.backupDate = "2026-12-16";
    manifest.weekday = 3;
    manifest.week = "2026-W51";
    manifest.createdAt = new Date().toISOString();
    mutateSnapshot(target, manifest);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const failure = runNodeScript("restore.mjs", ["--snapshot", TAMPERED_SNAPSHOT_ID], {
      CONFAB_ENV_FILE: sentinelEnvPath,
      CONFAB_HEALTH_TIMEOUT_SECONDS: "5",
    });
    assert(
      failure.status !== 0,
      `tampered snapshot (${label}) unexpectedly exited 0:\n${truncate(combinedOutput(failure))}`,
    );
    assert(
      expectedPattern.test(combinedOutput(failure)),
      `tampered snapshot (${label}) rejection output did not match ${expectedPattern}:\n${truncate(combinedOutput(failure))}`,
    );
    assert(
      fs.readFileSync(sentinelEnvPath, "utf8") === "# untouched sentinel\n",
      `tampered snapshot (${label}) modified target env file before failing`,
    );
    assert(
      !fs.existsSync(escapeTarget),
      `tampered snapshot (${label}) wrote outside allowed targets at ${escapeTarget}`,
    );
  };

  try {
    runCase(
      "unknown config entry name",
      (dir, manifest) => {
        const extraRel = "config/files/pwn.sh";
        const extraAbs = path.join(dir, ...extraRel.split("/"));
        const bytes = Buffer.from("#!/bin/sh\necho pwn\n", "utf8");
        fs.writeFileSync(extraAbs, bytes);
        manifest.config.files.push({
          name: "rogueScript",
          originalPath: "scripts/pwn.sh",
          scope: "repo",
          storage: extraRel,
          size: bytes.length,
          sha256: ops.sha256Buffer(bytes),
          mode: "0644",
        });
      },
      /allowlist/i,
    );

    runCase(
      "external scope on non-env/compose entry",
      (_dir, manifest) => {
        const caddyEntry = manifest.config.files.find((entry) => entry.name === "caddyfile");
        caddyEntry.scope = "external";
        caddyEntry.originalPath = escapeTarget;
      },
      /external/i,
    );

    runCase(
      "setuid mode 4755",
      (_dir, manifest) => {
        const composeEntry = manifest.config.files.find((entry) => entry.name === "compose");
        composeEntry.mode = "4755";
      },
      /setuid|setgid|sticky|special/i,
    );

    runCase(
      "privileged compose.yaml tampered in snapshot",
      (dir, manifest) => {
        const composeEntry = manifest.config.files.find((entry) => entry.name === "compose");
        const composePath = path.join(dir, ...composeEntry.storage.split("/"));
        const tampered = fs
          .readFileSync(composePath, "utf8")
          .replace("    read_only: true", "    privileged: true\n    read_only: true");
        const bytes = Buffer.from(tampered, "utf8");
        fs.writeFileSync(composePath, bytes);
        composeEntry.size = bytes.length;
        composeEntry.sha256 = ops.sha256Buffer(bytes);
      },
      /privileged/i,
    );

    assertCleanBackupRoot("after tampered snapshot rejections");
    await verifySeededStateThroughPublicBoundary("post-tampered-rejection");
    await verifyRestoredDataVolume("post-tampered-rejection", restored.manifest.image.app.id);
    note("tampered snapshots (unknown name, external non-env/compose, setuid mode, privileged compose) rejected before disk write");
    checkSummaries.push("tampered snapshot preflight: unknown config names, external paths, setuid modes, and privileged compose rejected before disk write");
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(sentinelEnvPath, { force: true });
    fs.rmSync(escapeTarget, { force: true });
  }
}

// A new host: the checkout is in place, but there is no env file, container,
// network, or volume. A restore that fails after the data swap must delete the
// env file it created and leave no restored container running.
async function runFreshHostRollbackPhase() {
  compose(["down", "-v", "--remove-orphans", "--timeout", "30"], { timeoutMs: 120_000 });
  await assertNoProjectResources("before the fresh-host restore");
  fs.rmSync(envFile);
  const failure = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID], {
    CONFAB_HEALTH_URL: `http://${LOCAL_HOST}/api/health-unavailable`,
    CONFAB_HEALTH_TIMEOUT_SECONDS: "3",
  });
  const output = combinedOutput(failure);
  assert(failure.status !== 0, `fresh-host restore with a failing health URL unexpectedly exited 0:\n${truncate(output)}`);
  for (const expected of [
    `Restored configuration env -> ${envFile} (mode 0640, owner ${OPERATOR_ENV_OWNER.uid}:65532`,
    "Restore failed after it began replacing /data",
    `Removed newly created configuration file ${envFile} during rollback.`,
    "No previous workerd container existed",
  ]) {
    assert(output.includes(expected), `fresh-host restore output is missing ${JSON.stringify(expected)}:\n${truncate(output)}`);
  }
  assert(!fs.existsSync(envFile), `fresh-host rollback did not delete the env file it created at ${envFile}`);
  const left = ops.listComposeContainers(projectName);
  assert(left.length === 0, `fresh-host rollback left restored containers behind: ${JSON.stringify(left)}`);
  // Put the env file back so cleanup's docker compose can run.
  fs.writeFileSync(envFile, originalEnvContent, { mode: 0o640 });
  note("fresh-host restore failed after the data swap; rollback deleted the env file it created and removed the restored containers");
  checkSummaries.push("fresh-host rollback: a restore that fails after the data swap deletes the env file it created and leaves no container");
}

// ---------------------------------------------------------------------------
// Restoring from a backup destination, and the restore drill
// ---------------------------------------------------------------------------

const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };
const hostileRoot = path.join(tmpDir, "hostile");

/** Everything about the live stack a refused restore or a drill must leave alone. */
function liveFingerprint() {
  const container = workerdContainer();
  assert(container !== null && container.state.running, "workerd is not running");
  return JSON.stringify({
    container: container.id,
    startedAt: container.info.State.StartedAt,
    envFile: ops.sha256File(envFile),
    repoConfig: repoConfigHashes(),
  });
}

function resticContainers() {
  return runDocker(["ps", "-a", "-q", "--filter", "name=confab-restic-"]).stdout.trim();
}

/** After any run that touched a destination: no lock, no download, no restic container. */
function assertNothingLeftBehind(label) {
  const entries = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];
  assert(!entries.includes(".backup.lock"), `${label}: the backup lock is still there`);
  const staged = entries.filter((entry) => entry.startsWith(".staging") || entry.startsWith(".replaced"));
  assert(staged.length === 0, `${label}: staging left behind: ${staged.join(", ")}`);
  assert(resticContainers() === "", `${label}: a restic container is still there: ${resticContainers()}`);
}

/**
 * Makes a restic repository whose one snapshot is a copy of the valid local snapshot with `mutate`
 * applied to the copy and its manifest, tagged `tagId`: what a hostile or damaged bucket may hold.
 * Built with the same lib code the backup uses, in a scratch backup directory of its own.
 */
async function buildRepoFromSnapshot(name, { tagId = RESTORE_SNAPSHOT_ID, mutate = () => {}, damageRepo = () => {} } = {}) {
  const root = path.join(hostileRoot, name);
  const copy = path.join(root, "snapshot");
  const repo = path.join(root, "repo");
  const scratch = path.join(root, "scratch-backups");
  for (const dir of [repo, scratch]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.cpSync(snapshotDir("nightly", RESTORE_SNAPSHOT_ID), copy, { recursive: true });
  const manifestPath = path.join(copy, MANIFEST_FILE_NAME);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  mutate({ dir: copy, manifest });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const passwordFile = path.join(root, "password");
  const env = { CONFAB_DESTINATIONS: "HOSTILE", CONFAB_DEST_HOSTILE_REPOSITORY: repo, CONFAB_DEST_HOSTILE_PASSWORD_FILE: passwordFile };
  const parsed = parseDestinations(env, { defaultResticImage: RESTIC_IMAGE, forbiddenRoots: [backupDir, projectDir] });
  assert(parsed.ok && parsed.rejected.length === 0, `hostile destination settings are invalid: ${JSON.stringify(parsed)}`);
  const destination = parsed.settings.destinations[0];
  await initDestination({ destination, image: RESTIC_IMAGE, backupDir: scratch, projectName, allowOtherInstall: false, logger: quietLogger });
  const loaded = loadSecrets(destination);
  assert(loaded.problems.length === 0, `hostile destination secrets: ${loaded.problems.join("; ")}`);
  const session = openResticSession({ destination, image: RESTIC_IMAGE, backupDir: scratch, credentials: loaded.credentials, snapshotDir: copy });
  const uploaded = await runStep(
    session,
    resticCommands.backup(destination, { projectName, snapshotId: tagId, schemaVersion: manifest.schemaVersion, mode: "quiesced", createdAt: manifest.createdAt }),
    { mount: true, timeoutMs: 300_000 },
  );
  assert(uploaded.ok, `could not upload the ${name} snapshot to its repository: ${JSON.stringify(uploaded)}`);
  damageRepo({ repo });
  return { env, password: fs.readFileSync(passwordFile, "utf8").trim(), repo };
}

function corruptLargestPack(repo) {
  const packs = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else packs.push({ path: full, size: fs.statSync(full).size });
    }
  };
  visit(path.join(repo, "data"));
  packs.sort((a, b) => b.size - a.size);
  const bytes = fs.readFileSync(packs[0].path);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  fs.chmodSync(packs[0].path, 0o600); // restic writes packs read-only
  fs.writeFileSync(packs[0].path, bytes);
}

const HOSTILE_CASES = [
  {
    name: "extra-file",
    describe: "a file the manifest does not list",
    mutate: ({ dir }) => fs.writeFileSync(path.join(dir, "data", "planted-by-the-bucket.bin"), "planted"),
    expected: /unexpected file/,
    drillCode: "listing_mismatch",
    hostileText: "planted-by-the-bucket",
    downloads: false,
  },
  {
    name: "symlink",
    describe: "a symlink in data/",
    mutate: ({ dir }) => fs.symlinkSync("/etc/passwd", path.join(dir, "data", "link-to-passwd")),
    expected: /links or devices/,
    drillCode: "listing_mismatch",
    hostileText: "link-to-passwd",
    downloads: false,
  },
  {
    name: "wrong-checksum",
    describe: "a wrong SHA-256 in the manifest",
    mutate: ({ manifest }) => {
      manifest.data.files[0].sha256 = "0".repeat(64);
    },
    expected: /checksum mismatch/,
    drillCode: "snapshot_invalid",
    downloads: true,
  },
  {
    name: "tag-names-another-id",
    describe: "a confab-id tag naming a different id than the manifest",
    tagId: "nightly-2026-12-12",
    asks: "nightly-2026-12-12",
    expected: /not a valid nightly-2026-12-12 manifest/,
    drillCode: "manifest_invalid",
    downloads: false,
  },
  {
    name: "claims-more-bytes-than-free",
    describe: "a manifest claiming more bytes than the disk has free",
    mutate: ({ manifest }) => {
      const claimed = 4 * 10 ** 15;
      manifest.data.totalBytes += claimed - manifest.data.files[0].size;
      manifest.data.files[0].size = claimed;
    },
    expected: /bytes .* free/,
    drillCode: "not_enough_space",
    downloads: false,
  },
  {
    name: "hidden-characters",
    describe: "terminal escapes and bidi controls in the manifest's strings",
    mutate: ({ manifest }) => {
      manifest.image.pinned.caddy = "2.11.9\u001b]0;owned-title\u0007";
      manifest.image.caddy = { ref: "caddy:2.11.9", id: "\u001b[2Jsha256:cleared", repoDigests: [] };
      manifest.deployment.envFile = "/etc/confab/\u202eenv.production";
      manifest.image.git = { commit: "73b0b26\u009b31m", dirty: false, branch: null };
    },
    expected: /not a valid nightly-2026-12-13 manifest/,
    drillCode: "manifest_invalid",
    hostileText: "owned-title",
    downloads: false,
  },
  {
    name: "corrupted-pack",
    describe: "a corrupted pack file",
    damageRepo: ({ repo }) => corruptLargestPack(repo),
    expected: /download_failed/,
    drillCode: "download_failed",
    downloads: null,
  },
];

/** Output from a script reading a hostile repository holds no control byte but newline, nor a bidi or invisible character. */
function assertPrintable(output, label) {
  const found = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.exec(output);
  assert(found === null, `${label}: the output holds ${found === null ? "" : JSON.stringify(found[0])}:\n${truncate(JSON.stringify(output))}`);
}

async function runRemoteHostilePhase() {
  const before = liveFingerprint();
  for (const hostile of HOSTILE_CASES) {
    const built = await buildRepoFromSnapshot(hostile.name, hostile);
    const asked = hostile.asks ?? RESTORE_SNAPSHOT_ID;
    const failure = runNodeScript("restore.mjs", ["--from", "HOSTILE", "--snapshot", asked], { ...built.env, CONFAB_HEALTH_TIMEOUT_SECONDS: "5" });
    const output = combinedOutput(failure);
    assertPrintable(output, `restore from a repository with ${hostile.describe}`);
    assert(failure.status !== 0, `restore from a repository with ${hostile.describe} exited 0:\n${truncate(output)}`);
    assert(hostile.expected.test(output), `${hostile.describe}: the refusal did not match ${hostile.expected}:\n${truncate(output)}`);
    assert(!output.includes(built.password), `${hostile.describe}: the output holds the repository password`);
    if (hostile.hostileText !== undefined) {
      assert(!output.includes(hostile.hostileText), `${hostile.describe}: the output repeats a name from the repository`);
    }
    if (hostile.downloads === false) {
      assert(!output.includes("Downloaded "), `${hostile.describe}: something was downloaded before the refusal`);
    } else if (hostile.downloads === true) {
      assert(output.includes("Downloaded "), `${hostile.describe}: the snapshot was not downloaded, so the local checks were not reached`);
      assert(/no live state was changed/i.test(output), `${hostile.describe}: the refusal does not say live state was untouched`);
    }
    assertNothingLeftBehind(hostile.describe);
    assert(liveFingerprint() === before, `${hostile.describe}: live state changed`);
    await waitForPublicHealth(10_000);

    // The drill refuses the same snapshot, records the failure under drills and nothing else, and changes nothing live.
    const statusPath = path.join(backupDir, "status.json");
    const statusBefore = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    const listed = runNodeScript("restore.mjs", ["--from", "HOSTILE", "--list"], built.env);
    assertPrintable(combinedOutput(listed), `--list of a repository with ${hostile.describe}`);
    const drill = runNodeScript("backup-verify.mjs", ["--destination", "HOSTILE"], built.env);
    assertPrintable(combinedOutput(drill), `the drill of a repository with ${hostile.describe}`);
    assert(drill.status !== 0, `the drill passed a repository with ${hostile.describe}:\n${truncate(combinedOutput(drill))}`);
    const statusAfter = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    const recorded = statusAfter.drills?.HOSTILE;
    assert(
      recorded?.lastOutcome === "failed" && recorded.failureCode === hostile.drillCode,
      `${hostile.describe}: the drill recorded ${JSON.stringify(recorded)}, not a failure with ${hostile.drillCode}`,
    );
    assert(
      JSON.stringify({ ...statusAfter, drills: statusBefore.drills }) === JSON.stringify(statusBefore),
      `${hostile.describe}: a failed drill changed status.json beyond its drills entry`,
    );
    if (hostile.hostileText !== undefined) {
      assert(!combinedOutput(drill).includes(hostile.hostileText), `${hostile.describe}: the drill repeats a name from the repository`);
    }
    assertNothingLeftBehind(`${hostile.describe} (drill)`);
    assert(liveFingerprint() === before, `${hostile.describe}: the drill changed live state`);
    note(`${hostile.describe}: restore and drill refused, nothing left behind, live state unchanged`);
  }
  checkSummaries.push(
    "restore from a hostile destination (a file the manifest does not list, a symlink in data/, a wrong checksum, a confab-id tag naming another id, a manifest claiming more bytes than free, terminal escapes and bidi controls in manifest strings, a corrupted pack): each refused before any live change, the drill refuses the same, no staging, lock or restic container left, nothing from the repository repeated, no control byte in any output of restore, --list or the drill",
  );
}

async function runRestoreDrillPhase() {
  const statusPath = path.join(backupDir, "status.json");
  // The last backup ran with no destination, so status.json has no NAS entry. The drill still records
  // its own outcome under drills, and changes nothing else.
  const bare = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(bare.destinations.NAS === undefined, "status.json still has a NAS entry; the no-entry drill case cannot run");
  const noEntry = runNodeScript("backup-verify.mjs", ["--destination", "NAS"], nasEnv);
  assert(noEntry.status === 0, `the drill failed with no status.json entry:\n${truncate(combinedOutput(noEntry))}`);
  const afterNoEntry = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(afterNoEntry.drills?.NAS?.lastOutcome === "ok", `the drill did not record its pass under drills: ${JSON.stringify(afterNoEntry.drills)}`);
  assert(JSON.stringify({ ...afterNoEntry, drills: bare.drills }) === JSON.stringify(bare), "the drill changed status.json beyond its drills entry");

  const refreshed = runBackupForDate(BACKUP_DATES[BACKUP_DATES.length - 1], nasEnv);
  assert(refreshed.status === 0, `the backup that records the NAS entry failed:\n${truncate(combinedOutput(refreshed))}`);
  await assertWorkerdHealthyAfterBackup("before the restore drill");
  const before = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(before.drills?.NAS?.lastOutcome === "ok", "the backup did not keep the NAS drill record");
  const liveBefore = liveFingerprint();
  const drill = runNodeScript("backup-verify.mjs", ["--destination", "NAS"], nasEnv);
  assert(drill.status === 0, `the restore drill failed:\n${truncate(combinedOutput(drill))}`);
  assert(/Restore drill passed: nightly-2026-12-13/.test(combinedOutput(drill)), `the drill did not say it passed:\n${truncate(combinedOutput(drill))}`);
  const after = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  const record = after.drills.NAS;
  assert(
    record.lastOutcome === "ok" && record.failureCode === null && record.lastPassedSnapshotId === "nightly-2026-12-13" && record.lastPassedAt === record.lastRunAt,
    `the drill recorded ${JSON.stringify(record)}`,
  );
  assert(Date.parse(record.lastRunAt) > Date.parse(before.drills.NAS.lastRunAt), "the drill did not record a new run");
  assert(after.updatedAt === before.updatedAt, "the drill changed status.json's updatedAt");
  assert(after.destinations.NAS.lastVerifiedAt === before.destinations.NAS.lastVerifiedAt, "the drill changed lastVerifiedAt, which is the nightly read-back's");
  assert(JSON.stringify({ ...after, drills: before.drills }) === JSON.stringify(before), "the drill changed more of status.json than its drills entry");
  assertNothingLeftBehind("after the drill");
  assert(liveFingerprint() === liveBefore, "the drill changed live state");
  await waitForPublicHealth(10_000);
  checkSummaries.push(
    "restore drill: the newest snapshot in the NAS destination downloaded and passed every restore check; the drill recorded its outcome under drills and changed nothing else in status.json (not updatedAt, not lastVerifiedAt), workerd untouched, no staging or lock left",
  );
}

/** A docker on PATH that holds `restic restore` for a while, after touching a marker, so a signal lands mid-download. */
function slowRestoreShim(marker) {
  const binDir = path.join(tmpDir, "slow-restore-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const realDocker = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  const quoted = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!/bin/sh\nif [ "$1" = "run" ]; then\n  case " $* " in *" restore "*"--target /restore"*) touch ${quoted(marker)}; exec sleep 60;; esac\nfi\nexec ${quoted(realDocker)} "$@"\n`,
    { mode: 0o755 },
  );
  return binDir;
}

async function runRemoteSignalPhase() {
  const liveBefore = liveFingerprint();
  const cases = [
    { name: "SIGINT", exitCode: 130, toGroup: false },
    { name: "SIGTERM", exitCode: 143, toGroup: false },
    { name: "SIGHUP", exitCode: 129, toGroup: true },
    { name: "SIGQUIT", exitCode: 131, toGroup: false },
  ];
  for (const command of [
    { script: "restore.mjs", args: ["--from", "NAS", "--snapshot", RESTORE_SNAPSHOT_ID], label: "restore" },
    { script: "backup-verify.mjs", args: ["--destination", "NAS"], label: "drill" },
  ]) {
    for (const { name, exitCode, toGroup } of cases) {
      const marker = path.join(tmpDir, `restore-started-${command.label}-${name}`);
      fs.rmSync(marker, { force: true });
      const binDir = slowRestoreShim(marker);
      const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "scripts", command.script), ...command.args], {
        cwd: PROJECT_ROOT,
        env: { ...process.env, ...scriptEnv({ ...nasEnv, PATH: `${binDir}:${process.env.PATH ?? ""}` }) },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
      await ops.poll(() => (fs.existsSync(marker) ? true : undefined), `${command.label} ${name}: the download to start`, 120_000, 100);
      assert(fs.existsSync(path.join(backupDir, ".backup.lock")), `${command.label} ${name}: the lock is not held during the download`);
      assert(fs.readdirSync(backupDir).some((entry) => entry.startsWith(".staging-remote-")), `${command.label} ${name}: there is no staging directory during the download`);
      if (toGroup) {
        child.stdout.destroy();
        child.stderr.destroy();
        process.kill(-child.pid, name);
      } else {
        child.kill(name);
      }
      const exit = await exited;
      assert(exit.code === exitCode, `${command.label} ${name}: exited ${exit.code} (signal ${exit.signal}), not ${exitCode}:\n${truncate(output)}`);
      assertNothingLeftBehind(`${command.label} ${name} during the download`);
      assert(liveFingerprint() === liveBefore, `${command.label} ${name}: live state changed`);
      note(`${command.label} ${name} during the download: exit ${exit.code}, no lock, no staging, no restic container, live state unchanged`);
    }
  }
  await waitForPublicHealth(10_000);
  checkSummaries.push("SIGINT, SIGTERM, SIGHUP (to the process group, output closed) and SIGQUIT during a restore's download and a drill's download: exit 128 + signal, no lock, staging or restic container left, workerd and configuration untouched");
}

/**
 * The backup always wins: a nightly that starts while a drill downloads asks the drill to give way,
 * waits for it, and runs; the drill stops, records nothing, and exits 75. Then a drill that starts
 * while another process holds the lock for a backup gives way at once.
 */
async function runDrillGivesWayPhase() {
  const statusPath = path.join(backupDir, "status.json");
  const drillsBefore = JSON.stringify(JSON.parse(fs.readFileSync(statusPath, "utf8")).drills);
  const marker = path.join(tmpDir, "drill-download-started");
  fs.rmSync(marker, { force: true });
  const binDir = slowRestoreShim(marker);
  const drill = spawn(process.execPath, [path.join(PROJECT_ROOT, "scripts", "backup-verify.mjs"), "--destination", "NAS"], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...scriptEnv({ ...nasEnv, PATH: `${binDir}:${process.env.PATH ?? ""}` }) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let drillOutput = "";
  drill.stdout.on("data", (chunk) => (drillOutput += chunk));
  drill.stderr.on("data", (chunk) => (drillOutput += chunk));
  const drillExited = new Promise((resolve) => drill.on("close", (code, signal) => resolve({ code, signal })));
  await ops.poll(() => (fs.existsSync(marker) ? true : undefined), "the drill's download to start", 120_000, 100);
  const holder = JSON.parse(fs.readFileSync(path.join(backupDir, ".backup.lock"), "utf8"));
  assert(holder.purpose === "restore drill NAS", `the lock is held by ${JSON.stringify(holder)}, not the drill`);

  const started = Date.now();
  const backup = runBackupForDate(BACKUP_DATES[BACKUP_DATES.length - 1], nasEnv);
  const backupOutput = combinedOutput(backup);
  assert(backup.status === 0, `the backup that started during a drill failed:\n${truncate(backupOutput)}`);
  assert(/A restore drill \(pid \d+\) holds the lock; it has been asked to give way/.test(backupOutput), `the backup did not say it asked the drill to give way:\n${truncate(backupOutput)}`);
  const drillExit = await drillExited;
  assert(drillExit.code === 75, `the drill exited ${drillExit.code} (signal ${drillExit.signal}), not 75:\n${truncate(drillOutput)}`);
  assert(/gave way to a backup or restore that needed the lock/.test(drillOutput), `the drill did not say it gave way:\n${truncate(drillOutput)}`);
  const after = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert(after.local.lastOutcome === "ok" && after.destinations.NAS.lastOutcome === "ok", `the backup did not record success: ${JSON.stringify(after)}`);
  assert(JSON.stringify(after.drills) === drillsBefore, "a drill that gave way recorded something under drills");
  assert(!fs.existsSync(path.join(backupDir, ops.DRILL_YIELD_FILE)), "the yield request was left behind");
  assertNothingLeftBehind("after the drill gave way to a backup");
  await assertWorkerdHealthyAfterBackup("after the drill gave way");
  note(`backup during a drill's download: the drill gave way (exit 75) and the backup succeeded in ${Math.round((Date.now() - started) / 1000)}s`);

  // Review 5, M2: a drill killed with SIGKILL leaves its lock and staging; the next backup takes the
  // lock over at once and removes the staging.
  const killMarker = path.join(tmpDir, "drill-killed-download-started");
  const killed = spawn(process.execPath, [path.join(PROJECT_ROOT, "scripts", "backup-verify.mjs"), "--destination", "NAS"], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...scriptEnv({ ...nasEnv, PATH: `${slowRestoreShim(killMarker)}:${process.env.PATH ?? ""}` }) },
    stdio: "ignore",
    detached: true,
  });
  const killedExited = new Promise((resolve) => killed.on("close", resolve));
  await ops.poll(() => (fs.existsSync(killMarker) ? true : undefined), "the killed drill's download to start", 120_000, 100);
  process.kill(-killed.pid, "SIGKILL");
  await killedExited;
  assert(JSON.parse(fs.readFileSync(path.join(backupDir, ".backup.lock"), "utf8")).purpose === "restore drill NAS", "the killed drill left no lock");
  assert(fs.readdirSync(backupDir).some((entry) => entry.startsWith(".staging-remote-")), "the killed drill left no staging directory");
  const takeoverStarted = Date.now();
  const takeover = runBackupForDate(BACKUP_DATES[BACKUP_DATES.length - 1], nasEnv);
  const takeoverOutput = combinedOutput(takeover);
  assert(takeover.status === 0, `the backup after a drill killed with SIGKILL failed:\n${truncate(takeoverOutput)}`);
  assert(/Took over the lock of a restore drill that is no longer running/.test(takeoverOutput), `the backup did not say it took the lock over:\n${truncate(takeoverOutput)}`);
  assert(!/asked to give way/.test(takeoverOutput), "the backup waited for a drill that was not running");
  assertNothingLeftBehind("after the backup took over a killed drill's lock");
  await assertWorkerdHealthyAfterBackup("after the backup took over a killed drill's lock");
  note(`backup after a drill killed with SIGKILL: took the lock over and removed the staging, ${Math.round((Date.now() - takeoverStarted) / 1000)}s`);

  // A drill that starts while a backup holds the lock gives way at once, without waiting.
  const sleeper = spawn(process.execPath, ["--input-type=module", "-e", `
    const ops = await import(${JSON.stringify(path.join(PROJECT_ROOT, "scripts", "lib", "ops.mjs"))});
    ops.acquireLock({ backupDir: ${JSON.stringify(backupDir)}, purpose: "backup nightly-2026-12-20" });
    process.stdout.write("held\\n");
    setTimeout(() => {}, 120_000);
  `], { stdio: ["ignore", "pipe", "inherit"] });
  let sleeperOutput = "";
  sleeper.stdout.on("data", (chunk) => (sleeperOutput += chunk));
  try {
    await ops.poll(() => (sleeperOutput.includes("held") ? true : undefined), "the lock holder to start", 10_000, 50);
    const blocked = runNodeScript("backup-verify.mjs", ["--destination", "NAS"], nasEnv);
    assert(blocked.status === 75, `a drill started during a backup exited ${blocked.status}, not 75:\n${truncate(combinedOutput(blocked))}`);
    assert(/gave way: the lock is held by "backup nightly-2026-12-20"/.test(combinedOutput(blocked)), `the drill did not say who holds the lock:\n${truncate(combinedOutput(blocked))}`);
    assert(!combinedOutput(blocked).includes("Downloaded "), "the drill downloaded while a backup held the lock");
  } finally {
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.on("close", resolve));
    fs.rmSync(path.join(backupDir, ".backup.lock"), { force: true });
  }
  assert(JSON.stringify(JSON.parse(fs.readFileSync(statusPath, "utf8")).drills) === drillsBefore, "a drill that gave way at once recorded something");
  assertNothingLeftBehind("after a drill gave way at once");
  checkSummaries.push(
    "the backup always wins: a nightly started during a drill's download asked the drill to give way and succeeded; the drill exited 75 and recorded nothing; after a drill killed with SIGKILL the next backup took its lock over at once and removed its staging; a drill started while a backup held the lock exited 75 at once; no lock, staging, yield request or restic container left",
  );
}

/**
 * A docker on PATH that runs `restic restore` as root (--user 0:0, every capability still dropped), as
 * it runs when an operator restores with sudo. Under sudo, root owns the password file, the repository,
 * the cache and the staging directory; here the test's own user does, so the shim adds DAC_OVERRIDE and
 * FOWNER to stand in for that ownership. CHOWN stays dropped, so restic still cannot chown a restored file. It
 * records restic's exit code and how many lchown errors it printed, then gives the staged tree back to
 * the test's own user, which cannot remove root's files.
 */
function rootRestoreShim(marker) {
  const binDir = path.join(tmpDir, "root-restore-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const realDocker = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const real = ${JSON.stringify(realDocker)};
const args = process.argv.slice(2);
const target = args.indexOf("--target");
if (args[0] !== "run" || !args.includes("restore") || args[target + 1] !== "/restore") {
  process.exit(spawnSync(real, args, { stdio: "inherit" }).status ?? 1);
}
const user = args.indexOf("--user");
const owner = args[user + 1];
args[user + 1] = "0:0";
args.splice(user, 0, "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER");
const run = spawnSync(real, args, { stdio: ["ignore", "inherit", "pipe"], maxBuffer: 64 * 1024 * 1024 });
process.stderr.write(run.stderr);
const lchownErrors = run.stderr.toString().split("\\n").filter((line) => line.includes("lchown /restore/")).length;
const source = /source=([^,]+),target=\\/restore/.exec(args.join(" "))[1];
const chown = spawnSync(real, ["run", "--rm", "--network", "none", "--user", "0:0", "--entrypoint", "chown", "--mount", "type=bind,source=" + source + ",target=/r", ${JSON.stringify(RESTIC_IMAGE)}, "-R", owner, "/r"]);
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ user: args[args.indexOf("--user") + 1], capDropAll: args.join(" ").includes("--cap-drop ALL"), exit: run.status, lchownErrors, chownBack: chown.status, stderrHead: run.stderr.toString().slice(0, 600) }));
process.exit(run.status ?? 1);
`,
    { mode: 0o755 },
  );
  return binDir;
}

/**
 * restic runs as root under sudo, with every capability dropped: it cannot give a restored file its
 * recorded owner and reports each one. The drill (the same download a restore makes) must still pass.
 * And a repository whose locks directory restic cannot write must still list, download and pass:
 * the read-only commands take no lock.
 */
async function runResticOwnershipAndLockPhase() {
  const marker = path.join(tmpDir, "root-restore.json");
  fs.rmSync(marker, { force: true });
  const binDir = rootRestoreShim(marker);
  const drill = runNodeScript("backup-verify.mjs", ["--destination", "NAS"], { ...nasEnv, PATH: `${binDir}:${process.env.PATH ?? ""}` });
  assert(fs.existsSync(marker), `the root restore shim did not run:\n${truncate(combinedOutput(drill))}`);
  const seen = JSON.parse(fs.readFileSync(marker, "utf8"));
  assert(seen.user === "0:0" && seen.capDropAll === true && seen.chownBack === 0, `the shim did not run restic as root with every capability dropped: ${JSON.stringify(seen)}`);
  assert(seen.exit === 1 && seen.lchownErrors > 0, `restic as root did not report ownership errors (exit ${seen.exit}, ${seen.lchownErrors} lchown errors); the case proves nothing:\n${seen.stderrHead}`);
  assert(drill.status === 0, `the drill failed when restic ran as root:\n${truncate(combinedOutput(drill))}`);
  assert(/Restore drill passed/.test(combinedOutput(drill)), `the drill did not pass:\n${truncate(combinedOutput(drill))}`);
  assertNothingLeftBehind("after the drill with restic as root");
  note(`restic as root (cap-drop ALL): exit 1 with ${seen.lchownErrors} lchown errors and nothing else; the drill passed`);

  const roRepo = path.join(tmpDir, "nas-repo-readonly-locks");
  fs.rmSync(roRepo, { recursive: true, force: true });
  fs.cpSync(nasEnv.CONFAB_DEST_NAS_REPOSITORY, roRepo, { recursive: true });
  fs.rmSync(path.join(roRepo, "locks"), { recursive: true, force: true });
  fs.mkdirSync(path.join(roRepo, "locks"), { mode: 0o555 });
  fs.chmodSync(path.join(roRepo, "locks"), 0o555);
  const roEnv = { ...nasEnv, CONFAB_DEST_NAS_REPOSITORY: roRepo };
  try {
    const listed = runNodeScript("restore.mjs", ["--from", "NAS", "--list"], roEnv);
    assert(listed.status === 0 && /nightly-2026-12-13/.test(combinedOutput(listed)), `--list failed on a repository whose locks directory is read-only:\n${truncate(combinedOutput(listed))}`);
    const roDrill = runNodeScript("backup-verify.mjs", ["--destination", "NAS"], roEnv);
    assert(roDrill.status === 0, `the drill failed on a repository whose locks directory is read-only:\n${truncate(combinedOutput(roDrill))}`);
    assert(fs.readdirSync(path.join(roRepo, "locks")).length === 0, "a lock appeared in the read-only locks directory");
  } finally {
    fs.chmodSync(path.join(roRepo, "locks"), 0o755);
    fs.rmSync(roRepo, { recursive: true, force: true });
  }
  assertNothingLeftBehind("after reading a repository with a read-only locks directory");
  checkSummaries.push(
    "restic restore as root with every capability dropped (a shim sets --user 0:0, as under sudo): restic exits 1 reporting only ownership errors, the drill accepts exactly that and passes; a repository whose locks directory is read-only lists and passes the drill, since every read takes no lock",
  );
}

/**
 * A SIGTERM that lands while the restore's synchronous preflight runs (a docker call blocks node, so the
 * handler can only run afterwards) must stop the restore before it changes anything live.
 */
async function runRemotePreflightSignalPhase() {
  const liveBefore = liveFingerprint();
  const marker = path.join(tmpDir, "preflight-started");
  fs.rmSync(marker, { force: true });
  const binDir = path.join(tmpDir, "slow-version-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const realDocker = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  const quoted = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!/bin/sh\nif [ "$1" = "version" ]; then\n  touch ${quoted(marker)}\n  sleep 8\nfi\nexec ${quoted(realDocker)} "$@"\n`,
    { mode: 0o755 },
  );
  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "scripts", "restore.mjs"), "--from", "NAS", "--snapshot", RESTORE_SNAPSHOT_ID], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...scriptEnv({ ...nasEnv, PATH: `${binDir}:${process.env.PATH ?? ""}` }) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  await ops.poll(() => (fs.existsSync(marker) ? true : undefined), "the restore's preflight to reach docker", 180_000, 100);
  child.kill("SIGTERM");
  const exit = await exited;
  assert(exit.code === 143, `the restore exited ${exit.code} (signal ${exit.signal}), not 143:\n${truncate(output)}`);
  assert(/Stopped by SIGTERM before anything live was changed/.test(output), `the restore did not say it stopped before any live change:\n${truncate(output)}`);
  assertNothingLeftBehind("a restore stopped in its preflight");
  assert(liveFingerprint() === liveBefore, "a restore stopped in its preflight changed live state");
  checkSummaries.push("SIGTERM while the restore's synchronous preflight runs: stopped before any live change, exit 143, nothing left behind");
}


// ---------------------------------------------------------------------------
// Signals inside a restore's live transaction
// ---------------------------------------------------------------------------

const PRE_RESTORE_MARKER = "zz-pre-restore-marker";

/**
 * Where a signal lands inside the live transaction: each names the docker call
 * the shim below holds for a second after touching its marker (`after`: the
 * marker comes once that call has returned, so the signal lands in the health
 * wait that follows it).
 */
const LIVE_POINTS = {
  create: { match: `*" create workerd"*` },
  stop: { match: `*" stop -t "*` },
  helper: { match: "*restore-data-ok*" },
  up: { match: `*" up -d --force-recreate "*` },
  health: { match: `*" up -d --force-recreate "*`, after: true },
  finalize: { match: "*finish-data-ok*" },
};

/** A docker on PATH that, on the first call matching `point`, touches `marker` and holds that call for a second. */
function liveStepShim(point, marker) {
  const binDir = path.join(tmpDir, `live-${point}-bin`);
  fs.mkdirSync(binDir, { recursive: true });
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const realDocker = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  const quoted = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  const { match, after = false } = LIVE_POINTS[point];
  const hold = after
    ? `${quoted(realDocker)} "$@"; status=$?; touch ${quoted(marker)}; exit $status`
    : `touch ${quoted(marker)}; sleep 1; exec ${quoted(realDocker)} "$@"`;
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!/bin/sh\nif [ ! -e ${quoted(marker)} ]; then\n  case " $* " in ${match}) ${hold};; esac\nfi\nexec ${quoted(realDocker)} "$@"\n`,
    { mode: 0o755 },
  );
  return binDir;
}

/** Runs a script in a process group of its own, sends `signal` to the whole group once `marker` appears, and waits for it. */
async function runAndSignalGroup({ script, args, env, marker, signal, label }) {
  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "scripts", script), ...args], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...scriptEnv(env) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on("close", (code, exitSignal) => resolve({ code, signal: exitSignal })));
  try {
    await ops.poll(() => (fs.existsSync(marker) ? true : undefined), `${label}: the docker call to start`, 240_000, 50);
  } catch (error) {
    process.kill(-child.pid, "SIGKILL");
    await exited;
    throw new Error(`${ops.formatError(error)}\n${truncate(output)}`);
  }
  process.kill(-child.pid, signal);
  const exit = await exited;
  return { exit, output };
}

function dataHelper(script) {
  const container = workerdContainer();
  assert(container !== null, "there is no workerd container to find /data from");
  const result = ops.runDataHelper({ dataMount: ops.containerDataMount(container.info), helperImage: CADDY_IMAGE, script });
  assert(result.status === 0, `the /data helper failed: ${result.stderr}`);
  return result.stdout;
}

/** This install's data helpers (`all`: running or not): their label names one of this test's volumes. */
function dataHelperContainers({ all = true } = {}) {
  return runDocker(["ps", ...(all ? ["-a"] : []), "--filter", `label=${DATA_HELPER_LABEL}`, "--format", `{{.ID}} {{.Label "${DATA_HELPER_LABEL}"}}`])
    .stdout.split("\n")
    .filter((line) => line.split(" ")[1]?.startsWith(`volume:${projectName}_`))
    .map((line) => line.split(" ")[0])
    .join(" ");
}

/**
 * After a restore that a signal reached inside its live transaction: chat answers, every service has
 * exactly one container and it runs, /data is wholly the snapshot's (the marker planted before is gone,
 * no safety directory), and no lock, staging, restic or helper container is left.
 */
async function assertRestoredAndClean(label) {
  await waitForPublicHealth(10_000);
  const containers = runDocker(["ps", "-a", "--filter", `label=com.docker.compose.project=${projectName}`, "--format", '{{.Label "com.docker.compose.service"}}={{.State}}'])
    .stdout.trim()
    .split("\n")
    .sort();
  assert(JSON.stringify(containers) === JSON.stringify(["caddy=running", "workerd=running"]), `${label}: the project's containers are ${JSON.stringify(containers)}`);
  const entries = dataHelper("ls -A /data").trim().split(/\s+/);
  assert(!entries.includes(PRE_RESTORE_MARKER), `${label}: /data still holds the pre-restore data (${entries.join(" ")})`);
  assert(!entries.some((name) => RESTORE_RESERVED_NAMES.includes(name)), `${label}: a restore safety directory or phase marker is left in /data (${entries.join(" ")})`);
  assert(dataHelperContainers() === "", `${label}: a data helper container is left: ${dataHelperContainers()}`);
  assertNothingLeftBehind(label);
}

/**
 * SIGINT and SIGTERM sent to the restore's whole process group, as a terminal's Ctrl-C is, at each step
 * of its live transaction. The docker calls run in a session of their own, so none is cut short; the
 * restore runs to its end, exits 128 + the signal, and says so. Before the fix, 4 of 9 such runs left
 * chat down.
 */
async function runLiveSignalPhase() {
  const cases = [
    { point: "stop", signal: "SIGINT" },
    { point: "helper", signal: "SIGINT" },
    { point: "helper", signal: "SIGTERM" },
    { point: "up", signal: "SIGINT" },
    { point: "up", signal: "SIGTERM" },
    { point: "health", signal: "SIGINT" },
    { point: "finalize", signal: "SIGINT" },
    { point: "finalize", signal: "SIGTERM" },
    { point: "helper", signal: "SIGINT", local: true },
  ];
  for (const { point, signal, local = false } of cases) {
    const label = `${local ? "local restore" : "restore --from"} ${signal} to the group during ${point}`;
    await waitForPublicHealth(30_000);
    dataHelper(`set -eu; echo old > /data/${PRE_RESTORE_MARKER}; chown 65532:65532 /data/${PRE_RESTORE_MARKER}`);
    const marker = path.join(tmpDir, `live-${point}-${signal}-${local ? "local" : "remote"}`);
    const { exit, output } = await runAndSignalGroup({
      script: "restore.mjs",
      args: local ? ["--snapshot", RESTORE_SNAPSHOT_ID] : ["--from", "NAS", "--snapshot", RESTORE_SNAPSHOT_ID],
      env: { ...(local ? {} : nasEnv), PATH: `${liveStepShim(point, marker)}:${process.env.PATH ?? ""}` },
      marker,
      signal,
      label,
    });
    const expectedCode = signal === "SIGINT" ? 130 : 143;
    assert(exit.code === expectedCode, `${label}: exited ${exit.code} (signal ${exit.signal}), not ${expectedCode}:\n${truncate(output)}`);
    assert(
      new RegExp(`Received ${signal} while the restore was changing live state\\. It cannot stop halfway, so it ran to its end: the restore is complete and verified`).test(output),
      `${label}: the restore did not say it finished despite the signal:\n${truncate(output)}`,
    );
    assert(output.includes("Restore complete"), `${label}: the restore did not complete:\n${truncate(output)}`);
    await assertRestoredAndClean(label);
    note(`${label}: exit ${exit.code}, restore completed, chat healthy, /data wholly the snapshot's, nothing left`);
  }
  await verifySeededStateThroughPublicBoundary("after the restores a signal reached in their live transaction");
  checkSummaries.push(
    "SIGINT and SIGTERM to the restore's whole process group during the workerd stop, the data swap, compose up, the health wait and the final cleanup (from a destination and from a local snapshot): each restore ran to its end, exited 128 + signal and said so; chat healthy, one running container per service, /data wholly the snapshot's, no safety directory, helper, lock or staging left",
  );
}

/** Waits until no Compose call for the project and no data helper is running: what a killed restore's own-session children do. */
async function waitForRestoreChildren(label) {
  await ops.poll(() => {
    const compose = spawnSync("pgrep", ["-f", `compose.*${projectName}`], { encoding: "utf8" }).stdout.trim();
    return compose === "" && dataHelperContainers({ all: false }) === "" ? true : undefined;
  }, `${label}: the killed restore's docker calls to finish`, 120_000, 250);
}

const LIVE_WRITE_MARKER = "zz-written-after-recovery";

/**
 * The parts of a helper script after the shared prelude, with every mv, cp, rm, rmdir, mkdir and chown counted: at
 * CRASH_AT the script exits 99, as a kill there would leave it. Every write that needs free space (mkdir, cp, and the
 * printf that writes a marker) is counted too: from ENOSPC_AT on each one fails, as on a full disk, until the script
 * deletes something (a cp that fails has written what it copied, as one stopped part way does, so there is something
 * to delete).
 */
function crashableScript(script) {
  const { prelude } = ops.RESTORE_DATA_SCRIPTS;
  assert(script.startsWith(prelude), "a helper script does not start with the prelude");
  const hook = [
    'CRASH_AT=${CRASH_AT:--1}',
    "calls=0",
    'tick() { if [ "$calls" -eq "$CRASH_AT" ]; then exit 99; fi; calls=$((calls + 1)); }',
    'ENOSPC_AT=${ENOSPC_AT:--1}',
    "writes=0; filled=0; freed=0",
    'full() { if [ "$ENOSPC_AT" -ge 0 ] && [ "$writes" -ge "$ENOSPC_AT" ] && [ "$freed" -eq 0 ]; then filled=1; echo "No space left on device" >&2; return 0; fi; writes=$((writes + 1)); return 1; }',
    ...["mv", "rmdir", "chown"].map((command) => `${command}() { tick; command ${command} "$@"; }`),
    'rm() { tick; command rm "$@"; status=$?; if [ "$filled" -eq 1 ]; then freed=1; fi; return $status; }',
    'mkdir() { tick; if full; then return 1; fi; command mkdir "$@"; }',
    'cp() { tick; if full; then command cp "$@" 2> /dev/null; return 1; fi; command cp "$@"; }',
    'printf() { if full; then return 1; fi; command printf "$@"; }',
  ].join("\n");
  return `${prelude}\n${hook}\n${script.slice(prelude.length)}`;
}

/** Marker contents that only an exact reader tells apart (review 7, follow-up 6): the helper and a copy of /data must agree on each. */
const ODD_MARKERS = ["swapped\n", " swapped\n", "swapped\r\n", "swapped\r", "\nswapped\n", "swapped\n\n", "swapped", "undoing\n", "none\n", "", "constructor\n", "toString\n", "__proto__\n", "hasOwnProperty\n"];
/** A shell printf format that writes exactly `text`. */
const octal = (text) => [...Buffer.from(text)].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("");

/**
 * Review 6, F1: every crash point of the swap, of the roll-back (from every crash point of the swap), and of
 * the finish, run against the real helper scripts in the pinned helper image. At each point: what the
 * automatic roll-back and --roll-back-to-safety-copy run (roll_back) ends with the data from before, complete;
 * what --discard-safety-copy and a finished restore run (finish) either keep the snapshot's complete data or
 * refuse having changed nothing; a new restore refuses having changed nothing unless /data is complete. Then an
 * older version's safety copy, and a name in both /data and the copy.
 */
async function runRestoreCrashMatrixPhase() {
  const snapshot = path.join(tmpDir, "crash-matrix-snapshot");
  for (const [relative, content] of [
    ["data/do-sqlite/db.sqlite", "new-db"],
    ["data/r2/blobs/a", "new-blob"],
    ["data/new-only", "new"],
    ["data/.confab-restore-old/stale", "a safety copy an older backup kept"],
  ]) {
    fs.mkdirSync(path.join(snapshot, path.dirname(relative)), { recursive: true });
    fs.writeFileSync(path.join(snapshot, relative), content);
  }
  fs.chmodSync(snapshot, 0o755);
  const volume = `${projectName}_crash-matrix`;
  const scripts = { swap: crashableScript(ops.RESTORE_DATA_SCRIPTS.swap), rollback: crashableScript(ops.RESTORE_DATA_SCRIPTS.rollBack), finish: crashableScript(ops.RESTORE_DATA_SCRIPTS.finish), state: ops.RESTORE_DATA_SCRIPTS.state };
  const files = Object.entries(scripts).map(([name, text]) => `cat > /tmp/${name}.sh <<'END_OF_${name.toUpperCase()}'\n${text}\nEND_OF_${name.toUpperCase()}`).join("\n");
  const runner = `
${files}
set -u
fails=0
fail() { echo "FAIL $*"; fails=$((fails + 1)); }
reset() {
  rm -rf /data/* /data/.[!.]* /data/..?*
  mkdir -p /data/do-sqlite /data/r2/blobs /data/.confab-restore-done/stale
  echo old-db > /data/do-sqlite/db.sqlite; echo old-blob > /data/r2/blobs/a; echo old > /data/old-only; echo hidden > /data/.hidden-old
  echo garbage > /data/.confab-restore-done/stale/x
  chown -R 65532:65532 /data
}
data() { (cd /data && find . -path './.confab-restore-*' -prune -o -print | sort | while read -r f; do if [ -f "$f" ]; then echo "$f $(sha256sum < "$f" | cut -c1-16)"; else echo "$f"; fi; done) }
whole() { (cd /data && find . | sort | while read -r f; do if [ -f "$f" ]; then echo "$f $(sha256sum < "$f" | cut -c1-16)"; else echo "$f"; fi; done) }
done_data() { [ -d /data/.confab-restore-done ] && (cd /data/.confab-restore-done && find . | sort | while read -r f; do if [ -f "$f" ]; then echo "$f $(sha256sum < "$f" | cut -c1-16)"; else echo "$f"; fi; done) }
# What a roll-back from swapped has set aside so far and what is still in /data: together, the snapshot's complete data.
restored() { { data; done_data; } | sort -u; }
traces() { ls -A /data | grep -c '^\\.confab-restore' || true; }
copied() { ls -A /data | grep -v '^\\.confab-restore' || true; }
state() { sh /tmp/state.sh | sed -n 's/^restore-state //p'; }
facts() { echo "$(cat /data/.confab-restore-phase 2>/dev/null || echo none) $(if [ -d /data/.confab-restore-old ]; then echo dir; else echo absent; fi)"; }
swap_to() { reset; CRASH_AT=$1 sh /tmp/swap.sh > /dev/null 2>&1; }
reset; OLD=$(data)
reset; sh /tmp/swap.sh > /dev/null 2>&1 || fail "the full swap"; NEW=$(data)
[ "$(state)" = swapped ] || fail "the full swap ends $(state)"
case "$NEW" in *new-only*) ;; *) fail "the full swap did not copy the snapshot";; esac
case "$NEW" in *old-only*|*stale*) fail "the full swap kept old data or the snapshot's safety copy";; esac
swaps=0; rollbacks=0; finishes=0; nospace=0
n=0
while :; do
  # Each crash point, then (final) the swap run to its end.
  swap_to $n; rc=$?
  case $rc in 99) final=0; swaps=$((swaps + 1)) ;; 0) final=1 ;; *) fail "swap $n exited $rc"; break ;; esac
  st=$(state); echo "STATE swap.$n $st $(facts)"; at=$(whole)
  [ $final -eq 0 ] || [ "$st" = swapped ] || fail "the full swap ends $st"
  # A new restore: refuses, changing nothing, unless /data is complete.
  sh /tmp/swap.sh > /dev/null 2>&1; r=$?
  case $st in
    idle|leftover) [ $r -eq 0 ] && [ "$(data)" = "$NEW" ] || fail "swap.$n ($st): a new restore exited $r" ;;
    *) [ $r -eq 3 ] && [ "$(whole)" = "$at" ] || fail "swap.$n ($st): a new restore exited $r or changed the volume" ;;
  esac
  # --discard-safety-copy (finish): keeps a complete /data, or refuses having changed nothing.
  swap_to $n; sh /tmp/finish.sh > /dev/null 2>&1; r=$?
  case $st in
    idle|leftover) [ $r -eq 0 ] && [ "$(data)" = "$OLD" ] && [ "$(traces)" -eq 0 ] || fail "swap.$n ($st): discard exited $r or lost data" ;;
    swapped) [ $r -eq 0 ] && [ "$(data)" = "$NEW" ] && [ "$(traces)" -eq 0 ] || fail "swap.$n: discard exited $r or did not keep the snapshot" ;;
    *) [ $r -eq 3 ] && [ "$(whole)" = "$at" ] || fail "swap.$n ($st): discard exited $r or changed the volume" ;;
  esac
  # The roll-back, killed at each of its own steps, then run again.
  m=0
  while :; do
    swap_to $n; CRASH_AT=$m sh /tmp/rollback.sh > /dev/null 2>&1; r=$?
    if [ $r -ne 99 ]; then [ $r -eq 0 ] && [ "$(data)" = "$OLD" ] && [ "$(traces)" -eq 0 ] || fail "swap.$n: the roll-back exited $r or did not restore the old data"; break; fi
    rollbacks=$((rollbacks + 1))
    st2=$(state); echo "STATE swap.$n.rollback.$m $st2 $(facts)"; at2=$(whole)
    case $st2 in
      split|partial|undoing) sh /tmp/finish.sh > /dev/null 2>&1; r=$?; [ $r -eq 3 ] && [ "$(whole)" = "$at2" ] || fail "swap.$n.rollback.$m ($st2): discard exited $r or changed the volume" ;;
      idle|leftover) [ "$(data)" = "$OLD" ] || fail "swap.$n.rollback.$m ($st2): /data is not the old data" ;;
      swapped) [ "$(data)" = "$NEW" ] || fail "swap.$n.rollback.$m: the marker says swapped, but /data is not the snapshot's complete data" ;;
      undoing) ;;
      *) fail "swap.$n.rollback.$m: state $st2" ;;
    esac
    # From swapped, the restored data is set aside, never deleted, until the data from before is back.
    if [ "$st" = swapped ]; then
      case $st2 in
        undoing) [ "$(restored)" = "$NEW" ] || fail "swap.$n.rollback.$m (undoing): /data and .confab-restore-done together are not the snapshot's complete data" ;;
        split) [ "$(done_data)" = "$NEW" ] || fail "swap.$n.rollback.$m (split): .confab-restore-done is not the snapshot's complete data" ;;
        partial) fail "swap.$n.rollback.$m: a roll-back from swapped reached partial, whose roll-back deletes /data" ;;
      esac
    fi
    sh /tmp/rollback.sh > /dev/null 2>&1; r=$?
    [ $r -eq 0 ] && [ "$(data)" = "$OLD" ] && [ "$(traces)" -eq 0 ] || fail "swap.$n.rollback.$m ($st2): the roll-back run again exited $r or did not restore the old data"
    m=$((m + 1))
  done
  # The roll-back on a full disk, from its k-th write on. From partial it deletes the incomplete copy first, so it runs
  # to its end; from swapped it moves nothing until it has written all it needs, so /data keeps the snapshot's complete
  # data. Nothing is lost, and once space is free it runs to its end.
  k=0
  while :; do
    swap_to $n; ENOSPC_AT=$k sh /tmp/rollback.sh > /dev/null 2>&1; r=$?
    [ $st != partial ] || [ $r -eq 0 ] || [ -z "$(copied)" ] || fail "swap.$n (partial): the roll-back on a full disk from its write $k exited $r, though it could free space first"
    [ $r -ne 0 ] || break
    nospace=$((nospace + 1))
    [ $k -lt 20 ] || { fail "swap.$n: the roll-back on a full disk never ran to its end"; break; }
    st2=$(state); echo "STATE swap.$n.rollback-full.$k $st2 $(facts)"
    case $st2 in swapped|undoing) [ "$(data)" = "$NEW" ] || fail "swap.$n.rollback-full.$k ($st2): /data no longer holds the snapshot's complete data, though the roll-back could not go on" ;; esac
    sh /tmp/rollback.sh > /dev/null 2>&1; r=$?
    [ $r -eq 0 ] && [ "$(data)" = "$OLD" ] && [ "$(traces)" -eq 0 ] || fail "swap.$n.rollback-full.$k ($st2): once space was free the roll-back exited $r or did not restore the old data"
    k=$((k + 1))
  done
  [ $final -eq 0 ] || break
  n=$((n + 1))
done
k=0
while :; do
  reset; sh /tmp/swap.sh > /dev/null 2>&1; CRASH_AT=$k sh /tmp/finish.sh > /dev/null 2>&1; r=$?
  if [ $r -ne 99 ]; then [ $r -eq 0 ] && [ "$(data)" = "$NEW" ] && [ "$(traces)" -eq 0 ] || fail "the finish exited $r"; break; fi
  finishes=$((finishes + 1))
  st=$(state); echo "STATE finish.$k $st $(facts)"
  case $st in
    swapped) sh /tmp/rollback.sh > /dev/null 2>&1 && [ "$(data)" = "$OLD" ] && [ "$(traces)" -eq 0 ] || fail "finish.$k: the roll-back did not restore the old data" ;;
    leftover|idle) [ "$(data)" = "$NEW" ] && sh /tmp/rollback.sh > /dev/null 2>&1 && [ "$(data)" = "$NEW" ] && [ "$(traces)" -eq 0 ] || fail "finish.$k: a committed restore's data was not kept" ;;
    *) fail "finish.$k: state $st" ;;
  esac
  k=$((k + 1))
done
# The swap on a full disk, from its k-th write on: its own roll-back runs on that disk. Nothing is lost: once space is
# free the roll-back ends with the data from before, and a new restore then runs to its end.
k=0
while :; do
  reset; ENOSPC_AT=$k sh /tmp/swap.sh > /dev/null 2>&1; r=$?
  [ $r -ne 0 ] || break
  nospace=$((nospace + 1))
  [ $k -lt 20 ] || { fail "the swap on a full disk never ran to its end"; break; }
  st=$(state); echo "STATE swap-full.$k $st $(facts)"
  [ $r -eq 1 ] || fail "swap-full.$k exited $r"
  # Its own roll-back ran to its end on that disk: the data from before is back.
  case $st in idle|leftover) [ "$(data)" = "$OLD" ] || fail "swap-full.$k ($st): /data is not the data from before" ;; *) fail "swap-full.$k: its roll-back did not run to its end on the full disk ($st)" ;; esac
  ENOSPC_AT=0 sh /tmp/rollback.sh > /dev/null 2>&1
  st2=$(state); echo "STATE swap-full.$k.rollback-full $st2 $(facts)"
  sh /tmp/rollback.sh > /dev/null 2>&1; r=$?
  [ $r -eq 0 ] && [ "$(data)" = "$OLD" ] && [ "$(traces)" -eq 0 ] || fail "swap-full.$k ($st, then $st2): once space was free the roll-back exited $r or did not restore the old data"
  sh /tmp/swap.sh > /dev/null 2>&1; r=$?
  [ $r -eq 0 ] && [ "$(data)" = "$NEW" ] || fail "swap-full.$k: a new restore once space was free exited $r"
  k=$((k + 1))
done
# An older version's safety copy (no marker): every command refuses and changes nothing.
reset; mkdir /data/.confab-restore-old; mv /data/r2 /data/.confab-restore-old/; at=$(whole)
[ "$(state)" = legacy ] || fail "an older version's copy is $(state)"
for s in swap rollback finish; do sh /tmp/$s.sh > /dev/null 2>&1; r=$?; [ $r -eq 3 ] && [ "$(whole)" = "$at" ] || fail "legacy: $s exited $r or changed the volume"; done
# Odd marker contents, with and without a safety copy: the state the helper reads (the copy of /data must read the same).
${ODD_MARKERS.map((marker, index) => `for copy in absent dir; do rm -rf /data/.confab-restore-old /data/.confab-restore-phase; printf '${octal(marker)}' > /data/.confab-restore-phase; [ $copy = absent ] || mkdir /data/.confab-restore-old; echo "ODD ${index} $copy $(state)"; done`).join("\n")}
# A name in both /data and the copy (chat recreated it after a crash mid-move): the roll-back stops, nothing is lost.
swap_to 5; [ "$(state)" = split ] && [ -d /data/.confab-restore-old/do-sqlite ] || fail "swap.5 is $(state) without do-sqlite moved"
mkdir /data/do-sqlite; echo recreated > /data/do-sqlite/db.sqlite; at=$(whole)
sh /tmp/rollback.sh > /dev/null 2> /tmp/conflict; r=$?
[ $r -ne 0 ] && [ "$(whole)" = "$at" ] && grep -q 'nothing was moved over it' /tmp/conflict || fail "conflict: the roll-back exited $r or changed the volume"
echo "SUMMARY swaps=$swaps rollbacks=$rollbacks finishes=$finishes nospace=$nospace fails=$fails"
`;
  runDocker(["volume", "create", volume]);
  try {
    const result = ops.runDataHelper({ dataMount: { type: "volume", name: volume }, helperImage: CADDY_IMAGE, extraMounts: ["-v", `${snapshot}:/restore:ro`], script: runner, timeoutMs: 600_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    const summary = /SUMMARY swaps=(\d+) rollbacks=(\d+) finishes=(\d+) nospace=(\d+) fails=(\d+)/.exec(result.stdout);
    assert(result.status === 0 && summary !== null, `the crash matrix did not finish (exit ${result.status}):\n${output.slice(-4000)}`);
    const failures = result.stdout.split("\n").filter((line) => line.startsWith("FAIL "));
    assert(failures.length === 0 && summary[5] === "0", `the crash matrix found ${failures.length} failure(s):\n${failures.slice(0, 30).join("\n")}`);
    // The backup reads the state from its copy of /data (restoreStateOfCopy): it must agree with the helper at every point.
    const seen = new Map();
    for (const line of result.stdout.split("\n").filter((entry) => entry.startsWith("STATE "))) {
      const [, point, state, marker, copy] = line.split(" ");
      const dir = fs.mkdtempSync(path.join(tmpDir, "state-"));
      if (marker !== "none") fs.writeFileSync(path.join(dir, ".confab-restore-phase"), `${marker}\n`);
      if (copy === "dir") fs.mkdirSync(path.join(dir, ".confab-restore-old"));
      const fromCopy = ops.restoreStateOfCopy(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      assert(fromCopy === state, `${point}: the helper says ${state}, a copy of /data says ${fromCopy}`);
      seen.set(state, (seen.get(state) ?? 0) + 1);
    }
    let odd = 0;
    for (const line of result.stdout.split("\n").filter((entry) => entry.startsWith("ODD "))) {
      const [, index, copy, state] = line.split(" ");
      const dir = fs.mkdtempSync(path.join(tmpDir, "odd-"));
      fs.writeFileSync(path.join(dir, ".confab-restore-phase"), ODD_MARKERS[Number(index)]);
      if (copy === "dir") fs.mkdirSync(path.join(dir, ".confab-restore-old"));
      let fromCopy;
      try {
        fromCopy = ops.restoreStateOfCopy(dir);
        ops.readyCopiedDataForSnapshot(dir, { type: "volume", name: volume });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      assert(fromCopy === state, `marker ${JSON.stringify(ODD_MARKERS[Number(index)])} with the copy ${copy}: the helper says ${state}, a copy of /data says ${String(fromCopy)}`);
      odd += 1;
    }
    assert(odd === ODD_MARKERS.length * 2, `the helper read ${odd} odd markers, not ${ODD_MARKERS.length * 2}`);
    const [swaps, rollbacks, finishes, nospace] = summary.slice(1, 5).map(Number);
    assert(swaps >= 12 && rollbacks >= 60 && finishes >= 3 && nospace >= 12, `the crash matrix visited too few points: ${summary[0]}`);
    for (const state of ["idle", "leftover", "split", "partial", "swapped", "undoing"]) {
      assert(seen.has(state), `no crash point left /data ${state}`);
    }
    const counts = [...seen].map(([state, count]) => `${state} ${count}`).join(", ");
    checkSummaries.push(
      `the data swap killed at each of its ${swaps} steps, the roll-back killed at each of its steps from every one of them (${rollbacks} points), and the finish at each of its ${finishes} steps, and the swap and the roll-back with the disk full from each of their writes (${nospace} points) (states seen: ${counts}): the roll-back always ended with the data from before, complete, at once or once space was free; discard kept the snapshot's complete data or refused without a change; a new restore refused without a change; an older version's safety copy and a name in both places were refused without a change`,
    );
    note(`crash matrix: ${summary[0]}; states ${counts}`);
  } finally {
    runDocker(["volume", "rm", "-f", volume], { allowFailure: true });
  }
  runRestoreOnFullDisk();
}

/**
 * Review 7, M1: the swap and the roll-back on a real full disk, a 4 MB tmpfs. The snapshot (1.5 MB) does not fit beside
 * 3 MB of data: the copy runs out of space, and the swap's own roll-back deletes the incomplete copy first, so it can
 * write its marker, and puts the data back byte for byte. Beside 1 MB it fits; then a write fills the disk, and the
 * roll-back from swapped, which cannot write its marker, changes nothing; once space is free it runs to its end.
 */
function runRestoreOnFullDisk() {
  const snapshot = path.join(tmpDir, "full-disk-snapshot");
  fs.mkdirSync(path.join(snapshot, "data", "do-sqlite"), { recursive: true });
  fs.mkdirSync(path.join(snapshot, "data", "r2"), { recursive: true });
  fs.writeFileSync(path.join(snapshot, "data", "do-sqlite", "db.sqlite"), crypto.randomBytes(1_500_000));
  fs.writeFileSync(path.join(snapshot, "data", "r2", "blob"), "new");
  fs.chmodSync(snapshot, 0o755);
  const { swap, rollBack, state } = ops.RESTORE_DATA_SCRIPTS;
  const files = Object.entries({ swap, rollback: rollBack, state }).map(([name, text]) => `cat > /tmp/${name}.sh <<'END_OF_${name.toUpperCase()}'\n${text}\nEND_OF_${name.toUpperCase()}`).join("\n");
  const runner = `
${files}
set -u
fails=0
fail() { echo "FAIL $*"; fails=$((fails + 1)); }
sums() { (cd /data && find . -path './.confab-restore-*' -prune -o -type f -print | sort | xargs sha256sum); }
# Every name and file but the marker's temporary file, which a marker write that found no space leaves empty.
whole() { (cd /data && find . ! -name .confab-restore-phase.new | sort; find . -type f ! -name .confab-restore-phase.new | sort | xargs sha256sum); }
traces() { ls -A /data | grep -c '^\\.confab-restore' || true; }
state() { sh /tmp/state.sh | sed -n 's/^restore-state //p'; }
old() { rm -rf /data/* /data/.[!.]*; mkdir -p /data/do-sqlite /data/r2; head -c "$1" /dev/urandom > /data/do-sqlite/db.sqlite; echo old > /data/r2/blob; }
old 3000000; OLD=$(sums)
sh /tmp/swap.sh > /tmp/out 2>&1; r=$?
grep -q 'No space left on device' /tmp/out || fail "the copy did not run out of space: $(cat /tmp/out)"
[ $r -eq 1 ] && [ "$(state)" = idle ] && [ "$(sums)" = "$OLD" ] && [ "$(traces)" -eq 0 ] || fail "the swap on a full disk exited $r, left $(state), or did not put the data back: $(cat /tmp/out)"
old 1000000; OLD=$(sums)
sh /tmp/swap.sh > /tmp/out 2>&1 && [ "$(state)" = swapped ] || fail "the swap beside 1 MB: $(cat /tmp/out)"
head -c 8000000 /dev/zero > /data/zz-written-since 2> /dev/null; at=$(whole)
sh /tmp/rollback.sh > /tmp/out 2>&1; r=$?
[ $r -ne 0 ] && [ "$(state)" = swapped ] && [ "$(whole)" = "$at" ] || fail "the roll-back from swapped on a full disk exited $r, left $(state), or changed /data: $(cat /tmp/out)"
rm /data/zz-written-since
sh /tmp/rollback.sh > /tmp/out 2>&1; r=$?
[ $r -eq 0 ] && [ "$(sums)" = "$OLD" ] && [ "$(traces)" -eq 0 ] || fail "the roll-back once space was free exited $r or did not put the data back: $(cat /tmp/out)"
echo "FULL-DISK fails=$fails"
`;
  const result = runDocker(
    ["run", "--rm", "--network", "none", "--user", "0:0", "--tmpfs", "/data:size=4m", "-v", `${snapshot}:/restore:ro`, "--entrypoint", "/bin/sh", CADDY_IMAGE, "-c", runner],
    { allowFailure: true, timeoutMs: 120_000 },
  );
  const failures = result.stdout.split("\n").filter((line) => line.startsWith("FAIL "));
  assert(result.status === 0 && /FULL-DISK fails=0/.test(result.stdout), `on a full disk (exit ${result.status}):\n${failures.join("\n") || `${result.stdout}\n${result.stderr}`.slice(-3000)}`);
  checkSummaries.push(
    "on a 4 MB tmpfs: a snapshot that does not fit beside the data ran out of space in the copy, and the swap's roll-back put the data back byte for byte; the roll-back from swapped on a full disk changed nothing and, once space was free, put the data back",
  );
  note("full disk (4 MB tmpfs): the copy's ENOSPC rolled back byte for byte; the roll-back from swapped waited for space without a change");
}

/**
 * Review 5, M1, and review 6, M1: a restore killed with SIGKILL during compose up leaves its safety copy
 * (state swapped). The lock it left names the units and scripts; once it is removed by hand, the operator
 * brings chat back and users write. The nightly backup then commits a snapshot of /data as it is, without
 * the safety copy, uploads it, and still exits non-zero with safety_copy_pending. A later restore that would
 * fail for another reason refuses before anything live changes, and what was written is still there.
 * --discard-safety-copy keeps /data, and the snapshot the backup committed restores.
 */
async function runInterruptedRestorePhase() {
  const label = "restore killed during compose up";
  await waitForPublicHealth(30_000);
  dataHelper(`set -eu; echo old > /data/${PRE_RESTORE_MARKER}; chown 65532:65532 /data/${PRE_RESTORE_MARKER}`);
  const marker = path.join(tmpDir, "interrupted-up");
  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "scripts", "restore.mjs"), "--snapshot", RESTORE_SNAPSHOT_ID], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...scriptEnv({ PATH: `${liveStepShim("up", marker)}:${process.env.PATH ?? ""}` }) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  await ops.poll(() => (fs.existsSync(marker) ? true : undefined), `${label}: compose up to start`, 240_000, 50);
  process.kill(child.pid, "SIGKILL");
  const exit = await exited;
  assert(exit.signal === "SIGKILL", `${label}: the restore was not killed (${JSON.stringify(exit)}):\n${truncate(output)}`);
  await waitForRestoreChildren(label);
  const dataMount = ops.containerDataMount(workerdContainer().info);
  const state = ops.readRestoreState({ dataMount, helperImage: CADDY_IMAGE });
  assert(state === "swapped", `${label}: the killed restore left /data ${state}, not swapped`);

  // The killed restore's lock: refused, with both units and all three scripts named.
  const locked = runBackupForDate("2026-12-21");
  const lockedOutput = combinedOutput(locked);
  assert(locked.status !== 0, `${label}: a backup ran over the killed restore's lock`);
  for (const name of ["confab-backup.service", "confab-backup-verify.service", "scripts/backup.mjs", "scripts/restore.mjs", "scripts/backup-verify.mjs"]) {
    assert(lockedOutput.includes(name), `${label}: the lock-held message does not name ${name}:\n${truncate(lockedOutput)}`);
  }
  fs.rmSync(path.join(backupDir, ".backup.lock"));

  // The operator brings chat back; users write.
  const up = compose(["up", "-d"], { allowFailure: true });
  assert(up.status === 0, `${label}: docker compose up -d failed: ${up.stderr}`);
  await waitForPublicHealth(60_000);
  dataHelper(`set -eu; echo live > /data/${LIVE_WRITE_MARKER}; chown 65532:65532 /data/${LIVE_WRITE_MARKER}`);

  // Review 6, M1: the nightly commits /data as it is, without the safety copy, uploads it, and fails.
  // A destination of its own: restic keeps one snapshot a day, so an upload to NAS would drop the one later phases restore.
  const pendEnv = { CONFAB_DESTINATIONS: "PEND", CONFAB_DEST_PEND_REPOSITORY: path.join(tmpDir, "pend-repo"), CONFAB_DEST_PEND_PASSWORD_FILE: path.join(tmpDir, "pend.password") };
  fs.mkdirSync(pendEnv.CONFAB_DEST_PEND_REPOSITORY, { mode: 0o700 });
  const pendInit = runNodeScript("backup-init-destination.mjs", ["PEND"], pendEnv);
  assert(pendInit.status === 0, `${label}: init of the PEND destination failed:\n${truncate(combinedOutput(pendInit))}`);
  const backupId = "nightly-2026-12-21";
  const pending = runBackupForDate("2026-12-21", pendEnv);
  const pendingOutput = combinedOutput(pending);
  assert(pending.status !== 0, `${label}: the backup exited 0 with a safety copy waiting:\n${truncate(pendingOutput)}`);
  assert(
    pendingOutput.includes("safety_copy_pending") && pendingOutput.includes(`An interrupted restore left ${RESTORE_SAFETY_DIR_NAME}`) &&
      pendingOutput.includes("--discard-safety-copy") && pendingOutput.includes("--roll-back-to-safety-copy"),
    `${label}: the backup did not say what waits:\n${truncate(pendingOutput)}`,
  );
  const status = JSON.parse(fs.readFileSync(path.join(backupDir, "status.json"), "utf8"));
  assert(status.local.lastOutcome === "failed" && status.local.failureCode === "safety_copy_pending" && status.local.savedSnapshot?.snapshotId === backupId, `${label}: status.json local: ${JSON.stringify(status.local)}`);
  assert(status.destinations.PEND?.lastOutcome === "ok" && status.destinations.PEND.snapshotId === backupId, `${label}: the committed snapshot was not uploaded: ${JSON.stringify(status.destinations.PEND)}`);
  const committed = readSnapshotManifest("nightly", backupId);
  const paths = committed.data.files.map((file) => file.path);
  const onDisk = fs.readdirSync(path.join(snapshotDir("nightly", backupId), "data"));
  assert(paths.includes(LIVE_WRITE_MARKER) && onDisk.includes(LIVE_WRITE_MARKER), `${label}: the snapshot does not hold what chat wrote`);
  assert(
    !paths.some((file) => RESTORE_RESERVED_NAMES.includes(file.split("/")[0])) && !onDisk.some((name) => RESTORE_RESERVED_NAMES.includes(name)) &&
      !committed.data.topLevel.some((name) => RESTORE_RESERVED_NAMES.includes(name)),
    `${label}: the snapshot holds a restore's directory: ${onDisk.join(" ")}`,
  );
  await assertWorkerdHealthyAfterBackup(label);
  assertNothingLeftBehind(`${label}: the backup`);

  // A restore that would fail later (health never passes) refuses first, and changes nothing.
  const refused = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID], {
    CONFAB_HEALTH_URL: `http://${LOCAL_HOST}/api/health-unavailable`,
    CONFAB_HEALTH_TIMEOUT_SECONDS: "4",
  });
  const refusedRestore = combinedOutput(refused);
  assert(refused.status === 1, `${label}: the second restore exited ${refused.status}:\n${truncate(refusedRestore)}`);
  assert(/An interrupted restore left \.confab-restore-old/.test(refusedRestore) && /no live state was changed/.test(refusedRestore), `${label}: the second restore did not refuse:\n${truncate(refusedRestore)}`);
  let entries = dataHelper("ls -A /data").split(/\s+/);
  assert(entries.includes(LIVE_WRITE_MARKER) && entries.includes(RESTORE_SAFETY_DIR_NAME), `${label}: the refusal changed /data (${entries.join(" ")})`);
  await waitForPublicHealth(10_000);
  assertNothingLeftBehind(`${label}: the refused restore`);

  // Keep the current data.
  const discarded = runNodeScript("restore.mjs", ["--discard-safety-copy"]);
  assert(discarded.status === 0, `--discard-safety-copy exited ${discarded.status}:\n${truncate(combinedOutput(discarded))}`);
  entries = dataHelper("ls -A /data").split(/\s+/);
  assert(entries.includes(LIVE_WRITE_MARKER) && !entries.some((name) => RESTORE_RESERVED_NAMES.includes(name)) && !entries.includes(PRE_RESTORE_MARKER), `--discard-safety-copy: /data is ${entries.join(" ")}`);
  await waitForPublicHealth(10_000);
  assertNothingLeftBehind("--discard-safety-copy");

  // The snapshot the backup committed while the safety copy waited restores, with what chat wrote.
  dataHelper(`rm -f /data/${LIVE_WRITE_MARKER}`);
  const restored = runNodeScript("restore.mjs", ["--snapshot", backupId]);
  assert(restored.status === 0, `restoring ${backupId} failed:\n${truncate(combinedOutput(restored))}`);
  entries = dataHelper("ls -A /data").split(/\s+/);
  assert(entries.includes(LIVE_WRITE_MARKER) && !entries.some((name) => RESTORE_RESERVED_NAMES.includes(name)), `${backupId} restored as ${entries.join(" ")}`);
  await waitForPublicHealth(10_000);
  assertNothingLeftBehind(`restoring ${backupId}`);
  dataHelper(`rm -f /data/${LIVE_WRITE_MARKER}`);
  checkSummaries.push(
    "a restore killed with SIGKILL during compose up: its lock is refused naming both units and all three scripts; with chat back up and data written, the nightly committed /data without the safety copy, uploaded it, recorded safety_copy_pending and exited non-zero; a failing restore refused before any live change and the write survived; --discard-safety-copy kept /data; the snapshot committed while the copy waited restored with the write",
  );
  note(`${label}: lock refused, backup committed ${backupId} and failed with safety_copy_pending, second restore refused, discard kept /data, ${backupId} restored`);
}

/** Puts /data in a restore state by hand: the same layout the helper leaves (the crash matrix shows it does). */
function leaveRestoreState(script) {
  dataHelper(`set -eu; ${script}; chown -R 65532:65532 /data`);
}

/**
 * A docker on PATH whose `compose stop` kills workerd instead, so it exits 137: a workerd that does not stop cleanly.
 * With `failStart`, starting workerd (`compose start`, `docker start`) fails too.
 */
function uncleanStopShim({ failStart = false } = {}) {
  const binDir = path.join(tmpDir, `unclean-stop${failStart ? "-no-start" : ""}-bin`);
  fs.mkdirSync(binDir, { recursive: true });
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const realDocker = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  const start = failStart ? `*" start "*) echo "injected start failure" >&2; exit 1;; ` : "";
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!/bin/sh\ncase " $* " in *" compose "*" stop -t "*) id=$('${realDocker}' ps -q --filter label=com.docker.compose.project=${projectName} --filter label=com.docker.compose.service=workerd); '${realDocker}' kill "$id" > /dev/null; exit 0;; ${start}esac\nexec '${realDocker}' "$@"\n`,
    { mode: 0o755 },
  );
  return binDir;
}

/**
 * Review 6, F1, F3, F4: the two commands from each state an interrupted restore can leave, through the CLI.
 * An older version's safety copy: both refuse, nothing changes. Split (stopped while moving the data
 * aside): discard refuses; the roll-back moves the rest back, even though workerd does not stop cleanly
 * (exit 137), and starts it again. Partial (stopped while copying the snapshot in): discard refuses; the
 * roll-back puts the old data back and leaves a stopped workerd stopped. Swapped, with SIGTERM to the group
 * while the roll-back stops workerd: it runs to its end, says so, and exits 143.
 */
async function runSafetyCopyCommandsPhase() {
  await waitForPublicHealth(30_000);
  const { r2Dir } = readSnapshotManifest("nightly", RESTORE_SNAPSHOT_ID).worker;
  // Every name in /data but SQLite's WAL and SHM, which a running workerd may add or remove at any moment.
  const listing = () => dataHelper("cd /data && find . ! -name '*.sqlite-wal' ! -name '*.sqlite-shm' | sort");
  const old = listing();
  const refusals = (label, flags) => {
    const before = listing();
    for (const flag of flags) {
      const result = runNodeScript("restore.mjs", [flag]);
      const text = combinedOutput(result);
      assert(result.status === 1 && /Nothing was changed/.test(text), `${label}: ${flag} exited ${result.status}:\n${truncate(text)}`);
      assert(listing() === before, `${label}: ${flag} changed /data`);
      assertNothingLeftBehind(`${label}: ${flag}`);
    }
  };

  // An older version's safety copy, holding part of the data: no command guesses.
  leaveRestoreState(`mkdir /data/${RESTORE_SAFETY_DIR_NAME}; cp -a /data/${r2Dir} /data/${RESTORE_SAFETY_DIR_NAME}/`);
  refusals("an older version's safety copy", ["--discard-safety-copy", "--roll-back-to-safety-copy"]);
  dataHelper(`rm -rf /data/${RESTORE_SAFETY_DIR_NAME}`);

  // Split, with chat running on half the data (review 8, item 2): a restore never leaves workerd running there, so the
  // roll-back refuses and names the docs section. Once workerd is stopped (it last started before the restore wrote its
  // marker), the roll-back moves the rest back and leaves it stopped.
  leaveRestoreState(`echo aside > /data/${RESTORE_PHASE_FILE_NAME}; mkdir /data/${RESTORE_SAFETY_DIR_NAME}; mv /data/${r2Dir} /data/${RESTORE_SAFETY_DIR_NAME}/`);
  refusals("split", ["--discard-safety-copy"]);
  const chatOnSplit = runNodeScript("restore.mjs", ["--roll-back-to-safety-copy"]);
  const chatOnSplitOutput = combinedOutput(chatOnSplit);
  assert(
    chatOnSplit.status === 1 && /But workerd is running, so chat may have written to that incomplete data[\s\S]*Nothing was changed\. Follow "Chat was started on an incomplete volume"/.test(chatOnSplitOutput),
    `split with chat running: the roll-back did not refuse:\n${truncate(chatOnSplitOutput)}`,
  );
  assert(workerdContainer().state.running, "split with chat running: the refused roll-back stopped workerd");
  compose(["stop", "workerd"]);
  const rolledSplit = runNodeScript("restore.mjs", ["--roll-back-to-safety-copy"]);
  const splitOutput = combinedOutput(rolledSplit);
  assert(
    rolledSplit.status === 0 && /Moved the rest of the data from before the interrupted restore back[^\n]* workerd was not running and was left stopped\./.test(splitOutput),
    `split: --roll-back-to-safety-copy with workerd stopped exited ${rolledSplit.status}:\n${truncate(splitOutput)}`,
  );
  assert(listing() === old, "split: /data is not the data from before, complete");
  compose(["start", "workerd"]);
  await waitForPublicHealth(30_000);

  // Swapped, with chat running; workerd then does not stop cleanly, and does not start again (review 7, follow-up 5): the
  // error says the data is back and only the start failed, and running the command again starts it.
  leaveRestoreState(
    `mkdir /data/.s; for e in /data/*; do cp -a "$e" /data/.s/; done; mv /data/.s /data/${RESTORE_SAFETY_DIR_NAME}; ` +
      `echo swapped > /data/${RESTORE_PHASE_FILE_NAME}; echo new > /data/zz-only-in-current`,
  );
  const rolledSwapped = runNodeScript("restore.mjs", ["--roll-back-to-safety-copy"], { PATH: `${uncleanStopShim({ failStart: true })}:${process.env.PATH ?? ""}` });
  const swappedOutput = combinedOutput(rolledSwapped);
  assert(rolledSwapped.status === 1, `swapped: --roll-back-to-safety-copy with no start exited ${rolledSwapped.status}:\n${truncate(swappedOutput)}`);
  assert(
    /did not stop cleanly/.test(swappedOutput) && /Put the data from before the interrupted restore back[^\n]* Only starting workerd again failed: /.test(swappedOutput) &&
      /\/data holds the data from before the interrupted restore, complete\. Fix what the message names, then run --roll-back-to-safety-copy again: it starts workerd\./.test(swappedOutput),
    `swapped: the roll-back did not say that only the start failed:\n${truncate(swappedOutput)}`,
  );
  const dataOnly = (text) => text.split("\n").filter((line) => !line.startsWith("./.confab-restore")).join("\n");
  assert(dataOnly(listing()) === old, "swapped: /data is not the data from before, complete");
  assert(!workerdContainer().state.running, "swapped: workerd runs though its start failed");
  const restarted = runNodeScript("restore.mjs", ["--roll-back-to-safety-copy"]);
  const restartedOutput = combinedOutput(restarted);
  assert(
    restarted.status === 0 && /already holds the data from before the interrupted restore, complete; started workerd/.test(restartedOutput) && restartedOutput.includes("returned HTTP 200") && !/nothing to do/.test(restartedOutput),
    `swapped: running --roll-back-to-safety-copy again did not start workerd (exit ${restarted.status}):\n${truncate(restartedOutput)}`,
  );
  assert(listing() === old, "swapped: once workerd ran, /data is not the data from before, or the restore's names are still there");
  assert(workerdContainer().state.running, "swapped: workerd is not running after the roll-back");
  await waitForPublicHealth(10_000);
  assertNothingLeftBehind("swapped: --roll-back-to-safety-copy");

  // Partial, with workerd stopped: it stays stopped. It was killed (exit 137), so the nightly cannot copy it, and on
  // incomplete data it must not advise starting it (review 7, follow-up 5).
  runDocker(["kill", workerdContainer().id]);
  leaveRestoreState(`echo partial > /data/${RESTORE_PHASE_FILE_NAME}; mkdir /data/${RESTORE_SAFETY_DIR_NAME}; for e in /data/*; do mv "$e" /data/${RESTORE_SAFETY_DIR_NAME}/; done; echo half > /data/half-copied`);
  const nightly = runBackupForDate("2026-12-23");
  const nightlyOutput = combinedOutput(nightly);
  assert(
    nightly.status !== 0 && /\/data is not complete\. Do not start workerd before you resolve it/.test(nightlyOutput) && !/Start the service/.test(nightlyOutput),
    `partial: the nightly with workerd killed did not say to resolve the safety copy first:\n${truncate(nightlyOutput)}`,
  );
  const nightlyStatus = JSON.parse(fs.readFileSync(path.join(backupDir, "status.json"), "utf8")).local;
  assert(nightlyStatus.failureCode === "safety_copy_pending", `partial: the nightly with workerd killed recorded ${JSON.stringify(nightlyStatus)}`);
  assert(!workerdContainer().state.running, "partial: the nightly started workerd on incomplete data");
  refusals("partial", ["--discard-safety-copy"]);
  // Chat started by hand on the incomplete volume (review 8, item 2): refused while it runs, and once it is stopped,
  // until the operator says what it wrote may go (after copying the volume aside, as the docs say).
  compose(["start", "workerd"]);
  const chatOnPartial = runNodeScript("restore.mjs", ["--roll-back-to-safety-copy"]);
  assert(chatOnPartial.status === 1 && /But workerd is running[\s\S]*the roll-back would delete what it wrote\. Nothing was changed\./.test(combinedOutput(chatOnPartial)), `partial with chat running: the roll-back did not refuse:\n${truncate(combinedOutput(chatOnPartial))}`);
  compose(["stop", "workerd"]);
  const beforeRefusal = listing();
  const chatRanOnPartial = runNodeScript("restore.mjs", ["--roll-back-to-safety-copy"]);
  assert(
    chatRanOnPartial.status === 1 && /But workerd was started at \S+, after the restore stopped \(its phase marker was written at \S+\)[\s\S]*--roll-back-to-safety-copy --discard-writes-to-incomplete-data\./.test(combinedOutput(chatRanOnPartial)),
    `partial after chat ran: the roll-back did not refuse:\n${truncate(combinedOutput(chatRanOnPartial))}`,
  );
  assert(listing() === beforeRefusal, "partial after chat ran: the refused roll-back changed /data");
  const rolledPartial = runNodeScript("restore.mjs", ["--roll-back-to-safety-copy", "--discard-writes-to-incomplete-data"]);
  const partialOutput = combinedOutput(rolledPartial);
  assert(rolledPartial.status === 0 && /deleted the incomplete copy of the snapshot/.test(partialOutput) && /was left stopped/.test(partialOutput), `partial: --roll-back-to-safety-copy exited ${rolledPartial.status}:\n${truncate(partialOutput)}`);
  assert(listing() === old, "partial: /data is not the data from before, complete");
  assert(!workerdContainer().state.running, "partial: a stopped workerd was started");
  compose(["start", "workerd"]);
  await waitForPublicHealth(30_000);

  // Swapped, and SIGTERM to the group while the roll-back stops workerd.
  leaveRestoreState(
    `mkdir /data/.s; for e in /data/*; do cp -a "$e" /data/.s/; done; echo old > /data/.s/${PRE_RESTORE_MARKER}; ` +
      `mv /data/.s /data/${RESTORE_SAFETY_DIR_NAME}; echo swapped > /data/${RESTORE_PHASE_FILE_NAME}; echo new > /data/zz-only-in-current`,
  );
  const marker = path.join(tmpDir, "roll-back-stop");
  const { exit, output } = await runAndSignalGroup({
    script: "restore.mjs",
    args: ["--roll-back-to-safety-copy"],
    env: { PATH: `${liveStepShim("stop", marker)}:${process.env.PATH ?? ""}` },
    marker,
    signal: "SIGTERM",
    label: "swapped: --roll-back-to-safety-copy",
  });
  assert(exit.code === 143, `swapped: --roll-back-to-safety-copy exited ${exit.code} (signal ${exit.signal}):\n${truncate(output)}`);
  assert(/Received SIGTERM; --roll-back-to-safety-copy cannot stop halfway: it runs to its end, then exits/.test(output), `swapped: the signal notice is wrong:\n${truncate(output)}`);
  assert(/Received SIGTERM during --roll-back-to-safety-copy\. It cannot stop halfway, so it ran to its end: it succeeded/.test(output), `swapped: no line says the roll-back finished:\n${truncate(output)}`);
  const entries = dataHelper("ls -A /data").split(/\s+/);
  assert(entries.includes(PRE_RESTORE_MARKER) && !entries.includes("zz-only-in-current") && !entries.some((name) => RESTORE_RESERVED_NAMES.includes(name)), `swapped: /data is ${entries.join(" ")}`);
  await waitForPublicHealth(30_000);
  assertNothingLeftBehind("swapped: --roll-back-to-safety-copy");
  dataHelper(`rm -f /data/${PRE_RESTORE_MARKER}`);
  checkSummaries.push(
    "the safety-copy commands from each state: an older version's copy refused by both without a change; split refused by discard, and by the roll-back while chat ran on it, then rolled back with workerd stopped and left stopped; swapped rolled back with workerd killed instead of stopped (exit 137) and a start that failed (the error said the data was back; running it again started workerd); partial with workerd killed: the nightly said to resolve the safety copy, never to start workerd; refused by discard, by the roll-back while chat ran on it and after it was stopped, then rolled back with --discard-writes-to-incomplete-data, leaving workerd stopped; swapped rolled back through a SIGTERM to the group, exit 143 with a line saying it ran to its end",
  );
  note("safety-copy commands: legacy refused, chat on split and partial refused, split, swapped and partial rolled back, swapped rolled back through SIGTERM");
}

/**
 * Review 5, follow-up 3: an older snapshot that holds .confab-restore-old and .confab-restore-done (a backup
 * from before backups refused them) restores without them, and says so.
 */
async function runSnapshotWithSafetyCopyPhase() {
  const dir = snapshotDir("nightly", RESTORE_SNAPSHOT_ID);
  const original = path.join(tmpDir, "snapshot-before-leftovers");
  fs.cpSync(dir, original, { recursive: true, preserveTimestamps: true });
  try {
    const manifestPath = path.join(dir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    for (const [relative, content] of [[`${RESTORE_SAFETY_DIR_NAME}/r2/stale-object`, "stale"], [`${RESTORE_DONE_DIR_NAME}/garbage`, "garbage"]]) {
      const absolute = path.join(dir, "data", relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
      manifest.data.files.push({ path: relative, size: content.length, sha256: ops.sha256Text(content) });
      manifest.data.totalBytes += content.length;
    }
    manifest.data.fileCount = manifest.data.files.length;
    manifest.data.topLevel = [...manifest.data.topLevel, RESTORE_SAFETY_DIR_NAME, RESTORE_DONE_DIR_NAME].sort();
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const result = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID]);
    const output = combinedOutput(result);
    assert(result.status === 0, `restoring a snapshot that holds a safety copy failed:\n${truncate(output)}`);
    assert(/holds 2 file\(s\) under \.confab-restore-old or \.confab-restore-done.*They are not restored/.test(output), `the restore did not say it skipped them:\n${truncate(output)}`);
    const entries = dataHelper("ls -A /data").split(/\s+/);
    assert(!entries.includes(RESTORE_SAFETY_DIR_NAME) && !entries.includes(RESTORE_DONE_DIR_NAME), `/data holds ${entries.join(" ")}`);
    await waitForPublicHealth(10_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(original, dir);
  }
  checkSummaries.push("a snapshot holding .confab-restore-old and .confab-restore-done restored without them and said so");
}

/**
 * Review 5, follow-ups 2, 5 and 10: a data helper's timeout is real (a shell ignoring SIGTERM is stopped
 * and its container removed), and leftover helpers are removed only when they hold this install's data.
 */
async function runDataHelperBoundsPhase() {
  const dataMount = ops.containerDataMount(workerdContainer().info);
  const started = Date.now();
  const result = ops.runDataHelper({ dataMount, helperImage: CADDY_IMAGE, script: "trap '' TERM; sleep 60", timeoutMs: 2_000 });
  const elapsed = Date.now() - started;
  assert(result.timedOut === true, `the helper did not time out: ${JSON.stringify({ status: result.status, stderr: result.stderr })}`);
  assert(elapsed < 12_000, `a 2 s helper timeout returned after ${elapsed}ms`);
  assert(dataHelperContainers() === "", `the timed-out helper is still there: ${dataHelperContainers()}`);

  const ours = runDocker(["create", "--label", `${DATA_HELPER_LABEL}=volume:${dataMount.name}`, CADDY_IMAGE, "true"]).stdout.trim();
  const theirs = runDocker(["create", "--label", `${DATA_HELPER_LABEL}=volume:another-install_data`, CADDY_IMAGE, "true"]).stdout.trim();
  try {
    const removed = ops.clearLeftoverDataHelpers(dataMount);
    assert(removed === 1, `clearLeftoverDataHelpers removed ${removed} helper(s), not 1`);
    const left = runDocker(["ps", "-a", "-q", "--no-trunc", "--filter", `label=${DATA_HELPER_LABEL}`]).stdout.trim().split(/\s+/);
    assert(!left.includes(ours) && left.includes(theirs), `after clearLeftoverDataHelpers: ${left.join(" ")} (ours ${ours}, theirs ${theirs})`);
  } finally {
    runDocker(["rm", "-f", ours, theirs], { allowFailure: true });
  }
  // The swap itself refuses a safety copy (a host whose volume outlived its container is not checked earlier).
  const scratch = `${projectName}_safety-scratch`;
  runDocker(["volume", "create", scratch]);
  try {
    const scratchMount = { type: "volume", name: scratch };
    ops.runDataHelper({ dataMount: scratchMount, helperImage: CADDY_IMAGE, script: `mkdir -p /data/${RESTORE_SAFETY_DIR_NAME} && echo current > /data/current` });
    let refusal = null;
    try {
      ops.restoreDataTransaction({ dataMount: scratchMount, helperImage: CADDY_IMAGE, snapshotDir: snapshotDir("nightly", RESTORE_SNAPSHOT_ID) });
    } catch (error) {
      refusal = error;
    }
    assert(refusal instanceof ops.SafetyCopyPresentError, `the swap did not refuse a safety copy: ${ops.formatError(refusal)}`);
    const left = ops.runDataHelper({ dataMount: scratchMount, helperImage: CADDY_IMAGE, script: "ls -A /data" }).stdout.trim().split(/\s+/).sort();
    assert(JSON.stringify(left) === JSON.stringify([RESTORE_SAFETY_DIR_NAME, "current"].sort()), `the refused swap changed the volume: ${left.join(" ")}`);
  } finally {
    runDocker(["volume", "rm", "-f", scratch], { allowFailure: true });
  }
  checkSummaries.push(`a data helper ignoring SIGTERM with a 2 s timeout returned in ${elapsed}ms and its container was removed; leftover helpers of another install were kept; the swap refuses a safety copy without changing the volume`);
  note(`data helper timeout: ${elapsed}ms for 2 s; another install's leftover helper kept`);
}

/**
 * On a fresh host: a restore whose data swap fails rolls the data back and removes the container,
 * network and volume its compose create made, and the env file it wrote; a SIGINT to the group during compose create does
 * not stop the restore halfway.
 */
async function runFreshHostSwapFailsPhase() {
  compose(["down", "-v", "--remove-orphans", "--timeout", "30"], { timeoutMs: 120_000 });
  await assertNoProjectResources("before the fresh-host restore whose data swap fails");
  fs.rmSync(envFile);
  const binDir = path.join(tmpDir, "fail-helper-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const realDocker = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!/bin/sh\ncase " $* " in *restore-data-ok*) echo "injected data helper failure" >&2; exit 1;; esac\nexec '${realDocker}' "$@"\n`,
    { mode: 0o755 },
  );
  const failure = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID], { PATH: `${binDir}:${process.env.PATH ?? ""}` });
  const output = combinedOutput(failure);
  assert(failure.status === 1, `a fresh-host restore whose data swap fails exited ${failure.status}:\n${truncate(output)}`);
  // A swap that fails is followed by the data rollback: the helper may have been stopped halfway.
  assert(output.includes("Restore failed after it began replacing /data"), `the failed swap was not rolled back:\n${truncate(output)}`);
  assert(output.includes("Rolled the data directory back to its pre-restore contents"), `the data was not rolled back:\n${truncate(output)}`);
  assert(/removed the 1 container, 1 network, 1 volume the restore created/.test(output), `the restore did not say it removed what it created:\n${truncate(output)}`);
  await assertNoProjectResources("after a fresh-host restore whose data swap failed");
  assert(!fs.existsSync(envFile), "the fresh-host restore whose data swap failed left the env file it wrote");
  assert(dataHelperContainers() === "", `a data helper container is left: ${dataHelperContainers()}`);
  assertNothingLeftBehind("a fresh-host restore whose data swap failed");
  note("fresh host, data swap fails: no container, network, volume, env file or helper left");

  // The next restore makes the data volume; here it is a size-limited one (a tmpfs) that the next phase fills.
  createSmallDataVolume();
  const marker = path.join(tmpDir, "live-create-SIGINT-fresh");
  const { exit, output: signalled } = await runAndSignalGroup({
    script: "restore.mjs",
    args: ["--snapshot", RESTORE_SNAPSHOT_ID],
    env: { PATH: `${liveStepShim("create", marker)}:${process.env.PATH ?? ""}` },
    marker,
    signal: "SIGINT",
    label: "fresh-host restore, SIGINT to the group during compose create",
  });
  assert(exit.code === 130, `the fresh-host restore exited ${exit.code} (signal ${exit.signal}), not 130:\n${truncate(signalled)}`);
  assert(signalled.includes("Restore complete"), `the fresh-host restore did not complete:\n${truncate(signalled)}`);
  await waitForPublicHealth(10_000);
  assert(dataHelperContainers() === "", `a data helper container is left: ${dataHelperContainers()}`);
  assertNothingLeftBehind("a fresh-host restore a SIGINT reached during compose create");
  // Put the operator's env file back, as the next phase and cleanup expect.
  fs.writeFileSync(envFile, originalEnvContent, { mode: 0o640 });
  ops.setFileOwner(envFile, OPERATOR_ENV_OWNER, { helperImage: CADDY_IMAGE });
  note("fresh host, SIGINT to the group during compose create: the restore completed, exit 130, chat healthy");
  checkSummaries.push(
    "fresh host: a restore whose data swap fails removes the container, network, volume and env file it created; a SIGINT to the group during compose create does not stop it halfway (completed, exit 130)",
  );
}

const SMALL_VOLUME_HOLDER = `${projectName}-small-data-holder`;

/**
 * Makes the project's data volume a tmpfs (Compose takes it as its own: it carries the project's labels) with room for
 * the snapshot twice and the restore's margin, plus 24 MiB, and keeps it mounted with a holder container: a tmpfs volume
 * is emptied whenever no container holds it, as between the restore's data helpers.
 */
function createSmallDataVolume() {
  const { totalBytes, fileCount } = readSnapshotManifest("nightly", RESTORE_SNAPSHOT_ID).data;
  const bytes = totalBytes + ops.restoreSpaceNeeded({ totalBytes, fileCount, unit: 4096 }) + 24 * 1024 * 1024;
  const volume = `${projectName}_data`;
  runDocker([
    "volume", "create", "--driver", "local", "--opt", "type=tmpfs", "--opt", "device=tmpfs", "--opt", `o=size=${Math.ceil(bytes / (1024 * 1024))}m`,
    "--label", `com.docker.compose.project=${projectName}`, "--label", "com.docker.compose.volume=data", volume,
  ]);
  runDocker(["run", "-d", "--rm", "--name", SMALL_VOLUME_HOLDER, "--network", "none", "--mount", `type=volume,source=${volume},target=/hold,volume-nocopy`, "--entrypoint", "sleep", CADDY_IMAGE, "3600"]);
}

/**
 * Review 7, M1 and its follow-up c, on a size-limited /data (the tmpfs volume the previous phase's restore filled). A
 * restore whose snapshot and margin do not fit beside the data is refused before anything live changes, with the
 * figures. A restore whose copy runs out of space (something else filled the disk after that check) is rolled back
 * by itself: /data is byte for byte what it was, chat runs on it, and the nightly then succeeds.
 */
async function runSmallDataVolumePhase() {
  await waitForPublicHealth(30_000);
  const volume = `${projectName}_data`;
  const { totalBytes } = readSnapshotManifest("nightly", RESTORE_SNAPSHOT_ID).data;
  const [blocks, unit] = dataHelper("stat -f -c '%a %S' /data").trim().split(" ").map(Number);
  const needed = ops.restoreSpaceNeeded({ ...readSnapshotManifest("nightly", RESTORE_SNAPSHOT_ID).data, unit });
  assert(blocks * unit > needed, `the small data volume has ${blocks * unit} bytes free, less than the ${needed} the restore needs`);
  const running = workerdContainer().id;

  // Refused: a file leaves less room than the snapshot and its margin need.
  dataHelper(`head -c ${blocks * unit - needed + 1024 * 1024} /dev/zero > /data/zz-filler && chown 65532:65532 /data/zz-filler`);
  const listing = () => dataHelper("cd /data && find . ! -name '*.sqlite-wal' ! -name '*.sqlite-shm' | sort");
  const before = listing();
  const refused = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID]);
  const refusedOutput = combinedOutput(refused);
  assert(
    refused.status === 1 && /Not enough free space for the restore: the file system that holds \/data has .+ free, and the snapshot needs .+ beside the current data[\s\S]*no live state was changed/.test(refusedOutput),
    `a restore that does not fit was not refused:\n${truncate(refusedOutput)}`,
  );
  assert(workerdContainer().id === running && workerdContainer().state.running && listing() === before, "the refused restore changed the stack or /data");
  await waitForPublicHealth(10_000);
  assertNothingLeftBehind("the restore refused for space");
  dataHelper("rm /data/zz-filler");

  // Out of space in the copy: once the restore has stopped workerd, /data is hashed and filled to leave half the
  // snapshot's size; when the rollback starts the stack again, /data is hashed once more.
  const evidence = path.join(tmpDir, "small-volume");
  fs.mkdirSync(evidence, { recursive: true });
  const binDir = path.join(tmpDir, "small-volume-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const which = spawnSync("which", ["docker"], { encoding: "utf8" });
  const real = which.status === 0 ? which.stdout.trim() : "/usr/bin/docker";
  const helper = `'${real}' run --rm --network none --user 0:0 --mount type=volume,source=${volume},target=/data,volume-nocopy -v '${evidence}':/out --entrypoint /bin/sh ${CADDY_IMAGE} -c`;
  const hash = (file) => `cd /data && find . -path "./.confab-restore-*" -prune -o -type f ! -name zz-filler -print | sort | xargs sha256sum > /out/${file}`;
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!/bin/sh
if [ ! -e '${evidence}/before' ]; then case " $* " in *" stop -t "*)
  '${real}' "$@"; status=$?
  ${helper} '${hash("before")}; set -- $(stat -f -c "%a %S" /data); head -c $(( $1 * $2 - ${Math.floor(totalBytes / 2)} )) /dev/zero > /data/zz-filler; chown 65532:65532 /data/zz-filler'
  exit $status;; esac; fi
if [ -e '${evidence}/before' ] && [ ! -e '${evidence}/after' ]; then case " $* " in *" up -d --force-recreate "*)
  ${helper} '${hash("after")}';; esac; fi
exec '${real}' "$@"
`,
    { mode: 0o755 },
  );
  const failed = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID], { PATH: `${binDir}:${process.env.PATH ?? ""}` });
  const output = combinedOutput(failed);
  assert(failed.status === 1 && output.includes("No space left on device"), `the restore did not run out of space in the copy (exit ${failed.status}):\n${truncate(output)}`);
  assert(
    output.includes("Rolled the data directory back to its pre-restore contents") && /the previous stack is running again/.test(output) && !/CRITICAL/.test(output),
    `the restore that ran out of space was not rolled back:\n${truncate(output)}`,
  );
  const hashed = (file) => fs.readFileSync(path.join(evidence, file), "utf8");
  assert(hashed("before").split("\n").length > 3 && hashed("after") === hashed("before"), `/data is not byte for byte what it was:\n${hashed("before")}\n---\n${hashed("after")}`);
  const entries = dataHelper("ls -A /data").split(/\s+/);
  assert(entries.includes("zz-filler") && !entries.some((name) => RESTORE_RESERVED_NAMES.includes(name)), `after the rollback /data holds ${entries.join(" ")}`);
  assert(workerdContainer().state.running, "workerd is not running after the rollback");
  await waitForPublicHealth(30_000);
  assertNothingLeftBehind("the restore that ran out of space");

  // Review 8, item 1: the health check fails after the swap, and the disk is full by then (the shim fills it once the
  // roll-back has stopped the restored workerd), so the roll-back cannot write its marker and leaves chat stopped. The env file in place
  // differs from the snapshot's by one line. Once space is freed, --roll-back-to-safety-copy puts the data back
  // (hashed when it brings the stack up, against the hash taken when the restore stopped workerd) and brings the stack
  // up from the previous configuration.
  dataHelper("rm /data/zz-filler");
  const envBefore = fs.readFileSync(envFile);
  fs.appendFileSync(envFile, "CONFAB_TEST_PREVIOUS_CONFIG=1\n");
  const full = path.join(tmpDir, "small-volume-full");
  fs.mkdirSync(full, { recursive: true });
  const fullBin = path.join(tmpDir, "small-volume-full-bin");
  fs.mkdirSync(fullBin, { recursive: true });
  const fullHelper = helper.replace(`'${evidence}':/out`, `'${full}':/out`);
  fs.writeFileSync(
    path.join(fullBin, "docker"),
    `#!/bin/sh
case " $* " in
  *" stop -t "*)
    if [ ! -e '${full}/before' ]; then '${real}' "$@"; status=$?; ${fullHelper} '${hash("before")}'; exit $status; fi
    if [ ! -e '${full}/filled' ]; then '${real}' "$@"; status=$?; ${fullHelper} 'cat /dev/zero > /data/zz-filler 2> /dev/null; touch /out/filled'; exit $status; fi;;
  *" up -d --force-recreate "*) if [ -e '${full}/filled' ] && [ ! -e '${full}/after' ]; then ${fullHelper} '${hash("after")}'; fi;;
esac
exec '${real}' "$@"
`,
    { mode: 0o755 },
  );
  const fullPath = `${fullBin}:${process.env.PATH ?? ""}`;
  const blocked = runNodeScript("restore.mjs", ["--snapshot", RESTORE_SNAPSHOT_ID], { PATH: fullPath, CONFAB_HEALTH_URL: `http://${LOCAL_HOST}:9/api/health`, CONFAB_HEALTH_TIMEOUT_SECONDS: "3" });
  const blockedOutput = combinedOutput(blocked);
  assert(
    blocked.status === 1 && /CRITICAL: could not roll back \/data: [\s\S]*Could not write the restore's phase marker \(undoing\)[^\n]*has 0 blocks of \d+ bytes free/.test(blockedOutput) &&
      /\/data is not the data from before the restore: [^\n]*Chat was left stopped on purpose\.[^\n]*then brings the stack up again with the configuration in place/.test(blockedOutput) && !/running again/.test(blockedOutput),
    `the roll-back on a full disk did not leave chat stopped and say why (exit ${blocked.status}):\n${truncate(blockedOutput)}`,
  );
  assert(!workerdContainer().state.running && fs.existsSync(path.join(backupDir, ".restore-left-chat-stopped")), "the blocked roll-back did not leave workerd stopped, recorded");
  assert(fs.readFileSync(envFile, "utf8").includes("CONFAB_TEST_PREVIOUS_CONFIG=1"), "the blocked roll-back did not put the previous env file back");
  const leftStopped = workerdContainer().id;
  dataHelper("rm /data/zz-filler");
  const resumed = runNodeScript("restore.mjs", ["--roll-back-to-safety-copy"], { PATH: fullPath });
  const resumedOutput = combinedOutput(resumed);
  assert(
    resumed.status === 0 && /The restore had left the stack stopped; it is up again with the configuration in place \(caddy, workerd\); \S+ returned HTTP 200\./.test(resumedOutput),
    `--roll-back-to-safety-copy after the blocked roll-back did not bring the stack up (exit ${resumed.status}):\n${truncate(resumedOutput)}`,
  );
  const fullHashed = (file) => fs.readFileSync(path.join(full, file), "utf8");
  assert(fullHashed("before").split("\n").length > 3 && fullHashed("after") === fullHashed("before"), `after the resumed roll-back /data is not byte for byte what it was:\n${fullHashed("before")}\n---\n${fullHashed("after")}`);
  // The container the restore made from the snapshot's configuration is replaced by one made from the files in place.
  const resumedHash = runDocker(["inspect", "-f", '{{index .Config.Labels "com.docker.compose.config-hash"}}', workerdContainer().id]).stdout.trim();
  const currentHash = compose(["config", "--hash", "workerd"]).stdout.trim().split(/\s+/)[1];
  assert(
    workerdContainer().state.running && workerdContainer().id !== leftStopped && resumedHash === currentHash,
    `workerd was not recreated from the configuration in place after the resumed roll-back (${leftStopped} -> ${workerdContainer().id}, hash ${resumedHash} vs ${currentHash})`,
  );
  assert(!fs.existsSync(path.join(backupDir, ".restore-left-chat-stopped")), "the record that the restore stopped chat is still there");
  fs.writeFileSync(envFile, envBefore);
  await waitForPublicHealth(30_000);
  assertNothingLeftBehind("the roll-back blocked by a full disk, resumed");

  // Space freed: the nightly backs up the data that was put back.
  const nightly = runBackupForDate("2026-12-22");
  assert(nightly.status === 0, `the nightly after the rollback failed:\n${truncate(combinedOutput(nightly))}`);
  await assertWorkerdHealthyAfterBackup("the nightly after the rollback on a full disk");
  runDocker(["rm", "-f", SMALL_VOLUME_HOLDER], { allowFailure: true });
  checkSummaries.push(
    "on a size-limited /data (tmpfs): a restore that does not fit beside the data was refused before any live change, with the figures; a restore whose copy ran out of space rolled back by itself, /data byte for byte as before, chat running on it; a restore whose health check failed on a full disk left chat stopped, said why (the marker write found 0 blocks free) and recorded it, and once space was freed --roll-back-to-safety-copy put the data back byte for byte and brought the stack up from the previous configuration; the nightly then succeeded",
  );
  note("size-limited /data: refused for space before any change; ENOSPC in the copy rolled back byte for byte; a roll-back blocked by a full disk resumed and brought the stack up; nightly OK");
}

async function runRemoteRestorePhase() {
  // The failed fresh-host restore left the volumes it created; a new host has none.
  compose(["down", "-v", "--remove-orphans", "--timeout", "30"], { timeoutMs: 120_000 });
  await assertNoProjectResources("before the restore from a destination");
  // The env file the newest upload holds is the local snapshot's copy of it from the same backup.
  const snapshotEnv = fs.readFileSync(path.join(snapshotDir("nightly", RESTORE_SNAPSHOT_ID), "config", "files", "env"));
  // A new host: no stack, no local snapshots, no status.json, no backup directory at all.
  fs.rmSync(backupDir, { recursive: true, force: true });
  assert(!fs.existsSync(backupDir), "the backup directory is still there");

  const list = runNodeScript("restore.mjs", ["--from", "NAS", "--list"], nasEnv);
  assert(list.status === 0, `restore --from NAS --list failed:\n${truncate(combinedOutput(list))}`);
  assert(list.stdout.includes(RESTORE_SNAPSHOT_ID), `the listing does not show ${RESTORE_SNAPSHOT_ID}:\n${truncate(list.stdout)}`);
  assert(!/weekly-/.test(list.stdout), "the listing shows a weekly snapshot, which a destination never holds");
  assert(!fs.existsSync(path.join(backupDir, ".backup.lock")), "the listing left a lock");
  const password = fs.readFileSync(path.join(tmpDir, "nas.password"), "utf8").trim();
  assert(!combinedOutput(list).includes(password), "the listing printed the repository password");

  const weekly = runNodeScript("restore.mjs", ["--from", "NAS", "--snapshot", "weekly-2026-W50"], nasEnv);
  assert(weekly.status !== 0 && /never uploaded/.test(combinedOutput(weekly)), `a weekly id was not refused with the way forward:\n${truncate(combinedOutput(weekly))}`);

  const result = runNodeScript("restore.mjs", ["--from", "NAS", "--snapshot", RESTORE_SNAPSHOT_ID], { ...nasEnv, CONFAB_HEALTH_TIMEOUT_SECONDS: "30" });
  const output = combinedOutput(result);
  assert(result.status === 0, `restore from the NAS destination failed (exit ${result.status}):\n${truncate(output)}`);
  assert(output.includes("Restore complete") && output.includes("owned by 65532:65532"), `restore output is missing its summary:\n${truncate(output)}`);
  assert(!output.includes(password), "the restore printed the repository password");
  assertNothingLeftBehind("after the restore from a destination");
  const left = fs.readdirSync(backupDir).filter((entry) => entry !== ".restic-cache");
  assert(left.length === 0, `the restore left ${left.join(", ")} in the backup directory`);

  assert(fs.readFileSync(envFile).equals(snapshotEnv), "the restore did not put the snapshot's env file back");
  assertEnvFileOwnership("after the restore from a destination");
  const imageId = ops.imageInfo(IMAGE).id;
  const ownership = await verifyRestoredDataVolume("post-remote-restore", imageId);
  await verifySeededStateThroughPublicBoundary("post-remote-restore");
  checkSummaries.push(
    `restore on a host with no stack, no local snapshots and no status.json, from the NAS destination: listing shows the nightly ids only, a weekly id is refused with the way forward, config restored, /data ${ownership.checked} entries owned 65532:65532, health/sign-in/history/Attachment/ownership and the migrations 9–16 data verified`,
  );
}

// ---------------------------------------------------------------------------
// Failure capture and cleanup
// ---------------------------------------------------------------------------

function captureFailureLogs() {
  try {
    const container = workerdContainer();
    if (container !== null) {
      process.stderr.write(`\n--- workerd logs (tail) ---\n${truncate(ops.containerLogTail(container.id, { tail: 40, maxLength: 6_000 }), 6_000)}\n`);
    }
  } catch {
    // Container may not exist.
  }
  try {
    const logs = compose(["logs", "--no-color", "--tail", "30"], { allowFailure: true, timeoutMs: 30_000 });
    const text = `${logs.stdout}\n${logs.stderr}`.trim();
    if (text !== "") {
      process.stderr.write(`\n--- compose logs (tail) ---\n${truncate(text)}\n`);
    }
  } catch {
    // Logs are best-effort diagnostics.
  }
}

function forceRemoveProjectResources() {
  const helpers = runDocker(["ps", "-a", "-q", "--filter", `label=${DATA_HELPER_LABEL}`, "--filter", `volume=${projectName}_data`], { allowFailure: true }).stdout.trim();
  if (helpers !== "") {
    runDocker(["rm", "-f", ...helpers.split(/\s+/)], { allowFailure: true });
  }
  const containers = ops.listComposeContainers(projectName);
  if (containers.length > 0) {
    runDocker(["rm", "-f", ...containers], { allowFailure: true });
  }
  const volumeIds = runDocker(
    ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
    { allowFailure: true },
  ).stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (volumeIds.length > 0) {
    runDocker(["volume", "rm", "-f", ...volumeIds], { allowFailure: true });
  }
  const networkIds = runDocker(
    ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
    { allowFailure: true },
  ).stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (networkIds.length > 0) {
    runDocker(["network", "rm", ...networkIds], { allowFailure: true });
  }
}

async function cleanup() {
  if (KEEP) {
    process.stdout.write(`\nBACKUP_TEST_KEEP=1: leaving project ${projectName} running (and ${SMALL_VOLUME_HOLDER}, if it runs).\n`);
    process.stdout.write(`  env file: ${envFile}\n`);
    process.stdout.write(`  backup dir: ${backupDir}\n`);
    process.stdout.write(
      `  Tear down with: cd ${projectDir} && CONFAB_ENV_FILE=${envFile} CONFAB_HTTP_BIND=${LOCAL_HOST} CONFAB_HTTPS_BIND=${LOCAL_HOST} docker ${composeCommand(["down", "-v"]).join(" ")}\n`,
    );
    return;
  }
  runDocker(["rm", "-f", SMALL_VOLUME_HOLDER], { allowFailure: true });
  try {
    compose(["down", "-v", "--remove-orphans", "--timeout", "30"], { allowFailure: true, timeoutMs: 120_000 });
  } catch (error) {
    process.stderr.write(`Warning: compose down during cleanup failed: ${ops.formatError(error)}\n`);
  }
  let leftover = "";
  try {
    await assertNoProjectResources("cleanup");
  } catch (error) {
    forceRemoveProjectResources();
    try {
      await assertNoProjectResources("cleanup after force removal");
    } catch (errorAfter) {
      leftover = ops.formatError(errorAfter);
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (leftover !== "") {
    throw new Error(`Test cleanup left Compose resources behind: ${leftover}`);
  }
  if (fs.existsSync(tmpDir)) {
    throw new Error(`Test cleanup could not remove temporary directory ${tmpDir}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/** The parts of BACKUP_TEST_PART that take the backups. The other parts prepare the one snapshot they restore. */
const RETENTION_PART = 1;
const DESTINATION_PART = 2;

/**
 * The phases after the first restore, in order. Each leaves a healthy stack or says what it leaves.
 * `part` is the BACKUP_TEST_PART that runs it. Part 1 has no local-path destination.
 */
const PHASE_GROUPS = [
  { title: "Verifying failed restore rolls back data, configuration, and stack", phases: [{ name: "rollback", part: 1, run: runRollbackFailurePhase }] },
  { title: "Verifying corrupt snapshot is rejected before touching live state", phases: [{ name: "corrupt-snapshot", part: 1, run: runCorruptSnapshotPreflightPhase }] },
  { title: "Verifying pinned image mismatch is rejected before touching live state", phases: [{ name: "image-mismatch", part: 1, run: runImageMismatchPreflightPhase }] },
  { title: "Verifying tampered snapshots are rejected before disk write", phases: [{ name: "tampered-snapshot", part: 1, run: runTamperedSnapshotPreflightPhase }] },
  { title: "Verifying a restore from a hostile or damaged destination is refused before any live change", phases: [{ name: "hostile-destination", part: 3, run: runRemoteHostilePhase }] },
  {
    title: "Running the restore drill, and stopping a restore and a drill with each signal",
    phases: [
      { name: "drill", part: 4, run: runRestoreDrillPhase },
      { name: "download-signals", part: 4, run: runRemoteSignalPhase },
      { name: "drill-gives-way", part: 4, run: runDrillGivesWayPhase },
      { name: "restic-ownership", part: 4, run: runResticOwnershipAndLockPhase },
      { name: "preflight-signal", part: 6, run: runRemotePreflightSignalPhase },
    ],
  },
  { title: "Sending SIGINT and SIGTERM to the restore's process group inside its live transaction", phases: [{ name: "live-signals", part: 5, run: runLiveSignalPhase }] },
  {
    title: "A restore killed with SIGKILL, its safety copy, every crash point of the data helpers, and their limits",
    phases: [
      { name: "crash-matrix", part: 6, run: runRestoreCrashMatrixPhase },
      { name: "killed-restore", part: 6, run: runInterruptedRestorePhase },
      { name: "safety-copy-commands", part: 6, run: runSafetyCopyCommandsPhase },
      { name: "snapshot-with-safety-copy", part: 6, run: runSnapshotWithSafetyCopyPhase },
      { name: "data-helper-limits", part: 6, run: runDataHelperBoundsPhase },
    ],
  },
  {
    title: "Verifying a failed restore on a fresh host deletes the env file it created, and restoring onto a size-limited /data",
    phases: [
      {
        name: "fresh-host",
        part: 1,
        // One phase: the second leaves the size-limited volume that the third fills.
        run: async () => {
          await runFreshHostRollbackPhase();
          await runFreshHostSwapFailsPhase();
          await runSmallDataVolumePhase();
        },
      },
    ],
  },
  { title: "Restoring from a local-path destination on a host with no stack and no local snapshots", phases: [{ name: "new-host-from-destination", part: 2, run: runRemoteRestorePhase }] },
];

/** The part that BACKUP_TEST_PART names, or null. A total other than the number of parts would leave phases out, so it is refused. */
function selectedPart() {
  if (PART === null) {
    return null;
  }
  assert(ONLY.length === 0, "set BACKUP_TEST_PART or BACKUP_TEST_ONLY, not both");
  const parts = Math.max(...PHASE_GROUPS.flatMap(({ phases }) => phases.map(({ part }) => part)));
  const [, number, total] = /^(\d+)\/(\d+)$/.exec(PART) ?? [];
  assert(
    Number(total) === parts && Number(number) >= 1 && Number(number) <= parts,
    `BACKUP_TEST_PART is ${JSON.stringify(PART)}; expected 1/${parts} to ${parts}/${parts}`,
  );
  return Number(number);
}

function assertKnownPhases() {
  const names = PHASE_GROUPS.flatMap(({ phases }) => phases.map(({ name }) => name));
  const unknown = ONLY.filter((name) => !names.includes(name));
  assert(unknown.length === 0, `BACKUP_TEST_ONLY names no such phase: ${unknown.join(", ")}. The phases are: ${names.join(", ")}`);
}

async function run() {
  assertKnownPhases();
  const part = selectedPart();
  const everyPhase = part === null && ONLY.length === 0;
  step("Preparing isolated test project and configuration");
  originalEnvContent = Buffer.from(
    [
      `APP_URL=http://${LOCAL_HOST}`,
      `CONFAB_DOMAIN=http://${LOCAL_HOST}`,
      "CONFAB_ACME_EMAIL=ops@localhost.test",
      "ENVIRONMENT=production",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(envFile, originalEnvContent, { mode: 0o640 });
  repoHashesBefore = repoConfigHashes();
  await assertLoopbackPortsFree();
  ops.assertDockerAvailable();
  // As docs/deployment.md tells an operator: the account that runs backup and
  // restore owns the env file, and workerd reads it through group 65532.
  ops.setFileOwner(envFile, OPERATOR_ENV_OWNER, { helperImage: CADDY_IMAGE });
  assertEnvFileOwnership("the installed env file");
  note(`Compose project: ${projectName}`);
  note(`Backup destination: ${backupDir}`);
  note(`Env file: ${envFile}`);

  step("Building pinned production image and starting the production stack");
  if (SKIP_BUILD) {
    assert(ops.imageInfo(IMAGE) !== null, `BACKUP_TEST_SKIP_BUILD=1 but ${IMAGE} does not exist locally`);
    note(`reusing existing ${IMAGE} (BACKUP_TEST_SKIP_BUILD=1)`);
  } else {
    note(`building ${IMAGE} from docker/production.Dockerfile (use BACKUP_TEST_SKIP_BUILD=1 to reuse)`);
    const build = runDocker(["build", "-f", "docker/production.Dockerfile", "-t", IMAGE, "."], {
      timeoutMs: 900_000,
      allowFailure: true,
    });
    assert(
      build.status === 0,
      `production image build failed:\n${truncate(`${build.stdout}\n${build.stderr}`)}`,
    );
  }
  const image = ops.imageInfo(IMAGE);
  assert(image !== null && image.id !== null, `production image ${IMAGE} not found locally`);
  assert(
    image.labels?.["org.confab.workerd-version"] === "1.20261217.1",
    `production image workerd label is ${JSON.stringify(image.labels?.["org.confab.workerd-version"])}; expected 1.20261217.1`,
  );
  note(`pinned image ${IMAGE} = ${image.id} (workerd 1.20261217.1)`);
  // A clean host (a CI runner) has neither: BuildKit builds from a base image without storing it.
  for (const pinned of [WORKERD_IMAGE, CADDY_IMAGE]) {
    if (ops.imageInfo(pinned) === null) {
      note(`pulling ${pinned}`);
      const pulled = runDocker(["pull", pinned], { timeoutMs: 600_000, allowFailure: true });
      assert(pulled.status === 0, `docker pull ${pinned} failed:\n${truncate(`${pulled.stdout}\n${pulled.stderr}`)}`);
    }
    assert(ops.imageInfo(pinned) !== null, `pinned image ${pinned} is not present locally`);
  }

  const up = compose(["up", "-d", "--no-build"], { allowFailure: true, timeoutMs: 180_000 });
  assert(up.status === 0, `docker compose up failed:\n${truncate(`${up.stdout}\n${up.stderr}`)}`);
  await waitForPublicHealth(30_000);
  const initialContainer = workerdContainer();
  assert(initialContainer !== null && initialContainer.state.running, "workerd is not running after stack start");
  assert(initialContainer.state.imageId === image.id, "running workerd container does not use the built image");
  note(`production stack healthy through Caddy at http://${LOCAL_HOST}/api/health`);

  step("Seeding Workspace, second Member, Messages, Thread Reply, Attachment, read state, Reaction, and Mention through the public boundary");
  seeded = await seedState();

  let retention = null;
  if (everyPhase || part === RETENTION_PART) {
    step("Running injected-date backups: 7 nightly / 4 weekly retention + copy-failure injection");
    retention = await runRetentionPhase();
  }
  if (everyPhase || part === DESTINATION_PART) {
    step("Uploading a backup to a local-path destination and recording status.json");
    await runDestinationPhase();
  }
  if (!everyPhase && part !== RETENTION_PART && part !== DESTINATION_PART) {
    step("Taking the one snapshot that the selected phases restore, and uploading it to a local-path destination");
    prepareSnapshotForSelectedPhases();
  }

  step("Wiping live data and restoring from the latest nightly snapshot");
  const restored = await runRestoreSuccessPhase();

  for (const { title, phases } of PHASE_GROUPS) {
    const selected = phases.filter((phase) => everyPhase || phase.part === part || ONLY.includes(phase.name));
    if (selected.length === 0) {
      continue;
    }
    step(title);
    for (const { name, run: runPhase } of selected) {
      if (!everyPhase) {
        note(`phase ${name}`);
      }
      await runPhase(restored);
    }
  }

  if (part !== null) {
    step(`Part ${PART} of the operational backup/restore test passed`);
  } else if (everyPhase) {
    step("Operational backup/restore test passed");
  } else {
    step(`Selected phases passed: ${ONLY.join(", ")}. The others did not run`);
  }
  if (retention !== null) {
    note(`retained snapshot data total: ${retention.totalBytes} bytes across ${EXPECTED_KEPT_NIGHTLY.length + EXPECTED_KEPT_WEEKLY.length} snapshots`);
  }
  for (const summary of checkSummaries) {
    note(`✓ ${summary}`);
  }
}

let exitCode = 0;
const startedAt = Date.now();
try {
  await run();
  process.stdout.write(`\nPASS: operational backup/restore test completed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`);
} catch (error) {
  exitCode = 1;
  process.stderr.write(`\nFAIL during "${currentStep}": ${ops.formatError(error)}\n`);
  if (process.env.BACKUP_TEST_DEBUG === "1" && error instanceof Error && error.stack) {
    process.stderr.write(`${error.stack}\n`);
  }
  captureFailureLogs();
} finally {
  try {
    await cleanup();
  } catch (cleanupError) {
    exitCode = 1;
    process.stderr.write(`FAIL: cleanup failed: ${ops.formatError(cleanupError)}\n`);
  }
}
process.exitCode = exitCode;
