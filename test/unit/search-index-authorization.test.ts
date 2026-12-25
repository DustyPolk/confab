import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { parseSearchQuery } from "../../src/shared/search";
import { searchMessages } from "../../src/worker/domain/search";
import {
  BASE_MS,
  CHANNELS,
  QUERIES,
  RATE,
  USERS,
  buildLegacy,
  buildWritten,
  currentSearchPage,
  legacySearchPage,
  makeSeed,
  migrate,
  paginate,
  rng,
  routingsFor,
  wrap,
  type Page,
  type Seed,
} from "./search-index-fixture";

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
      const migratedSql = wrap(migrated);
      const writtenSql = wrap(written);
      try {
        for (const user of USERS) {
          for (const q of queries) {
            for (const limit of [1, 50]) {
              const label = `seed ${seedNumber} ${user} ${JSON.stringify(q)} limit ${limit}`;
              const reads: Array<readonly [string, () => Page[]]> = [
                ["migrated", () => paginate((before) => currentSearchPage(migratedSql, user, q, before, limit))],
                ...routingsFor(q).map(([name, routing]) => [`written, ${name}`, () => paginate((before) => currentSearchPage(writtenSql, user, q, before, limit, routing))] as const),
              ];
              if (user === "usr_4") {
                for (const [name] of reads) {
                  const parsed = parseSearchQuery(q);
                  if (!parsed.ok) continue;
                  expect(searchMessages(writtenSql, { actingUserId: user, parsed: parsed.value, before: null, limit }, RATE, BASE_MS).status, `${name}: ${label}`).toBe("forbidden");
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
      for (const [name, routing] of routingsFor("plantedleakword")) {
        expect(paginate((before) => currentSearchPage(wrap(written), user, "plantedleakword", before, 25, routing)), name).toEqual([{ ids: [], nextCursor: null }]);
      }
    } finally {
      written.close();
    }
  });
});
