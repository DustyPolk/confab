#!/usr/bin/env node
/**
 * Seeds a local development Workspace with realistic sample teammates,
 * uploaded PNG Avatars, Channels, Messages, Threads, Reactions, Mentions,
 * and 1:1 DMs using the public HTTP API.
 *
 * Idempotent: re-running against an already-seeded Workspace reuses existing
 * sample Users, Channels, and Messages via deterministic clientMessageIds.
 *
 * Usage:
 *   node scripts/seed-dev.mjs
 *   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=secret node scripts/seed-dev.mjs
 *   APP_URL=http://localhost:5173 node scripts/seed-dev.mjs
 */
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";

import { StackClient, makeAvatarPng } from "./lib/stack-client.mjs";

const DEFAULT_APP_URL = "http://localhost:5173";
const DEFAULT_SAMPLE_PASSWORD = "dev-sample-password-123";

const SAMPLE_USERS = [
  {
    email: "maya@demo.local",
    handle: "maya",
    displayName: "Maya Lin",
    avatarPalette: { top: [91, 33, 182], bottom: [29, 155, 209], accent: [248, 250, 252] },
  },
  {
    email: "devon@demo.local",
    handle: "devon",
    displayName: "Devon Brooks",
    avatarPalette: { top: [15, 118, 110], bottom: [43, 172, 118], accent: [254, 249, 195] },
  },
  {
    email: "priya@demo.local",
    handle: "priya",
    displayName: "Priya Patel",
    avatarPalette: null, // keeps generated initials Avatar
  },
  {
    email: "alex@demo.local",
    handle: "alex",
    displayName: "Alex Rivera",
    avatarPalette: { top: [190, 18, 60], bottom: [234, 88, 12], accent: [255, 247, 237] },
  },
  {
    email: "sam@demo.local",
    handle: "sam",
    displayName: "Sam Chen",
    avatarPalette: null, // keeps generated initials Avatar
  },
];

