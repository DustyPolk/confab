import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { seedDatabase } from "../../scripts/bench/write-floor/seed";
import { createWorkload, OPERATIONS, type Manifest, type Publishers } from "../../scripts/bench/write-floor/workload";
import { releaseMentionThreadParticipants } from "../../src/worker/domain/mentions";
import { readThreadReadStates } from "../../src/worker/domain/read-state";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

/**
 * Thread lookups on write paths (a Thread's newest sequence, "authored in the
 * Thread", "another live Mention in the Thread", and the Thread read-position
 * caps) once matched `id = root OR root_message_id = root`, which no index
 * serves, so each walked the Conversation. These tests hold the indexed
 * replacements to the old definitions on random Conversations, and fail if any
 * write-path statement or trigger reads Messages by Conversation alone.
 */

const OLD_LATEST = `SELECT MAX(m.sequence) AS latest_sequence
  FROM messages m
 WHERE m.conversation_id = ? AND (m.id = ? OR m.root_message_id = ?)`;
const OLD_AUTHORED = `SELECT 1 AS present
  FROM messages
 WHERE conversation_id = ? AND (id = ? OR root_message_id = ?) AND author_id = ?
 LIMIT 1`;
const OLD_OTHER_MENTION = `SELECT 1 AS present
  FROM message_mentions mm
  JOIN messages m ON m.id = mm.message_id
 WHERE mm.mentioned_user_id = ? AND m.conversation_id = ? AND (m.id = ? OR m.root_message_id = ?) AND m.deleted_at IS NULL
 LIMIT 1`;
/** The last schema version whose Thread read caps used the OR lookup. */
const OR_CAP_SCHEMA_VERSION = 17;

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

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

function openAt(version: number): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= version)) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  return db;
}

function sqlFor(db: DatabaseSync): DomainSqlStorage {
  return {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as SQLInputValue[])) as T[];
      return { toArray: () => rows, one: () => rows[0]! };
    },
  };
}

/** A Mention row is written in the form the target schema takes (see `load`). */
type Step = { sql: string; params: SQLInputValue[]; mention?: true };

const MENTION_BEFORE_POSITIONS =
  "INSERT OR IGNORE INTO message_mentions (mentioned_user_id, created_at, message_id, conversation_id) VALUES (?, ?, ?, ?)";
const MENTION_WITH_POSITIONS = `INSERT OR IGNORE INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at, root_message_id, sequence)
  SELECT id, conversation_id, ?, ?, root_message_id, sequence FROM messages WHERE id = ? AND conversation_id = ?`;
/** The migration that stores each Mention's Thread root and sequence. */
const MENTION_POSITIONS_VERSION = 21;

/**
 * A random Workspace as a list of statements, so the same data can be loaded
 * into databases at different schema versions: an empty Conversation, Threads,
 * Replies to roots that were Tombstoned later, Tombstoned Replies, Mentions
 * (some left on Tombstones), and mention-only Thread participants.
 */
