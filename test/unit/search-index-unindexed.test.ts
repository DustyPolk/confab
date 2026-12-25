import { describe, expect, it } from "vitest";

import {
  BASE_MS,
  CHANNELS,
  USERS,
  buildLegacy,
  buildWritten,
  currentSearchPage,
  legacySearchPage,
  migrate,
  paginate,
  routingsFor,
  wrap,
  type Page,
  type Seed,
  type SeedMessage,
} from "./search-index-fixture";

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
      // Both databases must give the same pages, so the old search is asked once.
      const expectedPages = new Map<string, Page[]>();
      const legacyPages = (user: string, q: string, limit: number): Page[] => {
        const key = JSON.stringify([user, q, limit]);
        const pages = expectedPages.get(key) ?? paginate((before) => legacySearchPage(legacy, user, q, before, limit));
        expectedPages.set(key, pages);
        return pages;
      };
      const filters = ["in:#general", "from:@usr1", "in:#ops from:@usr0", "has:attachment", "in:#general has:attachment"];
      for (const [label, db] of [["migrated", migrated], ["written", written]] as const) {
        const sql = wrap(db);
        for (const user of ["usr_0", "usr_1"]) {
          for (const q of filters) {
            for (const limit of [50, 333]) {
              const expected = legacyPages(user, q, limit);
              for (const [name, routing] of routingsFor(q)) {
                expect(
                  paginate((before) => currentSearchPage(sql, user, q, before, limit, routing)),
                  `${label}, ${name}: ${user} ${JSON.stringify(q)} limit ${limit}`,
                ).toEqual(expected);
              }
            }
          }
          // Text Search cannot find a Message with no key, on any route.
          const text = paginate((before) => currentSearchPage(sql, user, "status", before, 50));
          for (const [name, routing] of routingsFor("status")) {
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
