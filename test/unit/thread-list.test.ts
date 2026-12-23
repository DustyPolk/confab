/** The Threads view against the real schema: whose Threads, their order, what is unread, and its cost. */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import { PAGE_MAX_LIMIT } from "../../src/shared/page-query";
import { UNREAD_THREADS_CAP } from "../../src/shared/read-state";
import { parseThreadListCursor, parseThreadListQuery } from "../../src/shared/thread-list";
import { deleteMessage } from "../../src/worker/domain/messages";
import { listUnreadThreads, markThreadRead } from "../../src/worker/domain/read-state";
import type { DomainSqlStorage } from "../../src/worker/domain/sql-storage";
import { listThreads } from "../../src/worker/domain/thread-list";
import { MIGRATIONS } from "../../src/worker/migrations";
import { domainSql, openMigrated } from "./support/migrated-sqlite";

const T0 = Date.parse("2026-12-23T12:00:00.000Z");
const NOW = new Date(T0).toISOString();
const THREADS_VERSION = MIGRATIONS.find(({ name }) => name === "threads_by_newest_reply")!.version;
let db: DatabaseSync;
let sql: DomainSqlStorage;
let clock = T0;

/** Writes a Message as a send does: the row, and then its author as a participant. */
function say(id: string, author: string, rootId: string | null = null, conversationId = "cnv_general"): void {
  clock += 1_000;
  db.exec(`UPDATE conversations SET last_sequence = last_sequence + 1 WHERE id = '${conversationId}'`);
  const { last_sequence: sequence } = db
    .prepare("SELECT last_sequence FROM conversations WHERE id = ?")
    .get(conversationId) as { last_sequence: number };
  db.prepare(
    `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, conversationId, `usr_${author}`, sequence, `Body of ${id}`, `c_${id}`, rootId, new Date(clock).toISOString());
  join(author, rootId ?? id, sequence, conversationId, rootId === null ? "root_author" : "reply_author");
}
function join(
  who: string,
  rootMessageId: string,
  readSequence: number,
  conversationId = "cnv_general",
  source: "root_author" | "reply_author" | "mention" = "mention",
): void {
  // By hand, as a server from before the newest migrations wrote it too.
  const at = new Date(clock).toISOString();
  db.prepare(
    `INSERT INTO thread_participants
       (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  ).run(rootMessageId, conversationId, `usr_${who}`, source, readSequence, at, at);
}

function open(version?: number): void {
  db = openMigrated(version);
  sql = domainSql(db);
  clock = T0;
  db.exec(`INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_test', 'Threads', '${NOW}', '${NOW}')`);
  for (const name of ["ada", "bob", "cat"]) {
    db.exec(`INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
      VALUES ('usr_${name}', '${name}@example.test', '${name}', '${name}', 'hash', '${NOW}', '${NOW}')`);
    db.exec(`INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
      VALUES ('usr_${name}', 'wsp_test', '${name === "ada" ? "admin" : "member"}', 'active', '${NOW}', '${NOW}')`);
  }
  db.exec(`
    INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
      ('cnv_general', 'channel', 0, '${NOW}'), ('cnv_secret', 'channel', 0, '${NOW}'),
      ('cnv_dm', 'dm', 0, '${NOW}');
    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
      ('cnv_general', 'general', 'public', 1, '${NOW}'), ('cnv_secret', 'secret', 'private', 0, '${NOW}');
    INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at)
      VALUES ('cnv_dm', 'usr_ada', 'usr_bob', '${NOW}');
    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_ada', '${NOW}'), ('cnv_general', 'usr_bob', '${NOW}'),
      ('cnv_general', 'usr_cat', '${NOW}'), ('cnv_secret', 'usr_ada', '${NOW}'),
      ('cnv_secret', 'usr_bob', '${NOW}');
  `);
}
beforeEach(() => open());

function list(who = "bob", { limit = 50, before = null as string | null, unreadOnly = false } = {}) {
  const result = listThreads(sql, {
    actingUserId: `usr_${who}`,
    limit,
    unreadOnly,
    before: before === null ? null : parseThreadListCursor(before),
  });
  if (result.status !== "ok") {
    throw new Error(result.status);
  }
  return { ...result, ids: result.threads.map(({ root }) => root.id) };
}
const unread = (who = "bob", conversationId = "cnv_general") =>
  listUnreadThreads(sql, conversationId, `usr_${who}`).sort();
const read = (who: string, rootMessageId: string, conversationId = "cnv_general") =>
  markThreadRead(sql, {
    actingUserId: `usr_${who}`,
    conversationId,
    rootMessageId,
    requestedSequence: null,
  });
const remove = (id: string, author: string) =>
  deleteMessage(sql, { actingUserId: `usr_${author}`, messageId: id }, (clock += 1_000));

describe("the Threads view", () => {
  it("lists the Member's Threads with a live Reply, the newest Reply first", () => {
    say("one", "bob");
    say("two", "bob");
    say("alone", "bob");
    say("others", "ada");
    say("dm", "ada", null, "cnv_dm");
    say("two_a", "ada", "two");
    say("others_a", "cat", "others");
    say("dm_a", "bob", "dm", "cnv_dm");
    say("one_a", "ada", "one");
    say("one_b", "cat", "one");

    const { threads, ids, nextCursor } = list();
    expect(ids).toEqual(["one", "dm", "two"]);
    expect(nextCursor).toBeNull();
    expect(threads[0]).toMatchObject({
      root: { id: "one", unreadReplyCount: 2, threadParticipant: true, thread: { replyCount: 2 } },
      newestReply: { id: "one_b", author: { id: "usr_cat" } },
      firstUnreadReplyId: "one_a",
      conversation: { kind: "channel", channel: { slug: "general" } },
    });
    expect(threads[1]).toMatchObject({
      root: { unreadReplyCount: 0 },
      firstUnreadReplyId: null,
      conversation: { kind: "dm", dm: { counterpart: { id: "usr_ada" } } },
    });
    expect(list("cat").ids).toEqual(["one", "others"]);
  });

  it("filters to unread Threads, and the Conversation names the same ones", () => {
    say("one", "bob");
    say("two", "bob");
    say("one_a", "ada", "one");
    say("two_a", "ada", "two");
    expect(list("bob", { unreadOnly: true }).ids).toEqual(["two", "one"]);
    expect(unread()).toEqual(["one", "two"]);

    read("bob", "two");
    // A Reply of one's own is never unread.
    say("two_b", "bob", "two");
    expect(list("bob", { unreadOnly: true }).ids).toEqual(["one"]);
    expect(unread()).toEqual(["one"]);
    expect(list().ids).toEqual(["two", "one"]);
    expect(list("ada", { unreadOnly: true }).ids).toEqual(["two"]);
  });

  it("moves a Thread back when its newest Reply is deleted, and drops it with its last one", () => {
    say("one", "bob");
    say("two", "bob");
    say("one_a", "ada", "one");
    say("two_a", "ada", "two");
    say("one_b", "ada", "one");
    expect(list().ids).toEqual(["one", "two"]);

    remove("one_b", "ada");
    expect(list().ids).toEqual(["two", "one"]);
    expect(list().threads[1]!.newestReply.id).toBe("one_a");
    expect(unread()).toEqual(["one", "two"]);
    remove("one_a", "ada");
    expect(list().ids).toEqual(["two"]);
    expect(unread()).toEqual(["two"]);
    say("one_c", "cat", "one");
    expect(list().ids).toEqual(["one", "two"]);
  });

  it("shows a Thread whose root was deleted as long as it has a live Reply", () => {
    say("one", "bob");
    say("one_a", "ada", "one");
    remove("one", "bob");
    expect(list().threads[0]!.root).toMatchObject({ id: "one", body: "" });
    expect(list().threads[0]!.root.deletedAt).not.toBeNull();
  });

  it("knows the newest Reply for someone who joins a Thread late", () => {
    say("one", "ada");
    say("one_a", "ada", "one");
    say("one_b", "ada", "one");
    expect(list().ids).toEqual([]);
    join("bob", "one", 2);
    expect(list().threads[0]).toMatchObject({ newestReply: { id: "one_b" }, firstUnreadReplyId: "one_b" });
    expect(unread()).toEqual(["one"]);
  });

  it("pages past Threads out of reach without saying so, for an Admin too", () => {
    say("one", "bob");
    say("secret", "bob", null, "cnv_secret");
    say("two", "bob");
    say("one_a", "ada", "one");
    say("secret_a", "ada", "secret", "cnv_secret");
    say("two_a", "ada", "two");
    db.exec("DELETE FROM channel_members WHERE conversation_id = 'cnv_secret'");
    for (const who of ["bob", "ada"]) {
      const first = list(who, { limit: 1 });
      expect(first.ids).toEqual(["two"]);
      const second = list(who, { limit: 1, before: first.nextCursor });
      expect(second.ids).toEqual(["one"]);
      expect(second.nextCursor).toBeNull();
    }
    db.exec(`INSERT INTO channel_members VALUES ('cnv_secret', 'usr_bob', '${NOW}')`);
    expect(list().ids).toEqual(["two", "secret", "one"]);

    db.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = 'usr_bob'");
    expect(listThreads(sql, { actingUserId: "usr_bob", before: null, limit: 1, unreadOnly: false })).toEqual({
      status: "forbidden",
    });
  });

  it("keeps Threads apart whose Replies came in the same millisecond", () => {
    for (const id of ["a", "b", "c"]) {
      say(id, "bob");
    }
    for (const id of ["a", "b", "c"]) {
      clock = T0;
      say(`${id}_a`, "ada", id);
    }
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page = list("bob", { limit: 1, before });
      seen.push(...page.ids);
      before = page.nextCursor;
    } while (before !== null);
    expect(seen).toEqual(["c", "b", "a"]);
  });

  it("names at most so many unread Threads for each Conversation", () => {
    for (let index = 0; index <= UNREAD_THREADS_CAP; index += 1) {
      say(`r${index}`, "bob");
      say(`r${index}_a`, "ada", `r${index}`);
    }
    expect(unread()).toHaveLength(UNREAD_THREADS_CAP);
  });

  it("gives Threads from before the upgrade their newest live Reply", () => {
    open(THREADS_VERSION - 1);
    say("one", "bob");
    say("two", "bob");
    say("gone", "bob");
    say("alone", "bob");
    say("two_a", "ada", "two");
    say("one_a", "ada", "one");
    say("two_b", "ada", "two");
    say("gone_a", "ada", "gone");
    db.exec(`UPDATE messages SET body = '', deleted_at = '${NOW}' WHERE id IN ('two_b', 'gone_a')`);
    for (const { statements } of MIGRATIONS.slice(THREADS_VERSION - 1)) {
      for (const statement of statements) {
        db.exec(statement);
      }
    }
    expect(list().ids).toEqual(["one", "two"]);
    expect(list().threads[1]!.newestReply.id).toBe("two_a");
    expect(unread()).toEqual(["one", "two"]);
  });

  it("walks the Member's Threads in order, and no Replies of the ones it doesn't return", () => {
    const plans: string[][] = [];
    const watched: DomainSqlStorage = {
      exec(query, ...bindings) {
        if (/thread_participants tp/.test(query)) {
          plans.push(
            db
              .prepare(`EXPLAIN QUERY PLAN ${query}`)
              .all(...(bindings as SQLInputValue[]))
              .map((row) => String(row.detail)),
          );
        }
        return sql.exec(query, ...bindings);
      },
    };
    for (const before of [null, { repliedAt: NOW, rootMessageId: "msg" }]) {
      listThreads(watched, { actingUserId: "usr_bob", before, limit: 50, unreadOnly: false });
      listThreads(watched, { actingUserId: "usr_bob", before, limit: 50, unreadOnly: true });
    }
    expect(plans).toHaveLength(4);
    for (const plan of plans) {
      expect(plan[0]).toContain("SEARCH tp USING INDEX thread_participants_newest_reply_idx (user_id=?");
      expect(plan.join("\n")).not.toMatch(/SCAN|TEMP B-TREE/);
    }
    plans.length = 0;
    listUnreadThreads(watched, "cnv_general", "usr_bob");
    expect(plans[0]![0]).toContain("thread_participants_unread_idx (conversation_id=? AND user_id=?)");
  });

  it("looks up the Member's place in the Threads of the page only, not in all their Threads", () => {
    for (const id of ["one", "two", "three"]) {
      say(id, "bob");
      say(`${id}_reply`, "ada", id);
    }
    const plans: string[] = [];
    const watched: DomainSqlStorage = {
      exec(query, ...bindings) {
        if (/SELECT root_message_id, read_sequence/.test(query)) {
          const [row] = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(bindings as SQLInputValue[]));
          plans.push(String(row!.detail));
        }
        return sql.exec(query, ...bindings);
      },
    };
    listThreads(watched, { actingUserId: "usr_bob", before: null, limit: 50, unreadOnly: false });
    expect(plans).toHaveLength(1);
    expect(plans[0]).toContain("(root_message_id=? AND user_id=?)");
  });
});

describe("the query of the Threads view", () => {
  const parse = (raw: Partial<Record<"before" | "limit" | "unread", string>>) =>
    parseThreadListQuery({ before: null, limit: null, unread: null, ...raw });

  it("takes a cursor, a limit, and the filter", () => {
    expect(parse({})).toEqual({ ok: true, values: { before: null, limit: 50, unreadOnly: false } });
    expect(parse({ before: `${NOW}|msg_1`, limit: "500", unread: "true" })).toEqual({
      ok: true,
      values: { before: { repliedAt: NOW, rootMessageId: "msg_1" }, limit: PAGE_MAX_LIMIT, unreadOnly: true },
    });
  });

  it("refuses anything else", () => {
    for (const before of ["", "msg_1", "yesterday|msg_1", `${NOW}|`, `${NOW}|a|b`, `${NOW}|a b`]) {
      expect(parse({ before })).toMatchObject({ ok: false, fields: { before: expect.any(String) } });
    }
    expect(parse({ limit: "0", unread: "false" })).toMatchObject({
      ok: false,
      fields: { limit: expect.any(String), unread: expect.any(String) },
    });
  });
});
