import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { formatSearchCursor, parseSearchCursor, parseSearchQuery, type SearchCursor } from "../../src/shared/search";
import { SEARCH_ROUTING, searchMessages, type SearchRouting } from "../../src/worker/domain/search";
import {
  indexMessageForSearch,
  removeMessageFromSearchIndex,
  updateMessageSearchIndex,
} from "../../src/worker/domain/search-index";
import { rebuildMessages } from "./search-rebuild-unit";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

/**
 * Differential check of the Migration 18 search index against the Migration 16
 * index and the page query that read it. Each seed builds one random Workspace
 * three times:
 * - `legacy`: schema 17, searched with the old page query kept below;
 * - `migrated`: the same schema 17 database after Migration 18;
 * - `written`: schema 18 from the start, with every index write going through
 *   indexMessageForSearch, updateMessageSearchIndex, and
 *   removeMessageFromSearchIndex in a shuffled order.
 * Every Member pages through every query at several page sizes, and the full
 * sequence of result IDs and cursors must match the legacy one exactly.
 */

const SEEDS = 6;
const USERS = ["usr_0", "usr_1", "usr_2", "usr_3", "usr_4"] as const;
// Two Conversation IDs differ only in case; the index tokens must not collide.
const CHANNELS = [
  ["cnv_General", "general", "public"],
  ["cnv_AbC-_9", "ops", "private"],
  ["cnv_abc-_9", "ops-lower", "public"],
  ["cnv_x", "random", "public"],
  ["cnv_Q_q", "secret", "private"],
] as const;
const WORDS = [
  "status", "statue", "stats", "roadmap", "road", "quarterly", "q3", "deploy", "déployé", "Ünïcode",
  "zebra", "a", "the", "naïve", "foo-bar", "x_y", "**bold**", "`code`", "<b>tag</b>", "email@test.com",
];
const FILENAMES = ["report-1.pdf", "Roadmap Q3.xlsx", "status.png", "déployé.txt"];
const QUERIES = [
  "status", "stat", "st", "s", "a", "road map", '"status update"', '"road"', "roadmap quarterly", "déployé",
  "deploye", "naive", "NAÏVE", "foo-bar", "x_y", "report", "pdf", "q3", "bold", "tag", "email",
  "from:@usr0", "from:@usr1 status", "from:@usr2 has:attachment", "in:#general", "in:#ops status", "in:#ops-lower", "has:attachment",
  "has:attachment report", "from:@nobody", "in:#nope", "in:#general in:#ops", "in:#secret road",
  // Query syntax and attempts to reach the Conversation column.
  "conversation", "c636e", "c636E765F", "conversation:c636e765f", "{conversation}:c636e", "NEAR(status road)",
  "status OR road", "NOT status", '"unbalanced', "*", "body:status", "status*", "^status", "(status)",
  "status AND", "c636E765F47656E6572616C",
];
const LIMITS = [1, 3, 50];
const RATE = { maxAttempts: 1_000_000_000, windowSeconds: 60 };
const BASE_MS = Date.UTC(2026, 11, 18, 9, 0, 0);

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function wrap(db: DatabaseSync): DomainSqlStorage {
  const statements = new Map<string, StatementSync>();
  return {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      let statement = statements.get(query);
      if (statement === undefined) {
        statement = db.prepare(query);
        statements.set(query, statement);
      }
      const params = bindings as SQLInputValue[];
      const rows = (statement.columns().length > 0 ? statement.all(...params) : (statement.run(...params), [])) as T[];
      return { toArray: () => rows, one: () => rows[0]! };
    },
  };
}

interface SeedMessage {
  readonly id: string;
  readonly conversationId: string;
  readonly authorId: string;
  readonly sequence: number;
  readonly rootId: string | null;
  readonly createdAt: string;
  readonly originalBody: string;
  readonly finalBody: string;
  readonly edited: boolean;
  readonly deleted: boolean;
  readonly filenames: readonly string[];
}

interface Seed {
  readonly members: ReadonlyMap<string, readonly string[]>;
  readonly dms: ReadonlyArray<readonly [string, string, string]>;
  readonly messages: readonly SeedMessage[];
}

