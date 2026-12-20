// Seeds a realistic Workspace for the load test.
//
// Creating thousands of Members through invite links costs one PBKDF2-600k
// hash per Member and one more per sign-in, all on the single Durable Object
// thread. Instead the seed:
//   1. boots a fresh deployment and completes first-run setup through the real
//      HTTP API (so workerd's Durable Object creates the schema, runs every
//      migration, and creates the Workspace, the Admin, and #general);
//   2. stops workerd and opens the Durable Object's own SQLite file
//      (<data-dir>/confab-Workspace/<id>.sqlite, a plain WAL-mode SQLite
//      database) with node:sqlite;
//   3. inserts Members, sessions, Channels, DMs, Messages, Replies, Reactions,
//      Mentions, read positions and the search index in one transaction. The
//      schema's own triggers (membership, DM participant, live-message and
//      read-position checks) run on every row, so the result obeys the same
//      invariants the app enforces;
//   4. checkpoints the WAL so the next boot sees a clean file.
// Every seeded Member gets the Admin's password hash (they could sign in with
// the same password) and one session whose raw token is derived from the seed,
// stored as SHA-256 hex exactly like a real sign-in stores it.
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { startServer } from "./server.mjs";

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SETUP_PASSWORD = "correct-horse-battery-staple";
const WORDS = (
  "deploy review lunch standup release bug design metrics oncall roadmap customer incident " +
  "dashboard migration latency budget planning retro hiring docs api frontend backend infra"
).split(" ");
const EMOJIS = ["👍", "🎉", "❤️", "😂", "👀", "🚀"];

function idFrom(prefix, random) {
  const bytes = Buffer.alloc(12);
  for (let index = 0; index < 12; index += 1) {
    bytes[index] = Math.floor(random() * 256);
  }
  return `${prefix}_${bytes.toString("base64url")}`;
}

