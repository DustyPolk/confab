/** The Later list against the real schema: whose it is, what it hides, its order, and its limit. */
import type { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import { MAX_LATER_ENTRIES } from "../../src/shared/api";
import {
  REMINDER_MAX_AHEAD_MS,
  parseLaterCursor,
  parseLaterPageQuery,
  validateSaveForLaterInput,
} from "../../src/shared/later-list";
import { PAGE_MAX_LIMIT } from "../../src/shared/page-query";
import {
  listLater,
  listLaterIds,
  removeFromLater,
  saveForLater,
} from "../../src/worker/domain/later-list";
import { fireReminders, nextReminderAtMs } from "../../src/worker/domain/reminders";
import { deleteMessage } from "../../src/worker/domain/messages";
import type { DomainSqlStorage } from "../../src/worker/domain/sql-storage";
import { domainSql, openMigrated } from "./support/migrated-sqlite";

const T0 = Date.parse("2026-12-23T12:00:00.000Z");
const NOW = new Date(T0).toISOString();
let db: DatabaseSync;
let sql: DomainSqlStorage;

function addMessage(id: string, conversationId = "cnv_general", rootId: string | null = null): void {
  db.exec(`UPDATE conversations SET last_sequence = last_sequence + 1 WHERE id = '${conversationId}'`);
  db.exec(`INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id,
      root_message_id, created_at)
    VALUES ('${id}', '${conversationId}', 'usr_ada',
      (SELECT last_sequence FROM conversations WHERE id = '${conversationId}'),
      'Body of ${id}', 'c_${id}', ${rootId === null ? "NULL" : `'${rootId}'`}, '${NOW}')`);
}

beforeEach(() => {
  db = openMigrated();
  sql = domainSql(db);
  db.exec(`INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_test', 'Later', '${NOW}', '${NOW}')`);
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
  addMessage("msg_root");
  addMessage("msg_reply", "cnv_general", "msg_root");
  addMessage("msg_secret", "cnv_secret");
  addMessage("msg_dm", "cnv_dm");
});

let clock = T0;
const save = (messageId: string, userId = "usr_bob", savedAt: string | null = null) =>
  saveForLater(sql, { actingUserId: userId, messageId, savedAt, remindAt: undefined }, (clock += 1_000));
const remove = (messageId: string, userId = "usr_bob") =>
  removeFromLater(sql, { actingUserId: userId, messageId });
function list(userId = "usr_bob", limit = 50, before: string | null = null) {
  const result = listLater(sql, {
    actingUserId: userId,
    limit,
    before: before === null ? null : parseLaterCursor(before),
  });
  if (result.status !== "ok") {
    throw new Error(result.status);
  }
  return { ...result, ids: result.entries.map((entry) => entry.message.id) };
}
const ids = (userId = "usr_bob") => {
  const result = listLaterIds(sql, userId);
  return result.status === "ok" ? result.messageIds.sort() : result.status;
};
const leaveSecret = () =>
  db.exec("DELETE FROM channel_members WHERE conversation_id = 'cnv_secret' AND user_id = 'usr_bob'");

describe("the Later list", () => {
  it("keeps each Member's list apart, newest entry first, with what each Message needs", () => {
    for (const id of ["msg_dm", "msg_root", "msg_secret", "msg_reply"]) {
      expect(save(id)).toMatchObject({ status: "ok", changed: true });
    }
    const { entries, ids: order } = list();
    expect(order).toEqual(["msg_reply", "msg_secret", "msg_root", "msg_dm"]);
    expect(entries[0]!.thread).toMatchObject({ rootMessageId: "msg_root", rootSequence: 1 });
    expect(entries[1]!.conversation.channel?.slug).toBe("secret");
    expect(entries[2]!.thread).toBeNull();
    expect(entries[3]!.conversation.dm?.counterpart?.id).toBe("usr_ada");
    expect(list("usr_ada").ids).toEqual([]);
    expect(ids("usr_ada")).toEqual([]);
  });

  it("changes nothing when a Message is saved or removed twice", () => {
    const first = save("msg_root");
    expect(save("msg_root")).toEqual({ ...first, changed: false });
    expect(remove("msg_root")).toEqual({ status: "ok", changed: true });
    expect(remove("msg_root")).toEqual({ status: "ok", changed: false });
    expect(list().ids).toEqual([]);
  });

  it("puts an entry back in its old place, and never ahead of now", () => {
    save("msg_dm");
    const middle = save("msg_root");
    save("msg_secret");
    remove("msg_root");
    save("msg_root", "usr_bob", middle.status === "ok" ? middle.savedAt : null);
    expect(list().ids).toEqual(["msg_secret", "msg_root", "msg_dm"]);
    save("msg_reply", "usr_bob", "2099-01-01T00:00:00.000Z");
    expect(list().entries[0]!.savedAt).toBe(new Date(clock).toISOString());
  });

  it("pages past entries that are out of reach without saying so", () => {
    for (const id of ["msg_dm", "msg_secret", "msg_root"]) {
      save(id);
    }
    leaveSecret();
    const first = list("usr_bob", 1);
    expect(first.ids).toEqual(["msg_root"]);
    const second = list("usr_bob", 1, first.nextCursor);
    expect(second.ids).toEqual(["msg_dm"]);
    expect(second.nextCursor).toBeNull();
    expect(ids()).toEqual(["msg_dm", "msg_root"]);

    db.exec(`INSERT INTO channel_members VALUES ('cnv_secret', 'usr_bob', '${NOW}')`);
    expect(list().ids).toEqual(["msg_root", "msg_secret", "msg_dm"]);
  });

  it("breaks ties in the saved time by Message, so no page skips or repeats one", () => {
    for (const id of ["msg_dm", "msg_root", "msg_secret", "msg_reply"]) {
      save(id, "usr_bob", NOW);
    }
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page = list("usr_bob", 1, before);
      seen.push(...page.ids);
      before = page.nextCursor;
    } while (before !== null);
    expect(seen).toEqual(["msg_secret", "msg_root", "msg_reply", "msg_dm"]);
  });

  it("gives one answer for a Message that is unknown, deleted, or out of reach", () => {
    save("msg_secret");
    leaveSecret();
    db.exec(`UPDATE messages SET deleted_at = '${NOW}', body = '' WHERE id = 'msg_reply'`);
    for (const id of ["msg_unknown", "msg_reply", "msg_secret"]) {
      expect(save(id), id).toEqual({ status: "message_not_found" });
      expect(remove(id), id).toEqual({ status: "message_not_found" });
    }
    // An Admin is no exception.
    expect(save("msg_dm", "usr_cat")).toEqual({ status: "message_not_found" });
    db.exec("DELETE FROM channel_members WHERE conversation_id = 'cnv_secret'");
    expect(save("msg_secret", "usr_ada")).toEqual({ status: "message_not_found" });
  });

  it("works in an archived Channel", () => {
    db.exec(`UPDATE channels SET archived_at = '${NOW}' WHERE conversation_id = 'cnv_secret'`);
    expect(save("msg_secret")).toMatchObject({ status: "ok" });
    expect(list().ids).toEqual(["msg_secret"]);
    expect(remove("msg_secret")).toMatchObject({ status: "ok" });
  });

  it("loses a deleted Message from every list", () => {
    save("msg_root", "usr_bob");
    save("msg_root", "usr_cat");
    const result = deleteMessage(sql, { actingUserId: "usr_ada", messageId: "msg_root" }, clock);
    expect(result.status).toBe("deleted");
    expect(db.prepare("SELECT COUNT(*) AS count FROM later_entries").get()!.count).toBe(0);
  });

  it("refuses the entry after the last, and counts the hidden ones", () => {
    save("msg_secret");
    for (let index = 1; index < MAX_LATER_ENTRIES; index += 1) {
      addMessage(`msg_n${index}`);
      expect(save(`msg_n${index}`).status).toBe("ok");
    }
    leaveSecret();
    expect(save("msg_root")).toEqual({ status: "later_list_full" });
    expect(save("msg_n1")).toMatchObject({ status: "ok", changed: false });
    expect(() =>
      db.exec(`INSERT INTO later_entries (user_id, message_id, saved_at) VALUES ('usr_bob', 'msg_root', '${NOW}')`),
    ).toThrow("at most 500 entries");
    expect(save("msg_root", "usr_cat").status).toBe("ok");
    remove("msg_n1");
    expect(save("msg_root").status).toBe("ok");
  });

  it("is not for bots or deactivated Members", () => {
    db.exec(`INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
      VALUES ('bot_1', 'bot@example.test', 'helper', 'Helper', 'hash', '${NOW}', '${NOW}')`);
    db.exec(`INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
      VALUES ('bot_1', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}')`);
    db.exec(`INSERT INTO channel_members VALUES ('cnv_general', 'bot_1', '${NOW}')`);
    save("msg_root", "usr_cat");
    db.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = 'usr_cat'");
    for (const userId of ["bot_1", "usr_cat"]) {
      expect(save("msg_root", userId)).toEqual({ status: "forbidden" });
      expect(remove("msg_root", userId)).toEqual({ status: "forbidden" });
      expect(ids(userId)).toBe("forbidden");
      expect(() => list(userId)).toThrow("forbidden");
    }
  });
});