function makeSeed(seed: number): Seed {
  const r = rng(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
  const members = new Map<string, string[]>();
  for (const [id] of CHANNELS) {
    members.set(id, USERS.filter((_, index) => id === "cnv_General" || index === 0 || r() < 0.5));
  }
  const dms: Array<readonly [string, string, string]> = [];
  for (let a = 0; a < USERS.length; a += 1) {
    for (let b = a + 1; b < USERS.length; b += 1) {
      if (r() < 0.4) dms.push([`cnv_dm_${a}${b}${seed % 2 === 0 ? "Z" : "z"}`, USERS[a]!, USERS[b]!]);
    }
  }
  const conversations = [...CHANNELS.map(([id]) => id), ...dms.map(([id]) => id)];
  const sequences = new Map<string, number>();
  const roots = new Map<string, string[]>();
  const messages: SeedMessage[] = [];
  const idChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (let index = 0; index < 70; index += 1) {
    const conversationId = pick(conversations);
    const sequence = (sequences.get(conversationId) ?? 0) + 1;
    sequences.set(conversationId, sequence);
    const id = `msg_${Array.from({ length: 6 }, () => pick(idChars.split(""))).join("")}${index}`;
    const conversationRoots = roots.get(conversationId) ?? [];
    const rootId = conversationRoots.length > 0 && r() < 0.3 ? pick(conversationRoots) : null;
    if (rootId === null) roots.set(conversationId, [...conversationRoots, id]);
    // Few distinct instants, so many Messages share a millisecond.
    const createdAt = new Date(BASE_MS + Math.floor(r() * 12) * 1_000 + (r() < 0.3 ? 1 : 0)).toISOString();
    const body = () => Array.from({ length: 2 + Math.floor(r() * 5) }, () => pick(WORDS)).join(" ");
    const originalBody = body();
    const edited = r() < 0.2;
    const deleted = r() < 0.15;
    const author =
      conversationId.startsWith("cnv_dm_")
        ? dms.find(([dm]) => dm === conversationId)![1]
        : pick(members.get(conversationId)!);
    messages.push({
      id,
      conversationId,
      authorId: author,
      sequence,
      rootId,
      createdAt,
      originalBody,
      finalBody: deleted ? "" : edited ? body() : originalBody,
      edited,
      deleted,
      filenames: r() < 0.25 ? FILENAMES.filter(() => r() < 0.5) : [],
    });
  }
  return { members, dms, messages };
}

function seedWorkspace(db: DatabaseSync, seed: Seed): void {
  const at = new Date(BASE_MS).toISOString();
  db.exec(`INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp', 'W', '${at}', '${at}')`);
  for (const user of USERS) {
    db.exec(`INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
             VALUES ('${user}', '${user}@e.test', '${user.replace("_", "")}', '${user}', 'h', '${at}', '${at}')`);
    db.exec(`INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
             VALUES ('${user}', 'wsp', 'member', 'active', '${at}', '${at}')`);
  }
  for (const [id, slug, visibility] of CHANNELS) {
    db.exec(`INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES ('${id}', 'channel', 0, '${at}')`);
    db.exec(`INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
             VALUES ('${id}', '${slug}', '${visibility}', ${slug === "general" ? 1 : 0}, '${at}')`);
    for (const user of seed.members.get(id)!) {
      db.exec(`INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES ('${id}', '${user}', '${at}')`);
    }
  }
  for (const [id, low, high] of seed.dms) {
    db.exec(`INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES ('${id}', 'dm', 0, '${at}')`);
    db.exec(`INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at) VALUES ('${id}', '${low}', '${high}', '${at}')`);
  }
}

function insertMessage(db: DatabaseSync, message: SeedMessage, body: string): void {
  db.prepare(
    `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(message.id, message.conversationId, message.authorId, message.sequence, body, `c_${message.id}`, message.rootId, message.createdAt);
  db.prepare("UPDATE conversations SET last_sequence = MAX(last_sequence, ?) WHERE id = ?").run(message.sequence, message.conversationId);
  message.filenames.forEach((filename, position) => {
    db.prepare(
      `INSERT INTO attachments (id, uploader_id, object_key, filename, content_type, byte_size, status, conversation_id, message_id, position, created_at, expires_at, attached_at)
       VALUES (?, ?, ?, ?, 'application/octet-stream', 1, 'attached', ?, ?, ?, ?, ?, ?)`,
    ).run(`att_${message.id}_${position}`, message.authorId, `obj/${message.id}/${position}`, filename, message.conversationId, message.id, position, message.createdAt, message.createdAt, message.createdAt);
  });
}

/** Schema 17 with Messages and the Migration 16 index as the old write path left them. */
function buildLegacy(seed: Seed): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= 17)) {
    for (const statement of migration.statements) db.exec(statement);
  }
  seedWorkspace(db, seed);
  const roots = seed.messages.filter((message) => message.rootId === null);
  const replies = seed.messages.filter((message) => message.rootId !== null);
  for (const message of [...roots, ...replies]) {
    insertMessage(db, message, message.finalBody);
    if (message.deleted) {
      db.prepare("UPDATE messages SET deleted_at = ? WHERE id = ?").run(message.createdAt, message.id);
      db.prepare("DELETE FROM attachments WHERE message_id = ?").run(message.id);
      continue;
    }
    if (message.edited) db.prepare("UPDATE messages SET edited_at = ? WHERE id = ?").run(message.createdAt, message.id);
    db.prepare(
      "INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES (?, ?, ?, ?)",
    ).run(message.id, message.conversationId, message.finalBody, message.filenames.join(" "));
  }
  return db;
}

/** Migration 18 and its index rebuild, in chunks of 37 so most chunks end mid-Conversation. */
function migrate(db: DatabaseSync): DatabaseSync {
  for (const migration of MIGRATIONS.filter((candidate) => candidate.version > 17)) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const sql = wrap(db);
  while (!rebuildMessages(sql, 37)) {
    // Each chunk is its own transaction in the Workspace.
  }
  return db;
}

/** Schema 18 from the start; index writes go through the domain helpers in a shuffled order. */
function buildWritten(seed: Seed, seedNumber: number): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) for (const statement of migration.statements) db.exec(statement);
  seedWorkspace(db, seed);
  const sql = wrap(db);
  const r = rng(seedNumber * 7919);
  const roots = seed.messages.filter((message) => message.rootId === null).sort(() => r() - 0.5);
  const replies = seed.messages.filter((message) => message.rootId !== null).sort(() => r() - 0.5);
  for (const message of [...roots, ...replies]) {
    insertMessage(db, message, message.originalBody);
    indexMessageForSearch(sql, {
      messageId: message.id,
      conversationId: message.conversationId,
      body: message.originalBody,
      hasAttachments: message.filenames.length > 0,
    });
  }
  for (const message of seed.messages) {
    if (message.deleted) {
      db.prepare("UPDATE messages SET body = '', deleted_at = ? WHERE id = ?").run(message.createdAt, message.id);
      db.prepare("DELETE FROM attachments WHERE message_id = ?").run(message.id);
      removeMessageFromSearchIndex(sql, message.id);
    } else if (message.edited) {
      db.prepare("UPDATE messages SET body = ?, edited_at = ? WHERE id = ?").run(message.finalBody, message.createdAt, message.id);
      updateMessageSearchIndex(sql, { messageId: message.id, conversationId: message.conversationId, body: message.finalBody });
    }
  }
  return db;
}

interface Page {
  readonly ids: readonly string[];
  readonly nextCursor: string | null;
}

/**
 * The page query Search ran against the Migration 16 index (commit 9323076),
 * kept here only to compare against.
 */
function legacySearchPage(db: DatabaseSync, actingUserId: string, q: string, before: SearchCursor | null, limit: number): Page {
  const parsed = parseSearchQuery(q);
  if (!parsed.ok) throw new Error(parsed.message);
  const { filters, ftsQuery } = parsed.value;
  if (filters.conflicting) return { ids: [], nextCursor: null };
  let authorId: string | null = null;
  if (filters.fromHandle !== null) {
    const row = db.prepare("SELECT id FROM users WHERE handle = ? LIMIT 1").get(filters.fromHandle) as { id: string } | undefined;
    if (row === undefined) return { ids: [], nextCursor: null };
    authorId = row.id;
  }
  const params: SQLInputValue[] = [];
  const fromClause =
    ftsQuery !== null
      ? `FROM message_search_fts
         JOIN messages m ON m.id = message_search_fts.message_id
         JOIN conversations c ON c.id = m.conversation_id`
      : `FROM messages m
         JOIN conversations c ON c.id = m.conversation_id`;
  const readableConversations = `(
    SELECT jc.conversation_id
      FROM channel_members jc
      JOIN channels jch ON jch.conversation_id = jc.conversation_id
     WHERE jc.user_id = ?
    UNION ALL
    SELECT conversation_id FROM dm_conversations WHERE user_low_id = ? OR user_high_id = ?)`;
  const readableParams = [actingUserId, actingUserId, actingUserId];
  const whereClauses: string[] = [];
  if (ftsQuery !== null) {
    whereClauses.push("message_search_fts MATCH ?");
    params.push(ftsQuery);
    whereClauses.push(`message_search_fts.conversation_id IN ${readableConversations}`);
    params.push(...readableParams);
  }
  whereClauses.push(`m.conversation_id IN ${readableConversations}`);
  params.push(...readableParams);
  whereClauses.push("m.deleted_at IS NULL");
  if (filters.channelSlug !== null) {
    whereClauses.push("ch.slug = ?");
    params.push(filters.channelSlug);
  }
  if (authorId !== null) {
    whereClauses.push("m.author_id = ?");
    params.push(authorId);
  }
  if (filters.hasAttachment) {
    whereClauses.push("EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.status = 'attached')");
  }
  if (before !== null) {
    whereClauses.push("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))");
    params.push(before.createdAt, before.createdAt, before.messageId);
  }
  params.push(limit + 1);
  const rows = db
    .prepare(
      `SELECT m.id AS message_id, m.created_at AS created_at
       ${fromClause}
       LEFT JOIN channels ch ON ch.conversation_id = c.id
       LEFT JOIN dm_conversations d ON d.conversation_id = c.id
       WHERE ${whereClauses.join(" AND ")}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ?`,
    )
    .all(...params) as Array<{ message_id: string; created_at: string }>;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    ids: page.map((row) => row.message_id),
    nextCursor: hasMore && last !== undefined ? formatSearchCursor({ createdAt: last.created_at, messageId: last.message_id }) : null,
  };
}

/**
 * Every way Search can reach a page. Text: the production routing (which
 * names these few Conversations), always or never naming them, and naming
 * them only after an unnamed probe of one match per Conversation, which rarely
 * fills a page here. No text: filters read through their own index, the
 * index walk alone, a one-entry walk that falls back to the Messages query,
 * and walks of 2, 4, 8, 16, and 2 entries, which often fill the page in a
 * later step.
 */
const ROUTINGS: ReadonlyArray<readonly [string, SearchRouting]> = [
  ["production", SEARCH_ROUTING],
  ["always named", { ...SEARCH_ROUTING, alwaysNameUpTo: 1_000_000, neverNameAbove: 1_000_000 }],
  ["never named", { ...SEARCH_ROUTING, alwaysNameUpTo: 0, neverNameAbove: 0 }],
  ["probe, then named", { ...SEARCH_ROUTING, alwaysNameUpTo: 0, neverNameAbove: 1_000_000, probeMatchesPerConversation: 1 }],
  ["filters by their index", { ...SEARCH_ROUTING, sparseFilterBelow: 1_000_000 }],
  ["filters by index walk", { ...SEARCH_ROUTING, sparseFilterBelow: 0, filterProbeEntries: 1_000_000 }],
  ["filter walk, then Messages", { ...SEARCH_ROUTING, sparseFilterBelow: 0, filterProbeEntries: 1 }],
  ["filter walk in two steps", { ...SEARCH_ROUTING, sparseFilterBelow: 0, filterProbeEntries: 32 }],
];

function currentSearchPage(
  sql: DomainSqlStorage,
  actingUserId: string,
  q: string,
  before: SearchCursor | null,
  limit: number,
  routing: SearchRouting = SEARCH_ROUTING,
): Page {
  const parsed = parseSearchQuery(q);
  if (!parsed.ok) throw new Error(parsed.message);
  const result = searchMessages(sql, { actingUserId, parsed: parsed.value, before, limit }, RATE, BASE_MS + 60_000, routing);
  if (result.status !== "ok") throw new Error(`search returned ${result.status}`);
  return { ids: result.results.map((item) => item.messageId), nextCursor: result.nextCursor };
}

function paginate(read: (before: SearchCursor | null) => Page, maxPages = 200): Page[] {
  const pages: Page[] = [];
  let before: SearchCursor | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const result = read(before);
    pages.push(result);
    if (result.nextCursor === null) break;
    before = parseSearchCursor(result.nextCursor);
  }
  return pages;
}

describe("Migration 18 search index: differential check against the Migration 16 index", () => {
  it("returns identical paginated results for every Member, query, page size, and routing", () => {
    let compared = 0;
    let nonEmpty = 0;
    for (let seedNumber = 1; seedNumber <= SEEDS; seedNumber += 1) {
      const seed = makeSeed(seedNumber);
      const legacy = buildLegacy(seed);
      const migrated = migrate(buildLegacy(seed));
      const written = buildWritten(seed, seedNumber);
      const migratedSql = wrap(migrated);
      const writtenSql = wrap(written);
      try {
        for (const user of USERS) {
          for (const q of QUERIES) {
            for (const limit of LIMITS) {
              const expected = paginate((before) => legacySearchPage(legacy, user, q, before, limit));
              const label = `seed ${seedNumber} ${user} ${JSON.stringify(q)} limit ${limit}`;
              expect(paginate((before) => currentSearchPage(migratedSql, user, q, before, limit)), `migrated: ${label}`).toEqual(expected);
              for (const [name, routing] of ROUTINGS) {
                expect(
                  paginate((before) => currentSearchPage(writtenSql, user, q, before, limit, routing)),
                  `written, ${name}: ${label}`,
                ).toEqual(expected);
              }
              compared += 1;
              if (expected[0]!.ids.length > 0) nonEmpty += 1;
            }
          }
        }
      } finally {
        legacy.close();
        migrated.close();
        written.close();
      }
    }
    // The comparison is only meaningful if most queries return something.
    expect(nonEmpty).toBeGreaterThan(compared / 3);
  }, 300_000);
});

describe("Search routing by how many Conversations the caller can read", () => {
  it("returns the Migration 16 results on both sides of every production routing threshold", () => {
    // Searchers who can read exactly as many Conversations as each threshold
    // and one more: always named, unnamed probe then named, and never named
    // (4, 5, 256, and 257 in production). A private Channel
    // none of them joined holds 120,000 newer matches, more than any probe
    // reads, so every probe falls through to the next step.
    const sizes = [SEARCH_ROUTING.alwaysNameUpTo, SEARCH_ROUTING.alwaysNameUpTo + 1, SEARCH_ROUTING.neverNameAbove, SEARCH_ROUTING.neverNameAbove + 1];
    expect(SEARCH_ROUTING.probeMatchesPerConversation * SEARCH_ROUTING.neverNameAbove).toBeLessThan(120_000);
    const channelCount = Math.max(...sizes);
    const at = new Date(BASE_MS).toISOString();
    const build = (schema: number): DatabaseSync => {
      const db = new DatabaseSync(":memory:");
      for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= schema)) {
        for (const statement of migration.statements) db.exec(statement);
      }
      db.exec(`INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp', 'W', '${at}', '${at}')`);
      const users = ["usr_author", ...sizes.map((size) => `usr_reads${size}`)];
      for (const user of users) {
        db.prepare("INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'h', ?, ?)")
          .run(user, `${user}@e.test`, user.replace("_", ""), user, at, at);
        db.prepare("INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp', 'member', 'active', ?, ?)")
          .run(user, at, at);
      }
      db.exec("BEGIN");
      const conversation = db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)");
      const channel = db.prepare("INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, ?, ?, 0, ?)");
      const member = db.prepare("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)");
      for (let index = 0; index < channelCount; index += 1) {
        const id = `cnv_${String(index).padStart(5, "0")}`;
        conversation.run(id, at);
        channel.run(id, `ch${index}`, "public", at);
        for (const size of sizes) if (index < size) member.run(id, `usr_reads${size}`, at);
      }
      conversation.run("cnv_hidden", at);
      channel.run("cnv_hidden", "hidden", "private", at);
      const message = db.prepare(
        `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
         VALUES (?, ?, 'usr_author', ?, ?, ?, NULL, ?)`,
      );
      const index17 = db.prepare("INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names) VALUES (?, ?, ?, '')");
      const sql = wrap(db);
      const add = (id: string, conversationId: string, sequence: number, body: string, ms: number) => {
        message.run(id, conversationId, sequence, body, `c_${id}`, new Date(ms).toISOString());
        if (schema <= 17) index17.run(id, conversationId, body);
        else indexMessageForSearch(sql, { messageId: id, conversationId, body, hasAttachments: false });
      };
      // Readable matches, older than every hidden one; every third Channel's
      // pair shares a millisecond.
      for (let index = 0; index < channelCount; index += 1) {
        const id = `cnv_${String(index).padStart(5, "0")}`;
        add(`msg_r${index}a`, id, 1, index % 5 === 0 ? "status zebra" : "status", BASE_MS + index * 10);
        add(`msg_r${index}b`, id, 2, "status", BASE_MS + index * 10 + (index % 3 === 0 ? 0 : 1));
      }
      for (let index = 1; index <= 120_000; index += 1) {
        add(`msg_h${index}`, "cnv_hidden", index, "status zebra", BASE_MS + 1e8 + index);
      }
      db.exec("COMMIT");
      return db;
    };
    const legacy = build(17);
    const current = build(Infinity);
    const sql = wrap(current);
    try {
      for (const size of sizes) {
        for (const q of ["status", "zebra", "in:#ch3 status", "from:@usrauthor"]) {
          for (const limit of [7, 50]) {
            // Every page walks past the hidden matches, so three pages suffice.
            const expected = paginate((before) => legacySearchPage(legacy, `usr_reads${size}`, q, before, limit), 3);
            expect(expected.flatMap((page) => page.ids).length, `${size} ${q}`).toBeGreaterThan(0);
            expect(
              paginate((before) => currentSearchPage(sql, `usr_reads${size}`, q, before, limit), 3),
              `reads ${size}: ${JSON.stringify(q)} limit ${limit}`,
            ).toEqual(expected);
          }
        }
      }
    } finally {
      legacy.close();
      current.close();
    }
  }, 300_000);
});