export function sessionTokenFor(seed, index) {
  return `sess_${createHash("sha256").update(`confab-load:${seed}:${index}`).digest("base64url")}`;
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sentence(random, words) {
  let out = "";
  for (let index = 0; index < words; index += 1) {
    out += `${index === 0 ? "" : " "}${WORDS[Math.floor(random() * WORDS.length)]}`;
  }
  return out;
}

async function bootAndCompleteSetup({ dataDir, workDir, env }) {
  let setupToken = null;
  const server = await startServer({
    dataDir,
    workDir,
    env,
    logFile: path.join(workDir, "seed-boot.log"),
    onStdoutLine: (line) => {
      setupToken ??= /"setupToken":"(setup_[A-Za-z0-9_-]+)"/.exec(line)?.[1] ?? null;
    },
  });
  // The setup line is printed once the DO starts; poke it and wait.
  const deadline = Date.now() + 15_000;
  while (setupToken === null) {
    if (Date.now() > deadline) {
      throw new Error("No first-run setup log line within 15 s");
    }
    await fetch(`${server.baseUrl}/api/setup`).then((response) => response.arrayBuffer());
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const response = await fetch(`${server.baseUrl}/api/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.baseUrl },
    body: JSON.stringify({
      setupToken,
      workspaceName: "Load Test",
      email: "admin@load.test",
      handle: "admin",
      displayName: "Admin",
      password: SETUP_PASSWORD,
    }),
  });
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`Setup failed: HTTP ${response.status} ${await response.text()}`);
  }
  await response.arrayBuffer();
  await server.stop();
}

/**
 * Seeds `members` Members (the Admin is member 0) and `messages` Messages.
 * Returns the manifest the generators use: tokens, Conversations, membership.
 */
export async function seedWorkspace({ dataDir, workDir, env, members, messages, seed }) {
  const started = performance.now();
  await bootAndCompleteSetup({ dataDir, workDir, env });
  const setupMs = performance.now() - started;

  const doDir = path.join(dataDir, "confab-Workspace");
  const file = readdirSync(doDir).find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  const db = new DatabaseSync(path.join(doDir, file));
  db.exec("PRAGMA foreign_keys = ON");
  const random = mulberry32(seed);
  const pick = (values) => values[Math.floor(random() * values.length)];
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();

  const workspaceId = db.prepare("SELECT id FROM workspace").get().id;
  const admin = db.prepare("SELECT id, password_hash FROM users").get();
  const generalId = db.prepare("SELECT conversation_id AS id FROM channels WHERE is_general = 1").get().id;

  const users = [{ id: admin.id, handle: "admin", token: sessionTokenFor(seed, 0) }];
  for (let index = 1; index < members; index += 1) {
    users.push({ id: idFrom("usr", random), handle: `user${index}`, token: sessionTokenFor(seed, index) });
  }

  db.exec("BEGIN");
  const insertUser = db.prepare(
    "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertMembership = db.prepare(
    "INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, ?, 'member', 'active', ?, ?)",
  );
  const insertSession = db.prepare(
    "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
  );
  const seededAt = iso(now - 90 * 86_400_000);
  const sessionExpiry = iso(now + 29 * 86_400_000);
  for (const [index, user] of users.entries()) {
    if (index > 0) {
      insertUser.run(user.id, `${user.handle}@load.test`, user.handle, `User ${index}`, admin.password_hash, seededAt, seededAt);
      insertMembership.run(user.id, workspaceId, seededAt, seededAt);
    }
    insertSession.run(idFrom("ses", random), user.id, sha256Hex(user.token), iso(now), iso(now), sessionExpiry);
  }

  // Conversations: #general (everyone), Channels of 5 to 50 Members skewed
  // small, 10% private, and ~1.5 DMs per Member.
  const conversations = [{ id: generalId, kind: "channel", slug: "general", members: users.map((_, index) => index) }];
  const insertConversation = db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, ?, 0, ?)");
  const insertChannel = db.prepare(
    "INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, ?, ?, 0, ?)",
  );
  const insertChannelMember = db.prepare("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)");
  for (let index = 1; index < members; index += 1) {
    insertChannelMember.run(generalId, users[index].id, seededAt);
  }
  const channelCount = Math.max(8, Math.round(members / 10));
  for (let index = 0; index < channelCount; index += 1) {
    const size = Math.min(members, 5 + Math.floor(45 * random() * random()));
    const chosen = new Set();
    while (chosen.size < size) {
      chosen.add(Math.floor(random() * members));
    }
    const id = idFrom("cnv", random);
    insertConversation.run(id, "channel", seededAt);
    insertChannel.run(id, `channel-${index}`, index % 10 === 9 ? "private" : "public", seededAt);
    for (const member of chosen) {
      insertChannelMember.run(id, users[member].id, seededAt);
    }
    conversations.push({ id, kind: "channel", slug: `channel-${index}`, members: [...chosen].sort((a, b) => a - b) });
  }
  const insertDm = db.prepare(
    "INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at) VALUES (?, ?, ?, ?)",
  );
  const dmPairs = new Set();
  const dmTarget = Math.round(members * 1.5);
  while (dmPairs.size < dmTarget && members > 1) {
    const a = Math.floor(random() * members);
    const b = Math.floor(random() * members);
    if (a === b) {
      continue;
    }
    const [low, high] = users[a].id < users[b].id ? [a, b] : [b, a];
    const key = `${low}:${high}`;
    if (dmPairs.has(key)) {
      continue;
    }
    dmPairs.add(key);
    const id = idFrom("cnv", random);
    insertConversation.run(id, "dm", seededAt);
    insertDm.run(id, users[low].id, users[high].id, seededAt);
    conversations.push({ id, kind: "dm", members: [low, high] });
  }

  // Message history: 10% #general, 15% DMs, 75% Channels weighted by size.
  // 10% Replies to one of the 40 newest roots, 1.5% Tombstones, 2% Mentions,
  // Reactions on 5% of Messages.
  const channels = conversations.slice(1).filter((conversation) => conversation.kind === "channel");
  const dms = conversations.filter((conversation) => conversation.kind === "dm");
  const channelWeight = channels.reduce((sum, conversation) => sum + conversation.members.length, 0);
  for (const conversation of conversations) {
    conversation.target = 0;
    conversation.sequence = 0;
    conversation.roots = [];
  }
  conversations[0].target = Math.round(messages * 0.1);
  for (const conversation of channels) {
    conversation.target = Math.round((messages * 0.75 * conversation.members.length) / channelWeight);
  }
  for (const conversation of dms) {
    conversation.target = Math.round((messages * 0.15) / Math.max(1, dms.length));
  }

  const insertMessage = db.prepare(
    `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at, edited_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  );
  const insertFts = db.prepare(
    "INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES (?, ?, ?, '')",
  );
  const insertParticipant = db.prepare(
    `INSERT OR IGNORE INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const bumpThread = db.prepare("UPDATE messages SET thread_version = thread_version + 1 WHERE id = ?");
  const insertMention = db.prepare(
    "INSERT INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at, root_message_id, sequence) SELECT id, conversation_id, ?, ?, root_message_id, sequence FROM messages WHERE id = ? AND conversation_id = ?",
  );
  const insertReaction = db.prepare(
    "INSERT OR IGNORE INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  const bumpReactions = db.prepare("UPDATE messages SET reactions_version = reactions_version + 1 WHERE id = ?");
  const span = 90 * 86_400_000;
  let written = 0;
  const total = conversations.reduce((sum, conversation) => sum + conversation.target, 0);
  for (const conversation of conversations) {
    for (let count = 0; count < conversation.target; count += 1) {
      written += 1;
      conversation.sequence += 1;
      const createdAt = iso(now - span + Math.floor((span * written) / (total + 1)));
      const id = idFrom("msg", random);
      const author = pick(conversation.members);
      const isReply = conversation.roots.length > 5 && random() < 0.1;
      const root = isReply
        ? conversation.roots[conversation.roots.length - 1 - Math.floor(random() * Math.min(40, conversation.roots.length))]
        : null;
      const live = random() >= 0.015;
      const mentioned = live && random() < 0.02 ? pick(conversation.members) : null;
      const body = !live
        ? ""
        : `${mentioned === null ? "" : `@${users[mentioned].handle} `}${sentence(random, 4 + Math.floor(random() * 20))}`;
      insertMessage.run(id, conversation.id, users[author].id, conversation.sequence, body, `seed-${written}`, root?.id ?? null, createdAt, live ? null : createdAt);
      if (live) {
        insertFts.run(id, conversation.id, body);
      }
      if (root === null) {
        conversation.roots.push({ id, sequence: conversation.sequence, live });
        insertParticipant.run(id, conversation.id, users[author].id, "root_author", conversation.sequence, createdAt, createdAt);
      } else {
        bumpThread.run(root.id);
        insertParticipant.run(root.id, conversation.id, users[author].id, "reply_author", conversation.sequence, createdAt, createdAt);
      }
      if (mentioned !== null) {
        insertMention.run(users[mentioned].id, createdAt, id, conversation.id);
        insertParticipant.run(root?.id ?? id, conversation.id, users[mentioned].id, "mention", Math.max(0, conversation.sequence - 1), createdAt, createdAt);
      }
      if (live && random() < 0.05) {
        insertReaction.run(id, conversation.id, users[pick(conversation.members)].id, pick(EMOJIS), createdAt);
        bumpReactions.run(id);
      }
    }
  }
  const setLastSequence = db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?");
  const insertReadPosition = db.prepare(
    "INSERT OR IGNORE INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at) VALUES (?, ?, ?, ?)",
  );
  for (const conversation of conversations) {
    setLastSequence.run(conversation.sequence, conversation.id);
    for (const member of conversation.members) {
      const roll = random();
      const backlog =
        roll < 0.5 ? 0 : roll < 0.8 ? Math.floor(random() * 50) : roll < 0.95 ? 50 + Math.floor(random() * 950) : conversation.sequence;
      insertReadPosition.run(conversation.id, users[member].id, Math.max(0, conversation.sequence - backlog), iso(now));
    }
  }
  db.exec("COMMIT");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const counts = {
    members: db.prepare("SELECT COUNT(*) AS n FROM memberships").get().n,
    channels: db.prepare("SELECT COUNT(*) AS n FROM channels").get().n,
    dms: db.prepare("SELECT COUNT(*) AS n FROM dm_conversations").get().n,
    messages: db.prepare("SELECT COUNT(*) AS n FROM messages").get().n,
    replies: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE root_message_id IS NOT NULL").get().n,
    reactions: db.prepare("SELECT COUNT(*) AS n FROM message_reactions").get().n,
    mentions: db.prepare("SELECT COUNT(*) AS n FROM message_mentions").get().n,
    dbBytes: db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get().n,
  };
  db.close();

  return {
    seed,
    counts,
    setupMs,
    seedMs: performance.now() - started,
    users,
    conversations: conversations.map((conversation) => ({
      id: conversation.id,
      kind: conversation.kind,
      members: conversation.members,
      lastSequence: conversation.sequence,
      // Live roots only: a Reply or Reaction to a Tombstone is rejected (409).
      recentRoots: conversation.roots.filter((root) => root.live).slice(-40).map((root) => root.id),
    })),
  };
}
