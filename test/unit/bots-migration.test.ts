/** What Migration 37 holds for bots whichever code writes. */
import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import { MIGRATIONS } from "../../src/worker/migrations";

const NOW = "2026-12-20T12:00:00.000Z";
const LATER = "2026-12-21T12:00:00.000Z";
const KEY = "k".repeat(64);

let db: DatabaseSync;

/** Ada the Admin and Bob, with Bob's bot in `#general`, a public and a private Channel. */
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const { statements } of MIGRATIONS) {
    for (const statement of statements) db.exec(statement);
  }
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_test', 'Bot Workspace', '${NOW}', '${NOW}');
    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW}', '${NOW}'),
      ('bot_helper', 'bot_helper@bot.invalid', 'helper', 'Helper', '!', '${NOW}', '${NOW}');
    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_ada', 'wsp_test', 'admin', 'active', '${NOW}', '${NOW}'),
      ('usr_bob', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}'),
      ('bot_helper', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}');
    INSERT INTO bots (id, created_by, token_hash, created_at)
    VALUES ('bot_helper', 'usr_bob', '${KEY}', '${NOW}');
    INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
      ('cnv_general', 'channel', 0, '${NOW}'),
      ('cnv_open', 'channel', 0, '${NOW}'),
      ('cnv_secret', 'channel', 0, '${NOW}'),
      ('cnv_dm', 'dm', 0, '${NOW}');
    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
      ('cnv_general', 'general', 'public', 1, '${NOW}'),
      ('cnv_open', 'open', 'public', 0, '${NOW}'),
      ('cnv_secret', 'secret', 'private', 0, '${NOW}');
  `);
  for (const channel of ["cnv_general", "cnv_open", "cnv_secret"]) {
    join(channel, "usr_bob");
    join(channel, "bot_helper");
  }
});

function join(channel: string, user: string): void {
  db.prepare("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)").run(
    channel,
    user,
    NOW,
  );
}

const leave = (channel: string, user: string) =>
  db.prepare("DELETE FROM channel_members WHERE conversation_id = ? AND user_id = ?").run(channel, user);

const setStatus = (user: string, status: string) =>
  db.prepare("UPDATE memberships SET status = ?, updated_at = ? WHERE user_id = ?").run(status, LATER, user);

const channelsOfBot = () =>
  db
    .prepare("SELECT conversation_id FROM channel_members WHERE user_id = 'bot_helper' ORDER BY 1")
    .all()
    .map((row) => row.conversation_id);

const bot = () =>
  db
    .prepare(
      `SELECT b.token_hash, m.status FROM bots b JOIN memberships m ON m.user_id = b.id
        WHERE b.id = 'bot_helper'`,
    )
    .get();

describe("a bot and its maker", () => {
  it("is in a Channel only while its maker is", () => {
    leave("cnv_secret", "usr_bob");
    expect(channelsOfBot()).toEqual(["cnv_general", "cnv_open"]);
    expect(() => join("cnv_secret", "bot_helper")).toThrow("a Channel its maker is in");
  });

  it("can be taken out of #general, which its maker can't", () => {
    leave("cnv_general", "bot_helper");
    expect(channelsOfBot()).toEqual(["cnv_open", "cnv_secret"]);
    expect(() => leave("cnv_general", "usr_bob")).toThrow("#general membership cannot be removed");
  });

  it("stops for good, everywhere, when its maker is deactivated", () => {
    setStatus("usr_bob", "deactivated");
    expect(bot()).toEqual({ token_hash: null, status: "deactivated" });
    expect(channelsOfBot()).toEqual([]);

    setStatus("usr_bob", "active");
    expect(bot()).toEqual({ token_hash: null, status: "deactivated" });
    expect(() => setStatus("bot_helper", "active")).toThrow("cannot be an Admin or start again");
  });

  it("loses its key and every Channel when it is stopped", () => {
    setStatus("bot_helper", "deactivated");
    expect(bot()).toEqual({ token_hash: null, status: "deactivated" });
    expect(channelsOfBot()).toEqual([]);
  });

  it("loses its key, and nothing else, when its maker's password changes", () => {
    db.exec("UPDATE users SET password_hash = 'other' WHERE id = 'usr_bob'");
    expect(bot()).toEqual({ token_hash: null, status: "active" });
    expect(channelsOfBot()).toHaveLength(3);
  });
});

describe("what is only for people", () => {
  it.each([
    [
      "a session",
      `INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at)
       VALUES ('ses_1', 'bot_helper', '${KEY}', '${NOW}', '${NOW}', '${LATER}')`,
      "a bot cannot sign in",
    ],
    [
      "a reset link",
      `INSERT INTO password_resets (id, user_id, token_hash, created_by, created_at, expires_at)
       VALUES ('rst_1', 'bot_helper', '${KEY}', 'usr_ada', '${NOW}', '${LATER}')`,
      "a bot has no password",
    ],
    [
      "a DM",
      `INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at)
       VALUES ('cnv_dm', 'bot_helper', 'usr_bob', '${NOW}')`,
      "a bot cannot be in a DM",
    ],
    [
      "a group DM",
      "INSERT INTO group_dm_participants (conversation_id, user_id) VALUES ('cnv_dm', 'bot_helper')",
      "a bot cannot be in a DM",
    ],
    [
      "the Admin role",
      "UPDATE memberships SET role = 'admin' WHERE user_id = 'bot_helper'",
      "a bot cannot be an Admin",
    ],
    [
      "a bot of its own",
      `INSERT INTO bots (id, created_by, token_hash, created_at)
       VALUES ('usr_ada', 'bot_helper', NULL, '${NOW}')`,
      "a bot cannot make bots",
    ],
  ])("refuses a bot %s", (_, statement, message) => {
    expect(() => db.exec(statement)).toThrow(message);
  });
});
