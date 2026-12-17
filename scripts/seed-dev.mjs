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
import zlib from "node:zlib";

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

// --- Minimal zero-dependency PNG generator (128x128 gradient + geometric portrait) ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function makeAvatarPng({ top, bottom, accent }, size = 128) {
  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);
  const cx = size / 2;
  const headCy = size * 0.39;
  const headR = size * 0.19;
  const bodyCy = size * 0.94;
  const bodyRx = size * 0.36;
  const bodyRy = size * 0.34;

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // filter: None
    for (let x = 0; x < size; x += 1) {
      const t = (x * 0.35 + y * 0.65) / size;
      let r = Math.round(top[0] + (bottom[0] - top[0]) * t);
      let g = Math.round(top[1] + (bottom[1] - top[1]) * t);
      let b = Math.round(top[2] + (bottom[2] - top[2]) * t);

      const dxHead = x - cx;
      const dyHead = y - headCy;
      const inHead = dxHead * dxHead + dyHead * dyHead <= headR * headR;

      const dxBody = (x - cx) / bodyRx;
      const dyBody = (y - bodyCy) / bodyRy;
      const inBody = dxBody * dxBody + dyBody * dyBody <= 1;

      if (inHead || inBody) {
        r = accent[0];
        g = accent[1];
        b = accent[2];
      }

      const px = rowOffset + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- Tiny single-origin HTTP cookie client ---

class DevClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.origin = new URL(this.baseUrl).origin;
    this.cookies = new Map();
  }

  storeCookies(response) {
    const headers =
      typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    for (const header of headers) {
      const pair = header.split(";")[0]?.trim() ?? "";
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        continue;
      }
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (/max-age=0/i.test(header) || value.length === 0) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(method, pathname, { json, body, headers = {} } = {}) {
    const reqHeaders = new Headers(headers);
    const cookie = this.cookieHeader();
    if (cookie.length > 0) {
      reqHeaders.set("cookie", cookie);
    }
    if (method !== "GET" && method !== "HEAD") {
      reqHeaders.set("origin", this.origin);
    }
    let payload = body;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      if (!reqHeaders.has("content-type")) {
        reqHeaders.set("content-type", "application/json");
      }
    }

    const response = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers: reqHeaders,
      body: payload,
    });
    this.storeCookies(response);
    const text = await response.text();
    let parsed = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: response.status, ok: response.ok, data: parsed };
  }
}

function assertOk(res, context) {
  if (!res.ok) {
    const msg =
      typeof res.data === "object" && res.data?.error?.message
        ? `${res.data.error.code}: ${res.data.error.message}`
        : JSON.stringify(res.data);
    throw new Error(`${context} failed (${res.status}): ${msg}`);
  }
  return res.data;
}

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
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

async function ensureSampleUser(appUrl, adminClient, existingByEmail, spec, samplePassword) {
  const existing = existingByEmail.get(spec.email.toLowerCase());
  const client = new DevClient(appUrl);

  if (existing) {
    const login = await client.request("POST", "/api/auth/login", {
      json: { email: spec.email, password: samplePassword },
    });
    if (login.ok) {
      return { client, session: login.data, created: false };
    }
    throw new Error(
      `Sample user ${spec.email} already exists, but signing in with SAMPLE_PASSWORD failed (${login.status}).`,
    );
  }

  const invite = assertOk(
    await adminClient.request("POST", "/api/admin/invites", {
      json: { email: spec.email },
    }),
    `create invite for ${spec.email}`,
  );
  const hashIndex = invite.inviteUrl.indexOf("#");
  if (hashIndex === -1) {
    throw new Error(`Invite URL for ${spec.email} did not include a token fragment.`);
  }
  const token = invite.inviteUrl.slice(hashIndex + 1);
  const accepted = assertOk(
    await client.request("POST", "/api/invites/accept", {
      json: {
        token,
        handle: spec.handle,
        displayName: spec.displayName,
        password: samplePassword,
      },
    }),
    `accept invite for @${spec.handle}`,
  );

  return { client, session: accepted, created: true };
}

