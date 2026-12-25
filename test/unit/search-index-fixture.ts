import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { expect } from "vitest";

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
 *
 * The checks are spread over the `search-index-*.test.ts` files because
 * Vitest runs files side by side, but the tests in one file in turn.
 */

export const USERS = ["usr_0", "usr_1", "usr_2", "usr_3", "usr_4"] as const;
// Two Conversation IDs differ only in case; the index tokens must not collide.
export const CHANNELS = [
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
export const QUERIES = [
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
export const RATE = { maxAttempts: 1_000_000_000, windowSeconds: 60 };
export const BASE_MS = Date.UTC(2026, 11, 18, 9, 0, 0);

export function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const legacyStatements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** Compiles each legacy query once per database. */
function prepareLegacy(db: DatabaseSync, query: string): StatementSync {
  let statements = legacyStatements.get(db);
  if (statements === undefined) legacyStatements.set(db, (statements = new Map()));
  let statement = statements.get(query);
  if (statement === undefined) statements.set(query, (statement = db.prepare(query)));
  return statement;
}

export function wrap(db: DatabaseSync): DomainSqlStorage {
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

export interface SeedMessage {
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

export interface Seed {
  readonly members: ReadonlyMap<string, readonly string[]>;
  readonly dms: ReadonlyArray<readonly [string, string, string]>;
  readonly messages: readonly SeedMessage[];
}

export function makeSeed(seed: number): Seed {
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
export function buildLegacy(seed: Seed): DatabaseSync {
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
export function migrate(db: DatabaseSync): DatabaseSync {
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
export function buildWritten(seed: Seed, seedNumber: number): DatabaseSync {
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

export interface Page {
  readonly ids: readonly string[];
  readonly nextCursor: string | null;
}

/**
 * The page query Search ran against the Migration 16 index (commit 9323076),
 * kept here only to compare against.
 */
export function legacySearchPage(db: DatabaseSync, actingUserId: string, q: string, before: SearchCursor | null, limit: number): Page {
  const parsed = parseSearchQuery(q);
  if (!parsed.ok) throw new Error(parsed.message);
  const { filters, ftsQuery } = parsed.value;
  if (filters.conflicting) return { ids: [], nextCursor: null };
  let authorId: string | null = null;
  if (filters.fromHandle !== null) {
    const row = prepareLegacy(db, "SELECT id FROM users WHERE handle = ? LIMIT 1").get(filters.fromHandle) as { id: string } | undefined;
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
  const rows = prepareLegacy(
      db,
      `SELECT m.id AS message_id, m.created_at AS created_at
       ${fromClause}
       LEFT JOIN channels ch ON ch.conversation_id = c.id
       LEFT JOIN dm_conversations d ON d.conversation_id = c.id
       WHERE ${whereClauses.join(" AND ")}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ?`,
  ).all(...params) as Array<{ message_id: string; created_at: string }>;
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
const PRODUCTION = ["production", SEARCH_ROUTING] as const;
const ALWAYS_NAMED = ["always named", { ...SEARCH_ROUTING, alwaysNameUpTo: 1_000_000, neverNameAbove: 1_000_000 }] as const;
const NEVER_NAMED = ["never named", { ...SEARCH_ROUTING, alwaysNameUpTo: 0, neverNameAbove: 0 }] as const;
const TEXT_ROUTINGS: ReadonlyArray<readonly [string, SearchRouting]> = [
  PRODUCTION,
  ALWAYS_NAMED,
  NEVER_NAMED,
  ["probe, then named", { ...SEARCH_ROUTING, alwaysNameUpTo: 0, neverNameAbove: 1_000_000, probeMatchesPerConversation: 1 }],
];
const CHANNEL_ROUTINGS: ReadonlyArray<readonly [string, SearchRouting]> = [PRODUCTION, ALWAYS_NAMED, NEVER_NAMED];
const FILTER_ROUTINGS: ReadonlyArray<readonly [string, SearchRouting]> = [
  ...CHANNEL_ROUTINGS,
  ["filters by their index", { ...SEARCH_ROUTING, sparseFilterBelow: 1_000_000 }],
  ["filters by index walk", { ...SEARCH_ROUTING, sparseFilterBelow: 0, filterProbeEntries: 1_000_000 }],
  ["filter walk, then Messages", { ...SEARCH_ROUTING, sparseFilterBelow: 0, filterProbeEntries: 1 }],
  ["filter walk in two steps", { ...SEARCH_ROUTING, sparseFilterBelow: 0, filterProbeEntries: 32 }],
];

/**
 * The routings that can read this query differently. Search with text never
 * looks at the limits for filters, Search without text never looks at the
 * probe's, and only `from:` and `has:` start a walk. The others would run the
 * same SQL again.
 */
export function routingsFor(q: string): ReadonlyArray<readonly [string, SearchRouting]> {
  const parsed = parseSearchQuery(q);
  if (!parsed.ok) return [PRODUCTION];
  const { ftsQuery, filters } = parsed.value;
  if (ftsQuery !== null) return TEXT_ROUTINGS;
  return filters.fromHandle !== null || filters.hasAttachment ? FILTER_ROUTINGS : CHANNEL_ROUTINGS;
}

export function currentSearchPage(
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

export function paginate(read: (before: SearchCursor | null) => Page, maxPages = 200): Page[] {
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

/** Compares every Member, query, page size, and routing on the Workspaces these seeds build. */
export function expectIdenticalPagination(seedNumbers: readonly number[]): void {
  let compared = 0;
  let nonEmpty = 0;
  for (const seedNumber of seedNumbers) {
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
            for (const [name, routing] of routingsFor(q)) {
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
}