describe("Messages with no search key", () => {
  it("are found by Search with only filters on every route, as before Migration 18", () => {
    // Three blocks with more Messages than keys: 1,100 Messages in one
    // millisecond, 1,100 before 1970, and 1,100 after 2248 (each out-of-range
    // group shares the block at its end of the key range), plus a created_at
    // SQLite cannot read. 229 of them get no key, and some of those are
    // Tombstones.
    const messages: SeedMessage[] = [];
    const sequences = new Map<string, number>();
    const add = (id: string, conversationId: string, authorId: string, createdAt: string, deleted = false) => {
      const sequence = (sequences.get(conversationId) ?? 0) + 1;
      sequences.set(conversationId, sequence);
      const body = `status ${id}`;
      messages.push({
        id, conversationId, authorId, sequence, rootId: null, createdAt,
        originalBody: body, finalBody: deleted ? "" : body, edited: false, deleted,
        filenames: sequence % 97 === 0 ? ["report-1.pdf"] : [],
      });
    };
    const groups: ReadonlyArray<readonly [string, (index: number) => string]> = [
      ["burst", () => "2030-01-01T00:00:00.000Z"],
      ["early", (index) => new Date(Date.UTC(1969, 0, 1) + index * 1_000).toISOString()],
      ["late", (index) => new Date(Date.UTC(2300, 0, 1) + index * 1_000).toISOString()],
    ];
    for (const [name, createdAt] of groups) {
      for (let index = 0; index < 1_100; index += 1) {
        // Interleave Conversations and authors, and Tombstone a few.
        const conversationId = index % 10 === 3 ? "cnv_AbC-_9" : "cnv_General";
        add(`msg_${name}${String(index).padStart(4, "0")}`, conversationId, USERS[index % 3]!, createdAt(index), index % 250 === 7);
      }
    }
    add("msg_garbled", "cnv_General", "usr_1", "not a time");
    for (let index = 0; index < 20; index += 1) {
      add(`msg_plain${index}`, "cnv_General", USERS[index % 3]!, new Date(BASE_MS + index * 1_000).toISOString());
    }
    const members = new Map<string, readonly string[]>(CHANNELS.map(([id]) => [id, id === "cnv_AbC-_9" ? ["usr_0"] : USERS]));
    const seed: Seed = { members, dms: [], messages };
    const legacy = buildLegacy(seed);
    const migrated = migrate(buildLegacy(seed));
    const written = buildWritten(seed, 1);
    try {
      for (const db of [migrated, written]) {
        const listed = db.prepare("SELECT count(*) AS n FROM search_unindexed_messages").get() as { n: number };
        expect(listed.n).toBeGreaterThan(200);
        expect(db.prepare("SELECT count(*) AS n FROM messages WHERE search_key IS NULL AND deleted_at IS NULL").get()).toEqual(listed);
      }
      const filters = ["in:#general", "from:@usr1", "in:#ops from:@usr0", "has:attachment", "in:#general has:attachment"];
      for (const [label, db] of [["migrated", migrated], ["written", written]] as const) {
        const sql = wrap(db);
        for (const user of ["usr_0", "usr_1"]) {
          for (const q of filters) {
            for (const limit of [50, 333]) {
              const expected = paginate((before) => legacySearchPage(legacy, user, q, before, limit));
              for (const [name, routing] of ROUTINGS) {
                expect(
                  paginate((before) => currentSearchPage(sql, user, q, before, limit, routing)),
                  `${label}, ${name}: ${user} ${JSON.stringify(q)} limit ${limit}`,
                ).toEqual(expected);
              }
            }
          }
          // Text Search cannot find a Message with no key, on any route.
          const text = paginate((before) => currentSearchPage(sql, user, "status", before, 50));
          for (const [name, routing] of ROUTINGS) {
            expect(paginate((before) => currentSearchPage(sql, user, "status", before, 50, routing)), `${label}, ${name}: text`).toEqual(text);
          }
          expect(text.flatMap((page) => page.ids)).not.toContain("msg_garbled");
        }
      }
    } finally {
      legacy.close();
      migrated.close();
      written.close();
    }
  }, 300_000);
});