async function ensureChannel(creatorClient, allChannels, { slug, visibility }) {
  const existing = allChannels.find((ch) => ch.slug === slug);
  if (existing) {
    return { channel: existing, created: false };
  }
  const res = await creatorClient.request("POST", "/api/channels", {
    json: { slug, visibility },
  });
  if (res.ok) {
    allChannels.push(res.data.channel);
    return { channel: res.data.channel, created: true };
  }
  if (res.status === 409) {
    // Channel already exists (for example a private channel not in GET /api/channels).
    const convs = assertOk(
      await creatorClient.request("GET", "/api/conversations"),
      "list conversations",
    );
    const match = convs.conversations.find((c) => c.channel?.slug === slug)?.channel;
    if (match) {
      allChannels.push(match);
      return { channel: match, created: false };
    }
  }
  assertOk(res, `create #${slug}`);
}

async function sendIdempotentMessage(client, conversationId, { body, key }) {
  const res = assertOk(
    await client.request("POST", `/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      json: { body, clientMessageId: key },
    }),
    `send message ${key}`,
  );
  return res.message;
}

async function sendIdempotentReply(client, conversationId, rootMessageId, { body, key }) {
  const res = assertOk(
    await client.request(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}/replies`,
      { json: { body, clientMessageId: key } },
    ),
    `send reply ${key}`,
  );
  return res.message;
}

async function sendIdempotentDm(client, recipientUserId, { body, key }) {
  const res = assertOk(
    await client.request("POST", `/api/dm/${encodeURIComponent(recipientUserId)}/messages`, {
      json: { body, clientMessageId: key },
    }),
    `send DM ${key}`,
  );
  return res;
}