describe("Reminders", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const remind = (messageId: string, remindAt: string | null, { userId = "usr_bob", savedAt = null as string | null, nowMs = T0 } = {}) =>
    saveForLater(sql, { actingUserId: userId, messageId, savedAt, remindAt }, nowMs);
  const fire = (nowMs: number, limit = 50) => fireReminders(sql, { limit }, nowMs);
  const reminderOf = (messageId: string) =>
    list().entries.find((entry) => entry.message.id === messageId)?.reminder;
  const HOUR = 3_600_000;

  it("are set with the entry, changed, kept by a plain save, and removed", () => {
    expect(remind("msg_root", at(T0 + HOUR))).toMatchObject({ status: "ok", changed: true, reminder: { at: at(T0 + HOUR), due: false } });
    expect(save("msg_root")).toMatchObject({ changed: false, reminder: { at: at(T0 + HOUR) } });
    expect(remind("msg_root", at(T0 + HOUR))).toMatchObject({ changed: false });
    expect(remind("msg_root", at(T0 + 2 * HOUR))).toMatchObject({ changed: true });
    expect(nextReminderAtMs(sql)).toBe(T0 + 2 * HOUR);
    expect(remind("msg_root", null)).toMatchObject({ changed: true, reminder: null });
    expect(nextReminderAtMs(sql)).toBeNull();
    expect(list().ids).toEqual(["msg_root"]);
  });

  it("refuse the past and more than a year ahead", () => {
    for (const time of [T0 - 1, T0, T0 + REMINDER_MAX_AHEAD_MS + 1]) {
      expect(remind("msg_root", at(time))).toEqual({ status: "invalid_reminder_time" });
    }
    expect(list().ids).toEqual([]);
    expect(remind("msg_root", at(T0 + REMINDER_MAX_AHEAD_MS)).status).toBe("ok");
    expect(remind("msg_unknown", at(T0 + HOUR))).toEqual({ status: "message_not_found" });
  });

  it("fire once, say who wrote what, and open the Message", () => {
    remind("msg_root", at(T0 + HOUR));
    remind("msg_reply", at(T0 + HOUR));
    remind("msg_dm", at(T0 + 2 * HOUR));
    expect(fire(T0 + HOUR - 1)).toEqual([]);
    const fired = fire(T0 + HOUR);
    expect(fired.map(({ userId, reminder }) => [userId, reminder])).toEqual(
      Array(2).fill(["usr_bob", { at: at(T0 + HOUR), due: true }]),
    );
    expect(fired.map(({ alert }) => alert).sort((a, b) => a.title.length - b.title.length)).toEqual([
      { title: "Reminder: #general", body: "ada: Body of msg_root", tag: `confab:reminder:msg_root:${at(T0 + HOUR)}`, path: "/?message=1" },
      { title: "Reminder: Reply in #general", body: "ada: Body of msg_reply", tag: `confab:reminder:msg_reply:${at(T0 + HOUR)}`, path: "/?message=1&thread=msg_root&reply=msg_reply" },
    ]);
    expect(fire(T0 + HOUR)).toEqual([]);
    expect(nextReminderAtMs(sql)).toBe(T0 + 2 * HOUR);
    expect(fire(T0 + 3 * HOUR)[0]!.alert).toMatchObject({ title: "Reminder: ada", path: "/dm/cnv_dm?message=1" });
  });

  it("put due entries first, also across pages, until a new time or the end", () => {
    save("msg_secret");
    remind("msg_root", at(T0 + HOUR));
    remind("msg_dm", at(T0 + 2 * HOUR));
    save("msg_reply");
    fire(T0 + 3 * HOUR);
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page = list("usr_bob", 1, before);
      seen.push(...page.ids);
      before = page.nextCursor;
    } while (before !== null);
    expect(seen).toEqual(["msg_dm", "msg_root", "msg_reply", "msg_secret"]);
    remind("msg_dm", at(T0 + 9 * HOUR), { nowMs: T0 + 4 * HOUR });
    expect(list().ids[0]).toBe("msg_root");
    expect(reminderOf("msg_dm")).toEqual({ at: at(T0 + 9 * HOUR), due: false });
  });

  it("alert nobody without access, and show as due when it comes back", () => {
    remind("msg_secret", at(T0 + HOUR));
    remind("msg_root", at(T0 + HOUR), { userId: "usr_cat" });
    leaveSecret();
    db.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = 'usr_cat'");
    expect(fire(T0 + 2 * HOUR)).toEqual([]);
    expect(nextReminderAtMs(sql)).toBeNull();
    expect(listLaterIds(sql, "usr_bob")).toEqual({ status: "ok", messageIds: [], reminders: [] });
    db.exec(`INSERT INTO channel_members VALUES ('cnv_secret', 'usr_bob', '${NOW}')`);
    expect(listLaterIds(sql, "usr_bob")).toMatchObject({ reminders: [{ messageId: "msg_secret", at: at(T0 + HOUR), due: true }] });
    expect(fire(T0 + 2 * HOUR)).toEqual([]);
  });

  it("go with a deleted Message", () => {
    remind("msg_root", at(T0 + HOUR));
    deleteMessage(sql, { actingUserId: "usr_ada", messageId: "msg_root" }, T0);
    expect(nextReminderAtMs(sql)).toBeNull();
    expect(fire(T0 + 2 * HOUR)).toEqual([]);
  });

  it("run in batches, the longest waiting first", () => {
    for (let index = 0; index < 5; index += 1) {
      addMessage(`msg_b${index}`);
      remind(`msg_b${index}`, at(T0 + HOUR - index));
    }
    const batches = [fire(T0 + HOUR, 2), fire(T0 + HOUR, 2), fire(T0 + HOUR, 2), fire(T0 + HOUR, 2)];
    expect(batches.map((batch) => batch.map(({ messageId }) => messageId))).toEqual([
      ["msg_b4", "msg_b3"], ["msg_b2", "msg_b1"], ["msg_b0"], [],
    ]);
  });

  it("come back with an undone removal, due or not, without a second alert", () => {
    remind("msg_root", at(T0 + HOUR));
    remove("msg_root");
    expect(remind("msg_root", at(T0 + HOUR), { savedAt: NOW })).toMatchObject({ reminder: { due: false } });
    fire(T0 + HOUR);
    remove("msg_root");
    expect(remind("msg_root", at(T0 + HOUR), { savedAt: NOW, nowMs: T0 + 2 * HOUR })).toMatchObject({ reminder: { due: true } });
    expect(fire(T0 + 3 * HOUR)).toEqual([]);
  });

  it("find only the signed-in devices of the Member", () => {
    for (const [id, user, revoked] of [["ses_1", "usr_bob", "NULL"], ["ses_2", "usr_bob", `'${NOW}'`], ["ses_3", "usr_ada", "NULL"]]) {
      db.exec(`INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at)
        VALUES ('${id}', '${user}', 'hash_${id}', '${NOW}', '${NOW}', '2027-03-01T00:00:00.000Z', ${revoked})`);
      db.exec(`INSERT INTO push_subscriptions (session_id, endpoint, p256dh, auth, created_at)
        VALUES ('${id}', 'https://push.test/${id}', 'p', 'a', '${NOW}')`);
    }
    remind("msg_root", at(T0 + HOUR));
    expect(fire(T0 + HOUR)[0]!.targets.map(({ endpoint }) => endpoint)).toEqual(["https://push.test/ses_1"]);
  });
});