/** The Conversation token Migration 18 stores in the index's `conversation` column. */
function conversationToken(conversationId: string): string {
  return `c${Buffer.from(conversationId).toString("hex").toUpperCase()}`;
}

describe("Search authorization after Members leave and one is deactivated", () => {
  /**
   * After every Message exists, about a quarter of non-General Channel
   * memberships end and usr_4 is deactivated, in all three databases. The
   * oracle of what each Member may read comes from the seed, not from SQL.
   */
  function churn(db: DatabaseSync, seed: Seed, seedNumber: number): Map<string, Set<string>> {
    const r = rng(seedNumber * 31);
    const readable = new Map<string, Set<string>>(USERS.map((user) => [user, new Set<string>()]));
    for (const [id] of CHANNELS) {
      for (const user of seed.members.get(id)!) {
        if (id !== "cnv_General" && r() < 0.25) {
          db.prepare("DELETE FROM channel_members WHERE conversation_id = ? AND user_id = ?").run(id, user);
        } else {
          readable.get(user)!.add(id);
        }
      }
    }
    for (const [id, low, high] of seed.dms) {
      readable.get(low)!.add(id);
      readable.get(high)!.add(id);
    }
    db.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = 'usr_4'");
    readable.set("usr_4", new Set());
    return readable;
  }

  /** Queries that name each Conversation's index token, in the ways FTS5 syntax allows. */
  function tokenQueries(seed: Seed): string[] {
    const conversations = [...CHANNELS.map(([id]) => id), ...seed.dms.map(([id]) => id)];
    return conversations.flatMap((id) => {
      const token = conversationToken(id);
      return [token, token.toLowerCase(), `"${token}"`, `conversation:${token}`, `{conversation}:${token}`, `status OR ${token}`, token.slice(0, 6), `) OR conversation:${token} (`];
    });
  }

  it("never returns a Message from a Conversation the caller cannot read, on any route", () => {
    let compared = 0;
    let nonEmpty = 0;
    for (let seedNumber = 1; seedNumber <= 2; seedNumber += 1) {
      const seed = makeSeed(seedNumber);
      const legacy = buildLegacy(seed);
      const migrated = migrate(buildLegacy(seed));
      const written = buildWritten(seed, seedNumber);
      const readable = churn(legacy, seed, seedNumber);
      churn(migrated, seed, seedNumber);
      churn(written, seed, seedNumber);
      const conversationOf = new Map(seed.messages.map((message) => [message.id, message.conversationId]));
      const queries = [...QUERIES, ...tokenQueries(seed)];
      try {
        for (const user of USERS) {
          for (const q of queries) {
            for (const limit of [1, 50]) {
              const label = `seed ${seedNumber} ${user} ${JSON.stringify(q)} limit ${limit}`;
              const reads: Array<readonly [string, () => Page[]]> = [
                ["migrated", () => paginate((before) => currentSearchPage(wrap(migrated), user, q, before, limit))],
                ...ROUTINGS.map(([name, routing]) => [`written, ${name}`, () => paginate((before) => currentSearchPage(wrap(written), user, q, before, limit, routing))] as const),
              ];
              if (user === "usr_4") {
                for (const [name] of reads) {
                  const parsed = parseSearchQuery(q);
                  if (!parsed.ok) continue;
                  expect(searchMessages(wrap(written), { actingUserId: user, parsed: parsed.value, before: null, limit }, RATE, BASE_MS).status, `${name}: ${label}`).toBe("forbidden");
                }
                continue;
              }
              const expected = paginate((before) => legacySearchPage(legacy, user, q, before, limit));
              for (const [name, read] of reads) {
                const pages = read();
                const leaked = pages.flatMap((page) => page.ids).filter((id) => !readable.get(user)!.has(conversationOf.get(id)!));
                expect(leaked, `${name}: ${label}`).toEqual([]);
                expect(pages, `${name}: ${label}`).toEqual(expected);
              }
              compared += 1;
              if (expected[0]!.ids.length > 0) nonEmpty += 1;
            }
          }
        }
      } finally {
        legacy.close();
        migrated.close();
        written.close();
      }
    }
    // Token queries should find nothing; the ordinary ones mostly find something.
    expect(nonEmpty).toBeGreaterThan(compared / 6);
  }, 300_000);

  it("drops an index entry whose Conversation token was corrupted to a readable Conversation", () => {
    const seed = makeSeed(1001);
    const written = buildWritten(seed, 1001);
    try {
      const user = "usr_1";
      const readable = new Set([
        ...CHANNELS.filter(([id]) => seed.members.get(id)!.includes(user)).map(([id]) => id),
        ...seed.dms.filter(([, low, high]) => low === user || high === user).map(([id]) => id),
      ]);
      const victim = seed.messages.find((message) => !message.deleted && !readable.has(message.conversationId))!;
      const key = (written.prepare("SELECT search_key FROM messages WHERE id = ?").get(victim.id) as { search_key: number }).search_key;
      written.prepare("DELETE FROM message_search_index WHERE rowid = ?").run(key);
      written
        .prepare("INSERT INTO message_search_index (rowid, conversation, body, attachment_names) VALUES (?, ?, 'plantedleakword', '')")
        .run(key, conversationToken("cnv_General"));
      // FTS5 alone now returns it for the caller's Conversations; Search must not.
      expect(written.prepare("SELECT count(*) AS n FROM message_search_index WHERE message_search_index MATCH ?").get(`conversation : ${conversationToken("cnv_General")} AND plantedleakword`)).toEqual({ n: 1 });
      for (const [name, routing] of ROUTINGS) {
        expect(paginate((before) => currentSearchPage(wrap(written), user, "plantedleakword", before, 25, routing)), name).toEqual([{ ids: [], nextCursor: null }]);
      }
    } finally {
      written.close();
    }
  });
});