async function addReaction(client, messageId, emoji) {
  assertOk(
    await client.request("POST", `/api/messages/${encodeURIComponent(messageId)}/reactions`, {
      json: { emoji },
    }),
    `react ${emoji} on ${messageId}`,
  );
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
  const probe = new DevClient(appUrl);
  const health = await probe.request("GET", "/api/health");
  if (!health.ok) {
    throw new Error(
      `App at ${appUrl} is not healthy (${health.status}). Is compose.dev.yaml running?`,
    );
  }
  const setupStatus = assertOk(await probe.request("GET", "/api/setup"), "check setup status");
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

  const adminClient = new DevClient(appUrl);
  const adminSession = assertOk(
    await adminClient.request("POST", "/api/auth/login", {
      json: { email: adminEmail, password: adminPassword },
    }),
    "Admin sign-in",
  );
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
  const memberList = assertOk(
    await adminClient.request("GET", "/api/admin/members"),
    "list admin members",
  );
  const existingByEmail = new Map(
    memberList.members.map((m) => [m.email.toLowerCase(), m]),
  );

  const users = {};
  for (const spec of SAMPLE_USERS) {
    const entry = await ensureSampleUser(
      appUrl,
      adminClient,
      existingByEmail,
      spec,
      samplePassword,
    );
    if (spec.avatarPalette !== null && entry.session.user.avatar.imageUrl === null) {
      const png = makeAvatarPng(spec.avatarPalette);
      const uploaded = assertOk(
        await entry.client.request("PUT", "/api/auth/me/avatar", {
          body: png,
          headers: { "content-type": "image/png" },
        }),
        `upload avatar for @${spec.handle}`,
      );
      entry.session = uploaded;
    }
    users[spec.handle] = entry;
    stdout.write(
      `  ${entry.created ? "+" : "="} @${spec.handle} (${spec.displayName})${spec.avatarPalette ? " [custom Avatar]" : " [initials Avatar]"}\n`,
    );
  }

  // 2. Ensure sample public & private Channels exist and add teammates.
  const publicDir = assertOk(
    await adminClient.request("GET", "/api/channels"),
    "list public channels",
  );
  const knownChannels = [...publicDir.channels];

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
    assertOk(
      await users[handle].client.request(
        "POST",
        `/api/channels/${encodeURIComponent(engineering.id)}/join`,
      ),
      `join #engineering as @${handle}`,
    );
  }
  for (const handle of ["devon", "maya", "sam"]) {
    assertOk(
      await users[handle].client.request(
        "POST",
        `/api/channels/${encodeURIComponent(design.id)}/join`,
      ),
      `join #design as @${handle}`,
    );
  }
  for (const handle of ["maya", "devon", "priya", "alex", "sam"]) {
    assertOk(
      await users[handle].client.request(
        "POST",
        `/api/channels/${encodeURIComponent(random.id)}/join`,
      ),
      `join #random as @${handle}`,
    );
  }
  for (const handle of ["maya", "sam"]) {
    const addRes = await adminClient.request(
      "POST",
      `/api/channels/${encodeURIComponent(launchPrep.id)}/members`,
      { json: { userId: users[handle].session.user.id } },
    );
    if (!addRes.ok && addRes.status !== 409) {
      assertOk(addRes, `add @${handle} to #launch-prep`);
    }
  }

  // 3. Seed realistic Messages, Threads, Mentions, and Reactions across Channels.
  const genWelcome = await sendIdempotentMessage(users.sam.client, generalId, {
    key: "seed-dev-v1-gen-1",
    body: `Morning team! Welcome to **${adminSession.workspace.name}** — quick reminder that weekly demos kick off at 2pm today. Drop your links in a thread below.`,
  });
  await sendIdempotentReply(users.maya.client, generalId, genWelcome.id, {
    key: "seed-dev-v1-gen-1-r1",
    body: "I'll demo the single-node `workerd` Durable Object setup and the new Avatar cropper!",
  });
  await sendIdempotentReply(users.devon.client, generalId, genWelcome.id, {
    key: "seed-dev-v1-gen-1-r2",
    body: `Count me in — walking through the light & dark aubergine tokens too. cc @${adminHandle}`,
  });
  await addReaction(users.maya.client, genWelcome.id, "🚀");
  await addReaction(users.devon.client, genWelcome.id, "👍");
  await addReaction(users.priya.client, genWelcome.id, "👍");

  const genCheckin = await sendIdempotentMessage(users.maya.client, generalId, {
    key: "seed-dev-v1-gen-2",
    body: `Hey @${adminHandle} — the new profile modal and uploaded Avatars are looking super crisp!`,
  });
  await addReaction(users.alex.client, genCheckin.id, "🔥");

  const engRoot = await sendIdempotentMessage(users.priya.client, engineering.id, {
    key: "seed-dev-v1-eng-1",
    body: [
      "Quick architecture note on our storage layout:",
      "",
      "- SQLite inside the singleton `Workspace` Durable Object owns sequences, read positions, and permissions",
      "- Local R2 (`FILES`) holds Attachment and Avatar bytes under opaque keys",
      "- WebSocket Hibernation handles server-push fanout with zero in-memory socket state",
    ].join("\n"),
  });
  await sendIdempotentReply(users.alex.client, engineering.id, engRoot.id, {
    key: "seed-dev-v1-eng-1-r1",
    body: "Confirmed nightly backups snapshot both DO SQLite and R2 cleanly in one quiesced pass.",
  });
  await sendIdempotentReply(users.maya.client, engineering.id, engRoot.id, {
    key: "seed-dev-v1-eng-1-r2",
    body: "And if we ever outgrow one node, every table is already partitioned by `conversation_id`.",
  });
  await addReaction(users.maya.client, engRoot.id, "✅");
  await addReaction(users.alex.client, engRoot.id, "👏");

  await sendIdempotentMessage(users.alex.client, engineering.id, {
    key: "seed-dev-v1-eng-2",
    body: "Heads up: `pnpm test:all` is completely green on the latest build.",
  });

  const designMsg = await sendIdempotentMessage(users.devon.client, design.id, {
    key: "seed-dev-v1-des-1",
    body: `Uploaded a custom Avatar to test the rounded-square framing across light and dark themes. Thoughts, @${adminHandle}?`,
  });
  await addReaction(users.sam.client, designMsg.id, "👀");

  const randomMsg = await sendIdempotentMessage(users.alex.client, random.id, {
    key: "seed-dev-v1-ran-1",
    body: "Unpopular opinion: dark mode aubergine > pure black every single time.",
  });
  await addReaction(users.devon.client, randomMsg.id, "💯");
  await addReaction(users.maya.client, randomMsg.id, "🔥");

  await sendIdempotentMessage(users.sam.client, launchPrep.id, {
    key: "seed-dev-v1-launch-1",
    body: `Private checklist for v1 launch:\n1. Verify production Caddy TLS\n2. Run \`pnpm smoke:production\`\n3. Invite the rest of the team, @${adminHandle}`,
  });

  // 4. Seed 2 1:1 DMs with the Admin so Direct Messages + unread badges populate.
  await sendIdempotentDm(users.maya.client, adminId, {
    key: "seed-dev-v1-dm-maya-1",
    body: "Hey! Just testing out 1:1 DMs — feel free to reply whenever you're around.",
  });
  await sendIdempotentDm(users.devon.client, adminId, {
    key: "seed-dev-v1-dm-devon-1",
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
