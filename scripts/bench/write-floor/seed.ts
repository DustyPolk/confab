/**
 * Deterministic seed for the write-floor benchmark: one Workspace of
 * `MEMBERS` Members whose #general Conversation holds `size` Messages with
 * realistic Threads (8% of roots start a Thread; 20% of Messages are Replies
 * to one of the 10 newest Thread roots, skewed to the newest), Tombstones
 * (1.5%), Mentions (2%), Reactions (5%), Thread participants, and an unread
 * backlog. Rows go through the schema's own triggers, so the database obeys
 * the invariants the app enforces.
 *
 * Writes the manifest (Members and disjoint per-operation targets) into
 * `_bench_meta` so every host and every run reads the same targets.
 */
import type { DatabaseSync } from "node:sqlite";

import type { Migration } from "../../../src/worker/migrations";
import { GENERAL_ID, MEMBERS, TARGETS_PER_OPERATION, type Manifest } from "./workload";

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const REPLY_RATE = 0.2;
const THREAD_ROOT_RATE = 0.08;
const THREAD_WINDOW = 10;
const TOMBSTONE_RATE = 0.015;
const MENTION_RATE = 0.02;
const REACTION_RATE = 0.05;
const EMOJIS = ["👍", "🎉", "❤️", "😂", "👀"];
const WORDS = ["deploy", "review", "lunch", "standup", "release", "bug", "design", "metrics", "oncall", "roadmap"];

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const pad = (value: number, width = 2) => String(value).padStart(width, "0");

interface SeedRoot {
  id: string;
  sequence: number;
  author: number;
  live: boolean;
  mentioned: number | null;
  replies: Array<{ id: string; sequence: number; author: number; live: boolean; mentioned: number | null }>;
}