describe("the input of the Later list", () => {
  it("takes a page and a limit, and lowers a large limit", () => {
    expect(parseLaterPageQuery({ before: null, limit: null })).toEqual({
      ok: true,
      values: { before: null, limit: 50 },
    });
    expect(parseLaterPageQuery({ before: `saved|${NOW}|msg_1`, limit: "9999" })).toEqual({
      ok: true,
      values: { before: { due: false, at: NOW, messageId: "msg_1" }, limit: PAGE_MAX_LIMIT },
    });
    for (const before of ["", "x", NOW, `${NOW}|msg_1`, `saved|${NOW}|`, `due|2026-12-23|msg_1`, `saved|${NOW}|a|b`, `saved|${NOW}|a b`, `new|${NOW}|a`]) {
      expect(parseLaterPageQuery({ before, limit: null }).ok, before).toBe(false);
    }
    for (const limit of ["", "0", "-1", "1.5", "1e3", "9".repeat(30)]) {
      expect(parseLaterPageQuery({ before: null, limit }).ok, limit).toBe(false);
    }
  });

  it("takes only an exact instant as the saved time or the time of a Reminder", () => {
    expect(validateSaveForLaterInput({})).toEqual({ ok: true, values: { savedAt: null, remindAt: undefined } });
    expect(validateSaveForLaterInput({ savedAt: NOW, remindAt: NOW })).toEqual({ ok: true, values: { savedAt: NOW, remindAt: NOW } });
    expect(validateSaveForLaterInput({ remindAt: null })).toEqual({ ok: true, values: { savedAt: null, remindAt: null } });
    for (const remindAt of [1, "", "tomorrow", "2026-12-23T12:00:00+01:00"]) {
      expect(validateSaveForLaterInput({ remindAt }).ok, String(remindAt)).toBe(false);
    }
    for (const savedAt of [null, 1, "", "today", "2026-12-23T12:00:00Z"]) {
      expect(validateSaveForLaterInput({ savedAt }).ok, String(savedAt)).toBe(false);
    }
    expect(validateSaveForLaterInput({ userId: "usr_ada" }).ok).toBe(false);
  });
});