async function promptLine(label, { hidden = false } = {}) {
  if (!hidden) {
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      return (await rl.question(label)).trim();
    } finally {
      rl.close();
    }
  }

  // Hidden terminal prompt for passwords when interactive TTY is available.
  if (!stdin.isTTY) {
    throw new Error(`Missing required environment variable for "${label.trim()}" in non-TTY mode.`);
  }
  stdout.write(label);
  return new Promise((resolve, reject) => {
    let value = "";
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
      stdout.write("\n");
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          cleanup();
          reject(new Error("Aborted by user."));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          resolve(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function isLocalhostUrl(rawUrl) {
  const { hostname } = new URL(rawUrl);
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

async function ensureSampleUser(adminClient, existingByEmail, spec, samplePassword) {
  const existing = existingByEmail.get(spec.email.toLowerCase());

  if (existing) {
    const client = adminClient.fork();
    const login = await client.post("/api/auth/login", {
      json: { email: spec.email, password: samplePassword },
    });
    if (login.ok) {
      return { client, session: login.json(), created: false };
    }
    throw new Error(
      `Sample user ${spec.email} already exists, but signing in with SAMPLE_PASSWORD failed (${login.status}).`,
    );
  }

  const { client, session } = await adminClient.inviteAndAccept({
    email: spec.email,
    handle: spec.handle,
    displayName: spec.displayName,
    password: samplePassword,
  });

  return { client, session, created: true };
}

async function ensureChannel(creatorClient, allChannels, { slug, visibility }) {
  const existing = allChannels.find((ch) => ch.slug === slug);
  if (existing) {
    return { channel: existing, created: false };
  }
  const res = await creatorClient.post("/api/channels", {
    json: { slug, visibility },
  });
  if (res.ok) {
    const channel = res.json().channel;
    allChannels.push(channel);
    return { channel, created: true };
  }
  if (res.status === 409) {
    // Channel already exists (for example a private channel not in GET /api/channels).
    const convs = await creatorClient.listConversations();
    const match = convs.find((c) => c.channel?.slug === slug)?.channel;
    if (match) {
      allChannels.push(match);
      return { channel: match, created: false };
    }
  }
  res.assertOk(`create #${slug}`);
}

async function main() {
  const allowRemote = process.argv.includes("--allow-remote");
  const appUrl = (process.env.APP_URL || DEFAULT_APP_URL).replace(/\/+$/, "");
  const samplePassword = process.env.SAMPLE_PASSWORD || DEFAULT_SAMPLE_PASSWORD;

  if (!allowRemote && !isLocalhostUrl(appUrl)) {
    throw new Error(
      `Refusing to seed non-localhost APP_URL (${appUrl}) without --allow-remote.`,
    );
  }

  // Verify the dev server is reachable and setup is complete.
  const probe = new StackClient(appUrl);
  const health = await probe.get("/api/health");
  if (!health.ok) {
    throw new Error(
      `App at ${appUrl} is not healthy (${health.status}). Is compose.dev.yaml running?`,
    );
  }
  const setupStatus = await probe.getSetupStatus();
  if (setupStatus.setupRequired) {
    throw new Error(
      `Workspace at ${appUrl} has not completed first-run setup yet. Complete setup in the browser first, then re-run this script.`,
    );
  }

  const adminEmail =
    process.env.ADMIN_EMAIL || (await promptLine("Admin email: "));
  const adminPassword =
    process.env.ADMIN_PASSWORD || (await promptLine("Admin password: ", { hidden: true }));

  if (!adminEmail || !adminPassword) {
    throw new Error("Both Admin email and Admin password are required.");
  }

  const adminClient = new StackClient(appUrl);
  const adminSession = await adminClient.signIn({ email: adminEmail, password: adminPassword });
  if (adminSession.membership.role !== "admin") {
    throw new Error(`@${adminSession.user.handle} is not an Admin and cannot create invites.`);
  }

  const adminHandle = adminSession.user.handle;
  const adminId = adminSession.user.id;
  const generalId = adminSession.generalChannel.id;

  stdout.write(
    `\nSeeding Workspace "${adminSession.workspace.name}" as @${adminHandle} (${appUrl})...\n`,
  );

  // 1. Create or sign in as sample teammates + upload PNG Avatars for 3 of them.
  const members = await adminClient.listAdminMembers();
  const existingByEmail = new Map(members.map((m) => [m.email.toLowerCase(), m]));

  const users = {};
  for (const spec of SAMPLE_USERS) {
    const entry = await ensureSampleUser(adminClient, existingByEmail, spec, samplePassword);
    if (spec.avatarPalette !== null && entry.session.user.avatar.imageUrl === null) {
      const png = makeAvatarPng(spec.avatarPalette);
      entry.session = await entry.client.uploadAvatar(png);
    }
    users[spec.handle] = entry;
    stdout.write(
      `  ${entry.created ? "+" : "="} @${spec.handle} (${spec.displayName})${spec.avatarPalette ? " [custom Avatar]" : " [initials Avatar]"}\n`,
    );
  }

  // 2. Ensure sample public & private Channels exist and add teammates.
  const knownChannels = [...(await adminClient.listChannels())];

  const { channel: engineering } = await ensureChannel(adminClient, knownChannels, {
    slug: "engineering",
    visibility: "public",
  });
  const { channel: design } = await ensureChannel(adminClient, knownChannels, {
    slug: "design",
    visibility: "public",
  });
  const { channel: random } = await ensureChannel(adminClient, knownChannels, {
    slug: "random",
    visibility: "public",
  });
  const { channel: launchPrep } = await ensureChannel(adminClient, knownChannels, {
    slug: "launch-prep",
    visibility: "private",
  });

  // Have teammates join public channels and add Maya + Sam to #launch-prep.
  for (const handle of ["maya", "priya", "alex", "devon"]) {
    await users[handle].client.joinChannel(engineering.id);
  }
  for (const handle of ["devon", "maya", "sam"]) {
    await users[handle].client.joinChannel(design.id);
  }
  for (const handle of ["maya", "devon", "priya", "alex", "sam"]) {
    await users[handle].client.joinChannel(random.id);
  }
  for (const handle of ["maya", "sam"]) {
    await adminClient.addChannelMember(launchPrep.id, users[handle].session.user.id, {
      allowAlreadyMember: true,
    });
  }

  // 3. Seed realistic Messages, Threads, Mentions, and Reactions across Channels.
  const genWelcome = await users.sam.client.sendMessage(generalId, {
    clientMessageId: "seed-dev-v1-gen-1",
    body: `Morning team! Welcome to **${adminSession.workspace.name}** — quick reminder that weekly demos kick off at 2pm today. Drop your links in a thread below.`,
  });
  await users.maya.client.sendReply(generalId, genWelcome.id, {
    clientMessageId: "seed-dev-v1-gen-1-r1",
    body: "I'll demo the single-node `workerd` Durable Object setup and the new Avatar cropper!",
  });
  await users.devon.client.sendReply(generalId, genWelcome.id, {
    clientMessageId: "seed-dev-v1-gen-1-r2",
    body: `Count me in — walking through the light & dark aubergine tokens too. cc @${adminHandle}`,
  });
  await users.maya.client.addReaction(genWelcome.id, "🚀");
  await users.devon.client.addReaction(genWelcome.id, "👍");
  await users.priya.client.addReaction(genWelcome.id, "👍");

  const genCheckin = await users.maya.client.sendMessage(generalId, {
    clientMessageId: "seed-dev-v1-gen-2",
    body: `Hey @${adminHandle} — the new profile modal and uploaded Avatars are looking super crisp!`,
  });
  await users.alex.client.addReaction(genCheckin.id, "🔥");

  const engRoot = await users.priya.client.sendMessage(engineering.id, {
    clientMessageId: "seed-dev-v1-eng-1",
    body: [
      "Quick architecture note on our storage layout:",
      "",
      "- SQLite inside the singleton `Workspace` Durable Object owns sequences, read positions, and permissions",
      "- Local R2 (`FILES`) holds Attachment and Avatar bytes under opaque keys",
      "- WebSocket Hibernation handles server-push fanout with zero in-memory socket state",
    ].join("\n"),
  });
  await users.alex.client.sendReply(engineering.id, engRoot.id, {
    clientMessageId: "seed-dev-v1-eng-1-r1",
    body: "Confirmed nightly backups snapshot both DO SQLite and R2 cleanly in one quiesced pass.",
  });
  await users.maya.client.sendReply(engineering.id, engRoot.id, {
    clientMessageId: "seed-dev-v1-eng-1-r2",
    body: "And if we ever outgrow one node, every table is already partitioned by `conversation_id`.",
  });
  await users.maya.client.addReaction(engRoot.id, "✅");
  await users.alex.client.addReaction(engRoot.id, "👏");

  await users.alex.client.sendMessage(engineering.id, {
    clientMessageId: "seed-dev-v1-eng-2",
    body: "Heads up: `pnpm test:all` is completely green on the latest build.",
  });

  const designMsg = await users.devon.client.sendMessage(design.id, {
    clientMessageId: "seed-dev-v1-des-1",
    body: `Uploaded a custom Avatar to test the rounded-square framing across light and dark themes. Thoughts, @${adminHandle}?`,
  });
  await users.sam.client.addReaction(designMsg.id, "👀");

  const randomMsg = await users.alex.client.sendMessage(random.id, {
    clientMessageId: "seed-dev-v1-ran-1",
    body: "Unpopular opinion: dark mode aubergine > pure black every single time.",
  });
  await users.devon.client.addReaction(randomMsg.id, "💯");
  await users.maya.client.addReaction(randomMsg.id, "🔥");

  await users.sam.client.sendMessage(launchPrep.id, {
    clientMessageId: "seed-dev-v1-launch-1",
    body: `Private checklist for v1 launch:\n1. Verify production Caddy TLS\n2. Run \`pnpm smoke:production\`\n3. Invite the rest of the team, @${adminHandle}`,
  });

  // 4. Seed 2 1:1 DMs with the Admin so Direct Messages + unread badges populate.
  await users.maya.client.sendDm(adminId, {
    clientMessageId: "seed-dev-v1-dm-maya-1",
    body: "Hey! Just testing out 1:1 DMs — feel free to reply whenever you're around.",
  });
  await users.devon.client.sendDm(adminId, {
    clientMessageId: "seed-dev-v1-dm-devon-1",
    body: "Dropped a note in `#design` whenever you want to take a look at the new profile modal!",
  });

  stdout.write("\nSeed complete! Sample accounts (password: " + samplePassword + "):\n");
  for (const spec of SAMPLE_USERS) {
    stdout.write(`  - ${spec.displayName.padEnd(14)} @${spec.handle.padEnd(7)} ${spec.email}\n`);
  }
  stdout.write(
    "\nChannels seeded: #general, #engineering, #design, #random, #launch-prep (private)\n",
  );
  stdout.write("Refresh your browser at " + appUrl + " to see everything live.\n");
}

main().catch((error) => {
  console.error(`\nSeed failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
