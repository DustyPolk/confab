/**
 * One benchmark run of the Workspace DO realtime fanout, bundled and executed
 * by `send-fanout.mjs`. Seeds a deterministic Workspace into `node:sqlite`,
 * connects every Member through fake hibernatable sockets, then times the DO
 * work for root sends, Replies, edits, deletes, and Reactions plus sidebar
 * reads, counting SQL statements and recording every delivered frame.
 *
 * Only APIs that exist on both sides of a before/after comparison are used,
 * so the same entry runs against any checkout passed to the runner.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import * as botReading from "../../src/worker/domain/bot-reading";
import { listConversations } from "../../src/worker/domain/conversations";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { deleteMessage, editMessage, sendMessage } from "../../src/worker/domain/messages";
import { addReaction } from "../../src/worker/domain/reactions";
import { readConversationReadState } from "../../src/worker/domain/read-state";
import { sendReply } from "../../src/worker/domain/threads";
import { MIGRATIONS } from "../../src/worker/migrations";
import {
  publishMessageCreated,
  publishMessageDeleted,
  publishMessageEdited,
  publishMessageRefreshed,
  publishReadStateUpdated,
  publishReplyCreated,
} from "../../src/worker/realtime/hub";

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index]!.replace(/^--/, ""), process.argv[index + 1] ?? "");
}

// Connected Members, all in #general. `--users` raises it to show how a
// publish's cost grows with the number of connected sockets.
const USERS = Number(args.get("users") ?? 200);
const CHANNELS = 45;
const DMS = 5;
const MESSAGES = 50_000;
const GENERAL_MESSAGES = 12_000;
const DM_MESSAGES = 400;
const REPLY_RATE = 0.1;
const TOMBSTONE_RATE = 0.015;
const MENTIONS = 3_000;
const REACTIONS = 5_000;
const TIMED_SENDS = 24;
const WARMUP_SENDS = 4;
const SIDEBAR_USERS = 40;
const NO_LIMIT = { maxAttempts: 1_000_000, windowSeconds: 60 } as const;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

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
const random = mulberry32(20261219);
const queryProfile = args.get("profile-queries") === "1" ? new Map<string, { calls: number; ms: number }>() : null;
const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
const iso = (ms: number) => new Date(ms).toISOString();
const pad = (value: number, width = 3) => String(value).padStart(width, "0");

// ---------------------------------------------------------------------------
// SQLite adapter with a statement counter (the DO caches prepared statements).
// ---------------------------------------------------------------------------
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON");
const statements = new Map<string, StatementSync>();
let statementCount = 0;
let capturePlans = false;
// --profile-queries 1: per-query SQLite time by operation, reported on stderr (adds timing overhead).
let activeLabel: string | null = null;
const fanoutPlans = new Map<string, string[]>();
const sql = {
  exec(query: string, ...bindings: unknown[]) {
    statementCount += 1;
    if (capturePlans && /COUNT\(/.test(query) && !fanoutPlans.has(query)) {
      fanoutPlans.set(
        query,
        (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(bindings as SQLInputValue[])) as Array<{ detail: string }>).map((row) => row.detail),
      );
    }
    let statement = statements.get(query);
    if (statement === undefined) {
      statement = db.prepare(query);
      statements.set(query, statement);
    }
    const started = queryProfile === null ? 0 : performance.now();
    const rows = statement.all(...(bindings as SQLInputValue[])) as Record<string, never>[];
    if (queryProfile !== null && activeLabel !== null) {
      const key = `${activeLabel} | ${query.replace(/\s+/g, " ").trim().slice(0, 140)}`;
      const entry = queryProfile.get(key) ?? { calls: 0, ms: 0 };
      entry.calls += 1;
      entry.ms += performance.now() - started;
      queryProfile.set(key, entry);
    }
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) {
          throw new Error(`Expected 1 row, got ${rows.length}`);
        }
        return rows[0]!;
      },
    };
  },
};

for (const migration of MIGRATIONS) {
  for (const statement of migration.statements) {
    db.exec(statement);
  }
}

// ---------------------------------------------------------------------------
// Deterministic seed.
// ---------------------------------------------------------------------------
const users = Array.from({ length: USERS }, (_, index) => `usr_${pad(index)}`);
const handleOf = (userId: string) => `u${userId.slice(4)}`;

db.exec("BEGIN");
db.prepare(
  "INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp_bench', 'Bench', ?, ?)",
).run(iso(T0), iso(T0));
const insertUser = db.prepare(
  "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'hash', ?, ?)",
);
const insertMembership = db.prepare(
  "INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp_bench', ?, 'active', ?, ?)",
);
const insertSession = db.prepare(
  "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
);
for (const [index, userId] of users.entries()) {
  insertUser.run(userId, `${handleOf(userId)}@bench.test`, handleOf(userId), `User ${pad(index)}`, iso(T0), iso(T0));
  insertMembership.run(userId, index === 0 ? "admin" : "member", iso(T0), iso(T0));
  insertSession.run(`ses_${pad(index)}`, userId, `hash_${pad(index)}`, iso(T0), iso(T0), "2099-01-01T00:00:00.000Z");
}

interface SeedConversation {
  id: string;
  kind: "channel" | "dm";
  members: string[];
  messageTarget: number;
  sequence: number;
  roots: Array<{ id: string; sequence: number }>;
}
const conversations: SeedConversation[] = [];
const insertConversation = db.prepare(
  "INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, ?, 0, ?)",
);
const insertChannel = db.prepare(
  "INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, ?, ?, ?, ?)",
);
const insertChannelMember = db.prepare(
  "INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)",
);
for (let index = 0; index < CHANNELS; index += 1) {
  const isGeneral = index === 0;
  const id = isGeneral ? "cnv_general" : `cnv_c${pad(index, 2)}`;
  const size = isGeneral ? USERS : 10 + Math.floor(random() * random() * (USERS - 10));
  const members = isGeneral ? [...users] : [...users].sort(() => random() - 0.5).slice(0, size).sort();
  insertConversation.run(id, "channel", iso(T0));
  insertChannel.run(id, isGeneral ? "general" : `channel-${pad(index, 2)}`, !isGeneral && index % 7 === 0 ? "private" : "public", isGeneral ? 1 : 0, iso(T0));
  for (const member of members) {
    insertChannelMember.run(id, member, iso(T0));
  }
  conversations.push({ id, kind: "channel", members, messageTarget: 0, sequence: 0, roots: [] });
}
const insertDm = db.prepare(
  "INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at) VALUES (?, ?, ?, ?)",
);
for (let index = 0; index < DMS; index += 1) {
  const id = `cnv_dm${pad(index, 2)}`;
  const low = users[index * 2 + 1]!;
  const high = users[index * 2 + 2]!;
  insertConversation.run(id, "dm", iso(T0));
  insertDm.run(id, low, high, iso(T0));
  conversations.push({ id, kind: "dm", members: [low, high], messageTarget: DM_MESSAGES, sequence: 0, roots: [] });
}
const general = conversations[0]!;
general.messageTarget = GENERAL_MESSAGES;
const otherChannels = conversations.slice(1, CHANNELS);
const remaining = MESSAGES - GENERAL_MESSAGES - DMS * DM_MESSAGES;
const weightTotal = otherChannels.reduce((sum, conversation) => sum + conversation.members.length, 0);
for (const conversation of otherChannels) {
  conversation.messageTarget = Math.floor((remaining * conversation.members.length) / weightTotal);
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
const bumpThreadVersion = db.prepare("UPDATE messages SET thread_version = thread_version + 1 WHERE id = ?");
interface SeedMessage {
  id: string;
  conversation: SeedConversation;
  rootId: string | null;
  sequence: number;
  createdAt: string;
  live: boolean;
}
const liveMessages: SeedMessage[] = [];
let messageCounter = 0;
let clock = T0;
const words = ["deploy", "review", "lunch", "standup", "release", "bug", "design", "metrics", "oncall", "roadmap"];
for (const conversation of conversations) {
  for (let count = 0; count < conversation.messageTarget; count += 1) {
    messageCounter += 1;
    clock += 1_000;
    conversation.sequence += 1;
    const id = `msg_${pad(messageCounter, 6)}`;
    const author = pick(conversation.members);
    const isReply = conversation.roots.length > 5 && random() < REPLY_RATE;
    const root = isReply ? conversation.roots[conversation.roots.length - 1 - Math.floor(random() * Math.min(40, conversation.roots.length))]! : null;
    const live = random() >= TOMBSTONE_RATE;
    const body = live ? `${pick(words)} ${pick(words)} ${pick(words)} #${messageCounter}` : "";
    const createdAt = iso(clock);
    insertMessage.run(id, conversation.id, author, conversation.sequence, body, `cm_${id}`, root?.id ?? null, createdAt, live ? null : createdAt);
    if (live) {
      insertFts.run(id, conversation.id, body);
      liveMessages.push({ id, conversation, rootId: root?.id ?? null, sequence: conversation.sequence, createdAt, live });
    }
    if (root === null) {
      conversation.roots.push({ id, sequence: conversation.sequence });
      insertParticipant.run(id, conversation.id, author, "root_author", conversation.sequence, createdAt, createdAt);
    } else {
      bumpThreadVersion.run(root.id);
      insertParticipant.run(root.id, conversation.id, author, "reply_author", conversation.sequence, createdAt, createdAt);
    }
  }
  db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?").run(conversation.sequence, conversation.id);
}

// A `--compare` checkout may predate Migration 21's Mention positions.
const mentionPositions = (db.prepare("PRAGMA table_info(message_mentions)").all() as Array<{ name: string }>).some(
  (column) => column.name === "sequence",
);
const insertMention = db.prepare(
  mentionPositions
    ? "INSERT OR IGNORE INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at, root_message_id, sequence) SELECT id, conversation_id, ?, ?, root_message_id, sequence FROM messages WHERE id = ? AND conversation_id = ?"
    : "INSERT OR IGNORE INTO message_mentions (mentioned_user_id, created_at, message_id, conversation_id) VALUES (?, ?, ?, ?)",
);
for (let count = 0; count < MENTIONS; count += 1) {
  const message = pick(liveMessages);
  const mentioned = pick(message.conversation.members);
  insertMention.run(mentioned, message.createdAt, message.id, message.conversation.id);
  insertParticipant.run(message.rootId ?? message.id, message.conversation.id, mentioned, "mention", Math.max(0, message.sequence - 1), message.createdAt, message.createdAt);
}

const insertReaction = db.prepare(
  "INSERT OR IGNORE INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)",
);
const emojis = ["👍", "🎉", "❤️", "😂", "👀"];
for (let count = 0; count < REACTIONS; count += 1) {
  const message = pick(liveMessages);
  insertReaction.run(message.id, message.conversation.id, pick(message.conversation.members), pick(emojis), message.createdAt);
  db.prepare("UPDATE messages SET reactions_version = reactions_version + 1 WHERE id = ?").run(message.id);
}

// Realistic unread backlog: most Members are caught up or close, some are a
// few hundred behind, and a few never opened the Conversation.
const insertReadPosition = db.prepare(
  "INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at) VALUES (?, ?, ?, ?)",
);
for (const conversation of conversations) {
  for (const member of conversation.members) {
    const roll = random();
    const backlog =
      roll < 0.5 ? 0 : roll < 0.8 ? Math.floor(random() * 50) : roll < 0.95 ? 50 + Math.floor(random() * 950) : conversation.sequence;
    insertReadPosition.run(conversation.id, member, Math.max(0, conversation.sequence - backlog), iso(clock));
  }
}
db.exec("COMMIT");
// The Workspace DO never runs ANALYZE, so by default the planner works without
// statistics here too; `--analyze 1` shows what statistics would change.
if (args.get("analyze") === "1") {
  db.exec("ANALYZE");
}

// ---------------------------------------------------------------------------
// Fake Durable Object state with hibernatable sockets (10% of Members hold two tabs).
// ---------------------------------------------------------------------------
interface FakeSocket {
  index: number;
  readyState: number;
  send(payload: string): void;
  close(): void;
}
let frames: Array<[number, string]> = [];
const sockets: FakeSocket[] = [];
const tagsBySocket = new Map<FakeSocket, string[]>();
// workerd keeps a tag-to-sockets index, so `getWebSockets(tag)` costs the
// sockets carrying that tag, not every socket.
const socketsByTag = new Map<string, FakeSocket[]>();
for (const [index, userId] of users.entries()) {
  const tabs = index % 10 === 0 ? 2 : 1;
  for (let tab = 0; tab < tabs; tab += 1) {
    const socket: FakeSocket = {
      index: sockets.length,
      readyState: 1,
      send(payload) {
        frames.push([this.index, payload]);
      },
      close() {},
    };
    sockets.push(socket);
    const tags = [`user:${userId}`, `session:ses_${pad(index)}`];
    tagsBySocket.set(socket, tags);
    for (const tag of tags) {
      socketsByTag.set(tag, [...(socketsByTag.get(tag) ?? []), socket]);
    }
  }
}
const state = {
  getWebSockets(tag?: string) {
    return tag === undefined ? sockets : (socketsByTag.get(tag) ?? []);
  },
  getTags(socket: FakeSocket) {
    return tagsBySocket.get(socket)!;
  },
  storage: {
    sql,
    transactionSync<T>(work: () => T): T {
      db.exec("BEGIN");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  },
} as unknown as DurableObjectState;

// ---------------------------------------------------------------------------
// Measurement helpers.
// ---------------------------------------------------------------------------
interface Sample {
  ms: number;
  statements: number;
}
const samples = new Map<string, Sample[]>();
const transcript: string[] = [];
const transcriptHash = createHash("sha256");
let failures = 0;

function measure<T>(label: string, work: () => T, record = true): T {
  const before = statementCount;
  activeLabel = record ? label : null;
  const started = performance.now();
  const result = work();
  const ms = performance.now() - started;
  activeLabel = null;
  if (record) {
    const list = samples.get(label) ?? [];
    list.push({ ms, statements: statementCount - before });
    samples.set(label, list);
  }
  return result;
}

function transaction<T>(work: () => T): T {
  return state.storage.transactionSync(work);
}

function publish(label: string, work: () => void, record = true): void {
  frames = [];
  measure(label, work, record);
  transcript.push(`## ${label} (${frames.length} frames)`);
  // Each socket's frame order is part of the contract; the order in which
  // different sockets are written to is not. The stable sort keeps the first.
  frames.sort((left, right) => left[0] - right[0]);
  for (const [socketIndex, payload] of frames) {
    transcript.push(`${socketIndex}\t${payload}`);
    transcriptHash.update(`${socketIndex}\t${payload}\n`);
  }
}

let sendCounter = 0;
function rootSend(conversation: SeedConversation, author: string, body: string, record: boolean) {
  sendCounter += 1;
  const id = `msg_bench_${pad(sendCounter, 4)}`;
  const result = measure(
    `send.tx ${conversation.id === "cnv_general" ? "general" : "channel"}`,
    () =>
      transaction(() =>
        sendMessage(sql, { actingUserId: author, conversationId: conversation.id, messageId: id, body, attachmentIds: [], clientMessageId: `cm_${id}` }, NO_LIMIT, T0 + 100_000_000 + sendCounter * 1_000),
      ),
    record,
  );
  if (result.status !== "created") {
    failures += 1;
    throw new Error(`send failed: ${result.status}`);
  }
  publish(`send.fanout ${conversation.id === "cnv_general" ? "general" : "channel"}`, () => publishMessageCreated(state, { message: result.message }), record);
  return result.message;
}

// ---------------------------------------------------------------------------
// Workload.
// ---------------------------------------------------------------------------
const midChannel = [...otherChannels].sort((left, right) => Math.abs(left.members.length - 60) - Math.abs(right.members.length - 60))[0]!;
for (let count = 0; count < WARMUP_SENDS; count += 1) {
  capturePlans = count === WARMUP_SENDS - 1;
  rootSend(general, users[count]!, `warmup ${count}`, false);
}
capturePlans = false;
const sent = [];
for (let count = 0; count < TIMED_SENDS; count += 1) {
  const author = users[(count * 37) % USERS]!;
  const body = count % 4 === 0 ? `hey @${handleOf(users[(count * 11 + 5) % USERS]!)} and @${handleOf(author)} see #${count}` : `timed send ${count}`;
  sent.push(rootSend(general, author, body, true));
}
for (let count = 0; count < 8; count += 1) {
  rootSend(midChannel, midChannel.members[count % midChannel.members.length]!, `mid ${count} @${handleOf(midChannel.members[(count + 3) % midChannel.members.length]!)}`, true);
}

// Read markers: one Member marks #general read, the most frequent write in the
// load test. The frame goes to that Member's own sockets only.
for (let count = 0; count < 16; count += 1) {
  const reader = users[(count * 29 + 4) % USERS]!;
  const readState = transaction(() => readConversationReadState(sql, general.id, reader));
  publish("read-state.fanout", () => publishReadStateUpdated(state, reader, { conversationReadState: readState, threadReadState: null }));
}

// DMs between existing participants: a two-Member audience.
for (let count = 0; count < 8; count += 1) {
  const dm = conversations[CHANNELS + (count % DMS)]!;
  const [sender, recipient] = count % 2 === 0 ? dm.members : [...dm.members].reverse();
  const id = `msg_dm_${pad(count, 4)}`;
  const result = transaction(() =>
    sendDirectMessage(sql, { actingUserId: sender!, recipientUserId: recipient!, recipientUserIds: [recipient!], conversationId: `cnv_unused_${count}`, messageId: id, body: `dm ${count}`, attachmentIds: [], clientMessageId: `cm_${id}` }, NO_LIMIT, T0 + 150_000_000 + count * 1_000),
  );
  if (result.status !== "created") {
    failures += 1;
    throw new Error(`dm failed: ${result.status}`);
  }
  publish("dm.fanout", () => publishMessageCreated(state, { message: result.message }));
}

// Replies, edits, deletes, and Reactions on the sent Messages.
const replies: Array<{ id: string; authorId: string }> = [];
for (let count = 0; count < 8; count += 1) {
  const root = sent[count]!;
  const author = users[(count * 53 + 7) % USERS]!;
  const replyId = `msg_reply_${pad(count, 4)}`;
  const reply = measure("reply.tx", () =>
    transaction(() =>
      sendReply(sql, { actingUserId: author, conversationId: root.conversationId, rootMessageId: root.id, messageId: replyId, body: `reply @${handleOf(users[(count * 13 + 1) % USERS]!)}`, attachmentIds: [], clientMessageId: `cm_${replyId}` }, NO_LIMIT, T0 + 200_000_000 + count * 1_000),
    ),
  );
  if (reply.status !== "created") {
    failures += 1;
    throw new Error(`reply failed: ${reply.status}`);
  }
  replies.push({ id: reply.message.id, authorId: author });
  publish("reply.fanout", () => publishReplyCreated(state, { message: reply.message, rootThread: reply.thread }));

  const edited = measure("edit.tx", () =>
    transaction(() => editMessage(sql, { actingUserId: root.author.id, messageId: root.id, body: `edited @${handleOf(users[(count * 17 + 2) % USERS]!)}` }, NO_LIMIT, T0 + 300_000_000 + count * 1_000)),
  );
  if (edited.status !== "edited") {
    failures += 1;
    throw new Error(`edit failed: ${edited.status}`);
  }
  publish("edit.fanout", () => publishMessageEdited(state, { message: edited.message, rootThread: edited.rootThread, mentionChanges: edited.mentionChanges }));

  const reacted = measure("reaction.tx", () =>
    transaction(() => addReaction(sql, { actingUserId: users[(count * 7 + 3) % USERS]!, messageId: root.id, emoji: pick(emojis) }, NO_LIMIT, T0 + 400_000_000 + count * 1_000)),
  );
  if (reacted.status !== "ok") {
    failures += 1;
    throw new Error(`reaction failed: ${reacted.status}`);
  }
  publish("reaction.fanout", () => publishMessageRefreshed(state, "reaction.updated", root.conversationId, root.id));
}
for (let count = 0; count < 6; count += 1) {
  const target = count % 2 === 0 ? { id: sent[count + 10]!.id, authorId: sent[count + 10]!.author.id } : replies[count]!;
  const deleted = measure("delete.tx", () =>
    transaction(() => deleteMessage(sql, { actingUserId: target.authorId, messageId: target.id }, T0 + 500_000_000 + count * 1_000)),
  );
  if (deleted.status !== "deleted") {
    failures += 1;
    throw new Error(`delete failed: ${deleted.status}`);
  }
  publish("delete.fanout", () =>
    publishMessageDeleted(state, {
      message: deleted.message,
      rootThread: deleted.rootThread,
      removedMentionUserIds: deleted.removedMentionUserIds,
      unpinnedPinCount: deleted.unpinnedPinCount,
    }),
  );
}

// Sidebar reads for a spread of Members.
for (let count = 0; count < SIDEBAR_USERS; count += 1) {
  const userId = users[(count * 41) % USERS]!;
  capturePlans = count === 0;
  const result = measure("listConversations", () => transaction(() => listConversations(sql, { actingUserId: userId })));
  if (result.status !== "ok") {
    failures += 1;
    throw new Error("listConversations failed");
  }
  capturePlans = false;
  transcript.push(`## listConversations ${userId}`);
  const serialized = JSON.stringify(result.conversations);
  transcript.push(serialized);
  transcriptHash.update(`${userId}\t${serialized}\n`);
}

// Bots that wait for Messages, last, so that they change nothing above.
const BOTS = 20;
const hasTable = (name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
const keyOf = (botId: string) => botId.padEnd(64, "0");
if (hasTable("bots")) {
  for (let count = 0; count < BOTS; count += 1) {
    const id = `bot_${pad(count)}`;
    const maker = midChannel.members[count % midChannel.members.length]!;
    insertUser.run(id, `${id}@bot.invalid`, `bot${pad(count)}`, `Bot ${pad(count)}`, iso(T0), iso(T0));
    insertMembership.run(id, "member", iso(T0), iso(T0));
    db.prepare("INSERT INTO bots (id, created_by, token_hash, created_at) VALUES (?, ?, ?, ?)").run(id, maker, keyOf(id), iso(T0));
    for (const channel of [general, midChannel]) {
      insertChannelMember.run(channel.id, id, iso(T0));
      db.prepare(
        "INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at) SELECT id, ?, last_sequence, ? FROM conversations WHERE id = ?",
      ).run(id, iso(T0), channel.id);
    }
  }
}
const botsRead = "readBotUpdates" in botReading;
for (const [reads, label, startsAt] of [
  ["mentions", `send+wake, ${BOTS} new bots`, T0 + 600_000_000],
  ["all", `send+wake, ${BOTS} bots reading all`, T0 + 700_000_000],
] as const) {
  if (botsRead) {
    db.prepare("UPDATE bots SET reads = ?").run(reads);
  }
  for (let count = 0; count < TIMED_SENDS; count += 1) {
    const id = `msg_bots_${reads}_${pad(count, 4)}`;
    const body = count % 4 === 0 ? `ask @bot${pad(count % BOTS)}` : `for everyone ${count}`;
    measure(label, () => {
      const result = transaction(() =>
        sendMessage(sql, { actingUserId: users[(count * 37) % USERS]!, conversationId: general.id, messageId: id, body, attachmentIds: [], clientMessageId: `cm_${id}` }, NO_LIMIT, startsAt + count * 1_000),
      );
      if (result.status !== "created") {
        throw new Error(`send with bots failed: ${result.status}`);
      }
      publishMessageCreated(state, { message: result.message });
      if (botsRead) {
        for (const botId of botReading.listBotReaders(sql, id)) {
          const updates = transaction(() => botReading.readBotUpdates(sql, keyOf(botId)));
          failures += updates.status === "ok" && updates.messages.length === 1 ? 0 : 1;
        }
      }
    });
    if (botsRead) {
      // Each bot confirms what it got before it waits again.
      db.exec(
        "UPDATE conversation_read_positions SET read_sequence = (SELECT last_sequence FROM conversations WHERE id = conversation_id) WHERE user_id LIKE 'bot\\_%' ESCAPE '\\'",
      );
    }
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}
const summary: Record<string, { n: number; medianMs: number; medianStatements: number; maxStatements: number }> = {};
for (const [label, list] of samples) {
  summary[label] = {
    n: list.length,
    medianMs: median(list.map((sample) => sample.ms)),
    medianStatements: median(list.map((sample) => sample.statements)),
    maxStatements: Math.max(...list.map((sample) => sample.statements)),
  };
}
if (args.get("transcript")) {
  writeFileSync(args.get("transcript")!, `${transcript.join("\n")}\n`);
}
const plans: Record<string, string[]> = {};
const planUser = users[42]!;
plans.unreadMessages = (
  db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) AS count FROM messages m WHERE m.conversation_id = ? AND m.root_message_id IS NULL AND m.deleted_at IS NULL AND m.author_id != ? AND m.sequence > ?`).all("cnv_general", planUser, 0) as Array<{ detail: string }>
).map((row) => row.detail);
plans.unreadMentions = (
  db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) AS count FROM message_mentions mm JOIN messages m ON m.id = mm.message_id WHERE mm.conversation_id = ? AND mm.mentioned_user_id = ? AND m.deleted_at IS NULL AND ((m.root_message_id IS NULL AND m.sequence > ?) OR (m.root_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM thread_participants tp WHERE tp.root_message_id = m.root_message_id AND tp.user_id = mm.mentioned_user_id AND m.sequence <= tp.read_sequence)))`).all("cnv_general", planUser, 0) as Array<{ detail: string }>
).map((row) => row.detail);
if (queryProfile !== null) {
  const rows = [...queryProfile].sort((left, right) => right[1].ms - left[1].ms).slice(0, 25);
  for (const [key, entry] of rows) {
    process.stderr.write(`${entry.ms.toFixed(2).padStart(9)} ms ${String(entry.calls).padStart(6)} calls  ${key}\n`);
  }
}
const compact = (query: string) => query.replace(/\s+/g, " ").trim();
for (const [query, plan] of fanoutPlans) {
  plans[compact(query).slice(0, 160)] = plan;
}
process.stdout.write(
  `${JSON.stringify({
    label: args.get("label") ?? "run",
    sockets: sockets.length,
    generalMembers: general.members.length,
    midChannelMembers: midChannel.members.length,
    messages: (db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n,
    mentions: (db.prepare("SELECT COUNT(*) AS n FROM message_mentions").get() as { n: number }).n,
    failures,
    transcriptSha256: transcriptHash.digest("hex"),
    summary,
    plans,
  })}\n`,
);