function randomWorkspace(seed: number) {
  const random = mulberry32(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const at = iso(T0);
  const steps: Step[] = [];
  const add = (sql: string, ...params: SQLInputValue[]) => steps.push({ sql, params });
  const users = Array.from({ length: 6 }, (_, index) => `usr_${index}`);
  const conversations = ["cnv_empty", "cnv_a", "cnv_b"];
  add("INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp', 'W', ?, ?)", at, at);
  for (const user of users) {
    add("INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'h', ?, ?)", user, `${user}@t.test`, `h${user.slice(4)}`, user, at, at);
    add("INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp', 'member', 'active', ?, ?)", user, at, at);
  }
  for (const [index, conversation] of conversations.entries()) {
    add("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)", conversation, at);
    add("INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, ?, 'public', ?, ?)", conversation, index === 0 ? "general" : `c${index}`, index === 0 ? 1 : 0, at);
    for (const user of users) {
      add("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)", conversation, user, at);
    }
  }
  const messages: Array<{ id: string; conversationId: string; rootId: string | null; sequence: number }> = [];
  let counter = 0;
  for (const conversation of ["cnv_a", "cnv_b"]) {
    const roots: string[] = [];
    const count = Math.floor(random() * 40);
    for (let sequence = 1; sequence <= count; sequence += 1) {
      counter += 1;
      const id = `msg_${counter}`;
      const rootId = roots.length > 0 && random() < 0.5 ? pick(roots) : null;
      add(
        `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, conversation, pick(users), sequence, `body ${counter}`, `cm_${counter}`, rootId, at,
      );
      messages.push({ id, conversationId: conversation, rootId, sequence });
      if (rootId === null) {
        roots.push(id);
      }
      if (random() < 0.3) {
        steps.push({ sql: MENTION_BEFORE_POSITIONS, params: [pick(users), at, id, conversation], mention: true });
      }
    }
    add("UPDATE conversations SET last_sequence = ? WHERE id = ?", count, conversation);
  }
  for (const message of messages) {
    if (random() < 0.2) {
      add("UPDATE messages SET deleted_at = ?, body = '' WHERE id = ?", at, message.id);
    }
  }
  const roots = messages.filter((message) => message.rootId === null);
  for (const root of roots) {
    for (const user of users) {
      if (random() < 0.4) {
        add(
          `INSERT OR IGNORE INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
           VALUES (?, ?, ?, 'mention', 0, ?, ?)`,
          root.id, root.conversationId, user, at, at,
        );
      }
    }
  }
  return { steps, users, conversations, messages };
}

/** Runs the work and takes back what it wrote, so that seeds can share a database. Migrating one takes longer than a seed. */
function undone(db: DatabaseSync, work: () => void): void {
  db.exec("SAVEPOINT undone");
  work();
  db.exec("ROLLBACK TO undone");
  db.exec("RELEASE undone");
}

function load(db: DatabaseSync, steps: readonly Step[]): void {
  const positions = (db.prepare("PRAGMA table_info(message_mentions)").all() as Array<{ name: string }>).some(
    (column) => column.name === "sequence",
  );
  for (const step of steps) {
    db.prepare(step.mention && positions ? MENTION_WITH_POSITIONS : step.sql).run(...step.params);
  }
}

const SEEDS = Array.from({ length: 40 }, (_, index) => 9_001 + index);

describe("indexed Thread lookups match the OR definitions", () => {
  it("reads every Thread's newest sequence exactly as before", () => {
    let compared = 0;
    const db = openAt(Infinity);
    const sql = sqlFor(db);
    for (const seed of SEEDS) undone(db, () => {
      const workspace = randomWorkspace(seed);
      load(db, workspace.steps);
      const candidates = [...workspace.messages.map((message) => message.id), "msg_missing"];
      for (const conversationId of workspace.conversations) {
        for (const rootId of candidates) {
          const old = db.prepare(OLD_LATEST).get(conversationId, rootId, rootId) as { latest_sequence: number | null };
          const state = readThreadReadStates(sql, conversationId, rootId, [workspace.users[0]!]).get(workspace.users[0]!)!;
          expect(state.latestSequence, `${seed} ${conversationId} ${rootId}`).toBe(Number(old.latest_sequence ?? 0));
          compared += 1;
        }
      }
    });
    expect(compared).toBeGreaterThan(4_000);
  });

  it("keeps or releases mention-only Thread participants exactly as before", () => {
    let kept = 0;
    let released = 0;
    let refused = 0;
    for (const seed of SEEDS) {
      const workspace = randomWorkspace(seed);
      // Mentions left on Tombstones only exist in databases written before
      // Mention positions, so load the Workspace there and migrate it.
      const db = openAt(MENTION_POSITIONS_VERSION - 1);
      load(db, workspace.steps);
      // The lookups also read the columns of `channel_mentions`.
      for (const migration of MIGRATIONS.filter(
        ({ version, name }) => version === MENTION_POSITIONS_VERSION || name === "channel_mentions",
      )) {
        for (const statement of migration.statements) db.exec(statement);
      }
      const sql = sqlFor(db);
      const participants = db
        .prepare("SELECT root_message_id, conversation_id, user_id FROM thread_participants WHERE source = 'mention'")
        .all() as Array<{ root_message_id: string; conversation_id: string; user_id: string }>;
      for (const participant of participants) {
        // The stored Conversation, and every other one (a lookup that must
        // find nothing), for the same participant row.
        for (const conversationId of workspace.conversations) {
          const rootId = participant.root_message_id;
          const userId = participant.user_id;
          const expectKept =
            db.prepare(OLD_AUTHORED).get(conversationId, rootId, rootId, userId) !== undefined ||
            db.prepare(OLD_OTHER_MENTION).get(userId, conversationId, rootId, rootId) !== undefined;
          db.exec("SAVEPOINT probe");
          let refusal: string | null = null;
          try {
            releaseMentionThreadParticipants(sql, { rootMessageId: rootId, conversationId, userIds: [userId] });
          } catch (error) {
            refusal = (error as Error).message;
          }
          const stillThere =
            db.prepare("SELECT 1 FROM thread_participants WHERE root_message_id = ? AND user_id = ?").get(rootId, userId) !== undefined;
          db.exec("ROLLBACK TO probe");
          db.exec("RELEASE probe");
          const label = `${seed} ${conversationId} ${rootId} ${userId}`;
          if (refusal !== null) {
            // Only a release named with another Conversation, which no write
            // path makes, reaches a participant who still has a live Reply
            // Mention in the Thread; the schema refuses to drop that row.
            expect(refusal, label).toMatch(/live Reply Mention/);
            expect(conversationId, label).not.toBe(participant.conversation_id);
            refused += 1;
            continue;
          }
          expect(stillThere, label).toBe(expectKept);
          if (expectKept) {
            kept += 1;
          } else {
            released += 1;
          }
        }
      }
    }
    expect(kept).toBeGreaterThan(200);
    expect(released).toBeGreaterThan(200);
    expect(refused).toBeGreaterThan(0);
  });

  it("caps Thread read positions on insert and update exactly as the OR triggers did", () => {
    let accepted = 0;
    let rejected = 0;
    const before = openAt(OR_CAP_SCHEMA_VERSION);
    const after = openAt(Infinity);
    for (const seed of SEEDS) undone(before, () => undone(after, () => {
      const workspace = randomWorkspace(seed);
      load(before, workspace.steps);
      load(after, workspace.steps);
      const random = mulberry32(seed * 7);
      const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
      const ids = [...workspace.messages.map((message) => message.id), "msg_missing"];
      const attempt = (db: DatabaseSync, sql: string, params: SQLInputValue[]) => {
        try {
          db.prepare(sql).run(...params);
          return "ok";
        } catch (error) {
          return (error as Error).message;
        }
      };
      for (let count = 0; count < 150; count += 1) {
        const rootId = pick(ids);
        const conversationId = pick(workspace.conversations);
        const userId = pick(workspace.users);
        const latest = Number(
          (before.prepare(OLD_LATEST).get(conversationId, rootId, rootId) as { latest_sequence: number | null }).latest_sequence ?? 0,
        );
        const readSequence = Math.max(0, latest - 1 + Math.floor(random() * 4));
        const [sql, params]: [string, SQLInputValue[]] =
          random() < 0.5
            ? [
                `INSERT INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
                 VALUES (?, ?, ?, 'mention', ?, ?, ?)`,
                [rootId, conversationId, userId, readSequence, iso(T0), iso(T0)],
              ]
            : ["UPDATE thread_participants SET read_sequence = ? WHERE root_message_id = ? AND user_id = ?", [readSequence, rootId, userId]];
        const outcome = attempt(before, sql, params);
        expect(attempt(after, sql, params), `${seed} ${sql} ${JSON.stringify(params)}`).toBe(outcome);
        if (outcome === "ok") {
          accepted += 1;
        } else if (/cannot exceed the newest Message/.test(outcome)) {
          rejected += 1;
        }
      }
      const dump = (db: DatabaseSync) =>
        db
          .prepare(
            "SELECT root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at FROM thread_participants ORDER BY root_message_id, user_id",
          )
          .all();
      expect(dump(after)).toEqual(dump(before));
    }));
    expect(accepted).toBeGreaterThan(500);
    expect(rejected).toBeGreaterThan(200);
  });
});

/** A plan line that reads Messages by Conversation alone walks the Conversation. */
// Loaded at run time only: the hub's types need Worker globals that the node
// typecheck does not have, and a non-literal specifier keeps tsc out of it.
const HUB_MODULE = "../../src/worker/realtime/hub";

const CONVERSATION_WALK =
  /USING (?:COVERING )?INDEX (?:sqlite_autoindex_messages_2|messages_timeline_covering_idx|messages_author_timeline_idx) \(conversation_id=\?(?: AND author_id=\?)?\)$|^SCAN (?:messages|m)(?: |$)/;

function planOf(db: DatabaseSync, query: string, params: readonly SQLInputValue[]): string[] {
  return (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as Array<{ detail: string }>).map((row) => row.detail);
}

describe("write paths never walk a Conversation", () => {
  it("plans every statement of every write and publish path on indexes narrower than the Conversation", async () => {
    const hub = (await import(HUB_MODULE)) as Publishers;
    const db = new DatabaseSync(":memory:");
    const manifest: Manifest = seedDatabase(db, 3_000, MIGRATIONS);
    const recorded = new Map<string, { operation: string; params: SQLInputValue[] }>();
    let operation = "";
    const workload = createWorkload(
      {
        exec(query, bindings) {
          if (!recorded.has(query)) {
            recorded.set(query, { operation, params: bindings as SQLInputValue[] });
          }
          return { rows: db.prepare(query).all(...(bindings as SQLInputValue[])) as Record<string, DomainSqlValue>[], rowsRead: null };
        },
      },
      (work) => {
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
      manifest,
      hub,
    );
    for (const name of OPERATIONS) {
      operation = name;
      workload.run(name, 0);
    }
    const walks: string[] = [];
    for (const [query, { operation: name, params }] of recorded) {
      if (!/^\s*(SELECT|WITH)/i.test(query)) {
        continue;
      }
      for (const line of planOf(db, query, params)) {
        if (CONVERSATION_WALK.test(line)) {
          walks.push(`${name}: ${line}\n  ${query.replace(/\s+/g, " ").slice(0, 200)}`);
        }
      }
    }
    expect(recorded.size).toBeGreaterThan(50);
    expect(walks).toEqual([]);
  });

  it("plans every trigger condition on indexes narrower than the Conversation", () => {
    const db = openAt(Infinity);
    const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
    const walks: string[] = [];
    let planned = 0;
    for (const trigger of triggers) {
      const when = /\bWHEN\b([\s\S]*?)\bBEGIN\b/i.exec(trigger.sql)?.[1];
      if (when === undefined || !/\bmessages\b/.test(when)) {
        continue;
      }
      const condition = when.replace(/\b(?:NEW|OLD)\.\w+/g, "?");
      const params = Array<null>((condition.match(/\?/g) ?? []).length).fill(null);
      planned += 1;
      for (const line of planOf(db, `SELECT ${condition}`, params)) {
        if (CONVERSATION_WALK.test(line)) {
          walks.push(`${trigger.name}: ${line}`);
        }
      }
    }
    expect(planned).toBeGreaterThan(5);
    expect(walks).toEqual([]);
  });
});
