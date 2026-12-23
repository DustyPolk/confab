/** Custom statuses: what one may hold, whose it is, and when it stops counting. */
import type { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import type { CustomStatus, MemberDirectoryEntry } from "../../src/shared/api";
import { deriveAvatar } from "../../src/shared/avatar";
import {
  CUSTOM_STATUS_MAX_AHEAD_MS,
  isCustomStatus,
  validateSetCustomStatusInput,
} from "../../src/shared/custom-status";
import { buildUserUpdatedEvent, parseRealtimeEventJson } from "../../src/shared/realtime";
import {
  applyEventToCustomStatuses,
  describeStatus,
  endOf,
  nextEndMs,
  withoutEnded,
} from "../../src/web/custom-status-state";
import {
  clearCustomStatus,
  listCustomStatuses,
  readCustomStatus,
  setCustomStatus,
} from "../../src/worker/domain/custom-status";
import type { DomainSqlStorage } from "../../src/worker/domain/sql-storage";
import { domainSql, openMigrated } from "./support/migrated-sqlite";

const T0 = Date.parse("2026-12-23T12:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const NOW = at(0);
const HOUR = 60 * 60_000;
const lunch: CustomStatus = { emoji: "🍽️", text: "At lunch", endsAt: at(HOUR) };
const away: CustomStatus = { emoji: null, text: "Away", endsAt: null };

let db: DatabaseSync;
let sql: DomainSqlStorage;

beforeEach(() => {
  db = openMigrated();
  sql = domainSql(db);
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_test', 'Status', '${NOW}', '${NOW}');
    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW}', '${NOW}'),
      ('bot_helper', 'bot_helper@bot.invalid', 'helper', 'Helper', '!', '${NOW}', '${NOW}');
    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_ada', 'wsp_test', 'admin', 'active', '${NOW}', '${NOW}'),
      ('usr_bob', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}'),
      ('bot_helper', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}');
    INSERT INTO bots (id, created_by, token_hash, created_at)
      VALUES ('bot_helper', 'usr_ada', '${"k".repeat(64)}', '${NOW}');
    INSERT INTO conversations (id, kind, last_sequence, created_at)
      VALUES ('cnv_general', 'channel', 0, '${NOW}');
    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
      VALUES ('cnv_general', 'general', 'public', 1, '${NOW}');`);
});

const set = (userId: string, customStatus: CustomStatus, nowMs = T0) =>
  setCustomStatus(sql, { userId, customStatus }, nowMs).status;
const listed = (nowMs = T0) => {
  const result = listCustomStatuses(sql, "usr_ada", nowMs);
  return result.status === "ok" ? result.customStatuses : result.status;
};
const stored = () => db.prepare("SELECT COUNT(*) AS count FROM custom_statuses").get()!.count;

describe("on the server", () => {
  it("holds one for each Member, which a new one replaces", () => {
    expect(set("usr_bob", away)).toBe("ok");
    expect(set("usr_bob", lunch)).toBe("ok");
    expect(listed()).toEqual([{ userId: "usr_bob", customStatus: lunch }]);
    expect(clearCustomStatus(sql, "usr_bob", T0)).toMatchObject({ status: "ok", changed: true });
    expect(clearCustomStatus(sql, "usr_bob", T0)).toMatchObject({ status: "ok", changed: false });
    expect(listed()).toEqual([]);
  });

  it("never gives out one that has ended, and drops it at the next change", () => {
    set("usr_bob", lunch);
    expect(readCustomStatus(sql, "usr_bob", T0 + HOUR - 1)).toEqual(lunch);
    expect(readCustomStatus(sql, "usr_bob", T0 + HOUR)).toBeNull();
    expect(listed(T0 + HOUR)).toEqual([]);
    expect(stored()).toBe(1);
    set("usr_ada", away, T0 + HOUR);
    expect(stored()).toBe(1);
  });

  it("refuses an end that is not ahead, or more than a year ahead", () => {
    const ending = (ms: number) => set("usr_bob", { ...away, endsAt: at(ms) });
    expect([ending(-1), ending(0), ending(CUSTOM_STATUS_MAX_AHEAD_MS + 1)]).toEqual(
      Array(3).fill("invalid_end"),
    );
    expect([ending(1), ending(CUSTOM_STATUS_MAX_AHEAD_MS)]).toEqual(["ok", "ok"]);
  });

  it("is for active people only, whichever code writes", () => {
    expect(set("bot_helper", away)).toBe("forbidden");
    const insert = (id: string) =>
      db.exec(`INSERT INTO custom_statuses (user_id, text, updated_at) VALUES ('${id}', 'x', '${NOW}')`);
    expect(() => insert("bot_helper")).toThrow(/only an active Member/);
    set("usr_bob", away);
    db.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = 'usr_bob'");
    expect(stored()).toBe(0);
    expect(set("usr_bob", away)).toBe("forbidden");
    expect(() => insert("usr_bob")).toThrow(/only an active Member/);
    expect(listCustomStatuses(sql, "usr_bob", T0).status).toBe("forbidden");
    db.exec("UPDATE memberships SET status = 'active' WHERE user_id = 'usr_bob'");
    expect(listed()).toEqual([]);
  });
});

describe("what one may hold", () => {
  const check = (raw: Record<string, unknown>) => {
    const result = validateSetCustomStatusInput(raw);
    return result.ok ? result.values : Object.keys(result.fields);
  };

  it("takes an emoji, a text, or both", () => {
    expect(check({ emoji: "🌴" })).toEqual({ emoji: "🌴", text: "", endsAt: null });
    expect(check({ text: "  At lunch  ", endsAt: NOW })).toEqual({
      emoji: null,
      text: "At lunch",
      endsAt: NOW,
    });
    // 80 characters, not 80 UTF-16 units.
    expect(check({ text: "🌴".repeat(80) })).toMatchObject({ text: "🌴".repeat(80) });
  });

  it.each([
    [{}, ["text"]],
    [{ text: "   " }, ["text"]],
    [{ text: "a".repeat(81) }, ["text"]],
    [{ text: "one\ntwo" }, ["text"]],
    [{ text: "one\u2028two" }, ["text"]],
    [{ text: "bell\u0007" }, ["text"]],
    [{ text: 5 }, ["text"]],
    [{ emoji: "a", text: "x" }, ["emoji"]],
    [{ emoji: "🌴🌴" }, ["emoji"]],
    [{ text: "x", endsAt: "tomorrow" }, ["endsAt"]],
    [{ text: "x", userId: "usr_ada" }, ["userId"]],
  ])("refuses %j", (raw, fields) => {
    expect(check(raw)).toEqual(fields);
  });
});

describe("in the app", () => {
  const bob: MemberDirectoryEntry = {
    id: "usr_bob",
    handle: "bob",
    displayName: "Bob",
    avatar: deriveAvatar("bob", "Bob"),
  };
  const arrive = (customStatus: CustomStatus | null) =>
    parseRealtimeEventJson(JSON.stringify(buildUserUpdatedEvent(bob, customStatus)))!;

  it("follows user.updated, in which no status means none", () => {
    const some = applyEventToCustomStatuses(new Map(), arrive(lunch));
    expect(some.get("usr_bob")).toEqual(lunch);
    expect(applyEventToCustomStatuses(some, arrive(lunch))).toBe(some);
    expect(applyEventToCustomStatuses(some, arrive(null)).size).toBe(0);
    // A tab from before Custom statuses reads an event without one as it always did.
    expect(JSON.stringify(buildUserUpdatedEvent(bob, null))).not.toContain("customStatus");
  });

  it("ignores an event with a status that isn't one", () => {
    for (const customStatus of [null, {}, { ...lunch, by: "x" }, { ...away, text: "a\nb" }]) {
      expect(isCustomStatus(customStatus)).toBe(false);
      const frame = { type: "user.updated", payload: { user: { ...bob, customStatus } } };
      expect(parseRealtimeEventJson(JSON.stringify(frame))).toBeNull();
    }
  });

  it("knows what has ended and what ends next", () => {
    const all = new Map([["usr_ada", away], ["usr_bob", lunch]]);
    expect(nextEndMs(all)).toBe(T0 + HOUR);
    expect(withoutEnded(all, T0 + HOUR - 1)).toBe(all);
    const rest = withoutEnded(all, T0 + HOUR);
    expect([...rest.keys()]).toEqual(["usr_ada"]);
    expect(nextEndMs(rest)).toBeNull();
  });

  it("ends today at midnight, and this week after Sunday, on the clock of the device", () => {
    const wednesday = new Date(2026, 11, 23, 15, 30);
    expect(endOf("30m", wednesday)).toEqual(new Date(2026, 11, 23, 16, 0));
    expect(endOf("today", wednesday)).toEqual(new Date(2026, 11, 24));
    expect(endOf("week", wednesday)).toEqual(new Date(2026, 11, 28));
    expect(endOf("week", new Date(2026, 11, 27, 23))).toEqual(new Date(2026, 11, 28));
    expect(endOf("week", new Date(2026, 11, 28))).toEqual(new Date(2027, 0, 4));
    expect(endOf("never", wednesday)).toBeNull();
  });

  it("describes one by its text, or its emoji without one", () => {
    expect(describeStatus(away, new Date(T0))).toBe("Away");
    expect(describeStatus({ ...away, emoji: "🌴", text: "" }, new Date(T0))).toBe("🌴");
    expect(describeStatus(lunch, new Date(T0))).toMatch(/^At lunch · until /);
  });
});