export function seedDatabase(db: DatabaseSync, size: number, migrations: readonly Migration[]): Manifest {
  const random = mulberry32(20261219 + size);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of migrations) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const schemaVersion = migrations.at(-1)!.version;
  const users = Array.from({ length: MEMBERS }, (_, index) => ({ id: `usr_${pad(index)}`, handle: `u${pad(index)}` }));

  db.exec("BEGIN");
  db.prepare("INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp_bench', 'Bench', ?, ?)").run(iso(T0), iso(T0));
  const insertUser = db.prepare(
    "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'hash', ?, ?)",
  );
  const insertMembership = db.prepare(
    "INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp_bench', ?, 'active', ?, ?)",
  );
  const insertSession = db.prepare(
    "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, '2099-01-01T00:00:00.000Z', NULL)",
  );
  for (const [index, user] of users.entries()) {
    insertUser.run(user.id, `${user.handle}@bench.test`, user.handle, `User ${pad(index)}`, iso(T0), iso(T0));
    insertMembership.run(user.id, index === 0 ? "admin" : "member", iso(T0), iso(T0));
    insertSession.run(`ses_${pad(index)}`, user.id, `hash_${pad(index)}`, iso(T0), iso(T0));
  }
  db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)").run(GENERAL_ID, iso(T0));
  db.prepare("INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, 'general', 'public', 1, ?)").run(GENERAL_ID, iso(T0));
  const insertMember = db.prepare("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)");
  for (const user of users) {
    insertMember.run(GENERAL_ID, user.id, iso(T0));
  }

  const insertMessage = db.prepare(
    `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at, edited_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  );
  const insertFts = db.prepare("INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES (?, ?, ?, '')");
  const insertParticipant = db.prepare(
    `INSERT OR IGNORE INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const bumpThread = db.prepare("UPDATE messages SET thread_version = thread_version + 1 WHERE id = ?");
  // Seeds are built with the baseline's schema, which may predate Migration
  // 21's Mention positions.
  const mentionPositions = (db.prepare("PRAGMA table_info(message_mentions)").all() as Array<{ name: string }>).some(
    (column) => column.name === "sequence",
  );
  const insertMention = db.prepare(
    mentionPositions
      ? `INSERT INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at, root_message_id, sequence)
         SELECT id, conversation_id, ?, ?, root_message_id, sequence FROM messages WHERE id = ? AND conversation_id = ?`
      : "INSERT INTO message_mentions (mentioned_user_id, created_at, message_id, conversation_id) VALUES (?, ?, ?, ?)",
  );
  const insertReaction = db.prepare(
    "INSERT OR IGNORE INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  const bumpReactions = db.prepare("UPDATE messages SET reactions_version = reactions_version + 1 WHERE id = ?");

  const roots: SeedRoot[] = [];
  // Replies go to a recent Thread root, skewed toward the newest, so most
  // Threads hold a few Replies and some hold dozens.
  const threadRoots: SeedRoot[] = [];
  for (let sequence = 1; sequence <= size; sequence += 1) {
    const id = `msg_${String(sequence).padStart(7, "0")}`;
    const createdAt = iso(T0 + sequence * 1_000);
    const author = Math.floor(random() * MEMBERS);
    const root =
      threadRoots.length > 0 && random() < REPLY_RATE
        ? threadRoots[threadRoots.length - 1 - Math.floor(random() ** 2 * Math.min(THREAD_WINDOW, threadRoots.length))]!
        : null;
    const live = random() >= TOMBSTONE_RATE;
    let mentioned = live && random() < MENTION_RATE ? Math.floor(random() * MEMBERS) : null;
    if (mentioned === author) {
      mentioned = null;
    }
    const words = `${pick(WORDS)} ${pick(WORDS)} ${pick(WORDS)} #${sequence}`;
    const body = !live ? "" : mentioned === null ? words : `@${users[mentioned]!.handle} ${words}`;
    insertMessage.run(id, GENERAL_ID, users[author]!.id, sequence, body, `seed_${sequence}`, root?.id ?? null, createdAt, live ? null : createdAt);
    if (live) {
      insertFts.run(id, GENERAL_ID, body);
    }
    if (root === null) {
      const seeded: SeedRoot = { id, sequence, author, live, mentioned, replies: [] };
      roots.push(seeded);
      if (live && random() < THREAD_ROOT_RATE) {
        threadRoots.push(seeded);
      }
      insertParticipant.run(id, GENERAL_ID, users[author]!.id, "root_author", sequence, createdAt, createdAt);
    } else {
      root.replies.push({ id, sequence, author, live, mentioned });
      bumpThread.run(root.id);
      insertParticipant.run(root.id, GENERAL_ID, users[author]!.id, "reply_author", sequence, createdAt, createdAt);
    }
    if (mentioned !== null) {
      insertMention.run(users[mentioned]!.id, createdAt, id, GENERAL_ID);
      insertParticipant.run(root?.id ?? id, GENERAL_ID, users[mentioned]!.id, "mention", sequence - 1, createdAt, createdAt);
    }
    if (live && random() < REACTION_RATE) {
      insertReaction.run(id, GENERAL_ID, users[Math.floor(random() * MEMBERS)]!.id, pick(EMOJIS), createdAt);
      bumpReactions.run(id);
    }
  }
  db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?").run(size, GENERAL_ID);
  const insertReadPosition = db.prepare(
    "INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at) VALUES (?, ?, ?, ?)",
  );
  const readPositions: number[] = [];
  for (const user of users) {
    const roll = random();
    const backlog = roll < 0.5 ? 0 : roll < 0.8 ? Math.floor(random() * 50) : roll < 0.95 ? 50 + Math.floor(random() * 950) : size;
    const position = Math.max(0, size - backlog);
    readPositions.push(position);
    insertReadPosition.run(GENERAL_ID, user.id, position, iso(T0 + size * 1_000));
  }

  // Disjoint targets, spread evenly over the whole history.
  const used = new Set<string>();
  const take = (candidates: SeedRoot[]): SeedRoot[] => {
    const free = candidates.filter((root) => !used.has(root.id));
    const step = Math.max(1, Math.floor(free.length / TARGETS_PER_OPERATION));
    const chosen: SeedRoot[] = [];
    for (let index = 0; index < free.length && chosen.length < TARGETS_PER_OPERATION; index += step) {
      chosen.push(free[index]!);
      used.add(free[index]!.id);
    }
    if (chosen.length < TARGETS_PER_OPERATION) {
      throw new Error(`seed of ${size} Messages has ${free.length} free of ${candidates.length} candidates, chose ${chosen.length} (step ${step})`);
    }
    return chosen;
  };
  const threaded = roots.filter(
    (root) => root.live && root.mentioned === null && root.replies.filter((reply) => reply.live).length >= 2,
  );
  const replyRoots = take(threaded);
  const reactRoots = take(threaded);
  const editRoots = take(threaded);
  const deleteRoots = take(threaded);
  const readThreadRoots = take(
    threaded.filter((root) => root.replies.some((reply) => reply.author !== root.author)),
  );
  const replyOwners = take(threaded);
  const unmentionRoots = take(roots.filter((root) => root.live && root.mentioned !== null));
  const behind = users.map((_, index) => index).filter((index) => readPositions[index]! < size);

  const manifest: Manifest = {
    size,
    schemaVersion,
    users: users.map((user) => user.id),
    handles: users.map((user) => user.handle),
    replyRoots: replyRoots.map((root) => root.id),
    reactRoots: reactRoots.map((root) => root.id),
    editRoots: editRoots.map((root) => ({ id: root.id, authorId: users[root.author]!.id })),
    deleteRoots: deleteRoots.map((root) => ({ id: root.id, authorId: users[root.author]!.id })),
    deleteReplies: replyOwners.map((root) => {
      const reply = root.replies.find((candidate) => candidate.live)!;
      return { id: reply.id, authorId: users[reply.author]!.id };
    }),
    unmentionMessages: unmentionRoots.map((root) => ({ id: root.id, authorId: users[root.author]!.id })),
    readThread: readThreadRoots.map((root) => ({ rootId: root.id, userId: users[root.author]!.id })),
    readConversationUsers: Array.from({ length: TARGETS_PER_OPERATION }, (_, index) => users[behind[index % behind.length]!]!.id),
  };
  db.exec("CREATE TABLE _bench_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.prepare("INSERT INTO _bench_meta (key, value) VALUES ('manifest', ?)").run(JSON.stringify(manifest));
  db.exec("COMMIT");
  return manifest;
}
