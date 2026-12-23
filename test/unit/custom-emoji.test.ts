/** Custom emoji: what a name and a picture may be, and who may add and remove one. */
import type { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import { detectAvatarImageContentType } from "../../src/shared/avatar";
import {
  CUSTOM_EMOJI_MAX_COUNT,
  customEmojiNameIn,
  detectCustomEmojiContentType,
  validateCustomEmojiName,
} from "../../src/shared/custom-emoji";
import { validateSetCustomStatusInput } from "../../src/shared/custom-status";
import { REACTION_EMOJI_MAX_CODE_POINTS, validateReactionEmoji } from "../../src/shared/reactions";
import { parseRealtimeEventJson } from "../../src/shared/realtime";
import { discardPendingAvatar, expirePendingAvatars } from "../../src/worker/domain/avatars";
import {
  addCustomEmoji,
  beginCustomEmojiUpload,
  listCustomEmoji,
  removeCustomEmoji,
  resolveCustomEmojiPicture,
} from "../../src/worker/domain/custom-emoji";
import { measureWorkspaceStorage } from "../../src/worker/domain/local-r2";
import { addReaction, removeReaction } from "../../src/worker/domain/reactions";
import type { DomainSqlStorage } from "../../src/worker/domain/sql-storage";
import { minimalJpegBytes, minimalPngBytes, minimalWebpBytes } from "../harness/avatars";
import { domainSql } from "./support/migrated-sqlite";
import { NOW, NOW_ISO, openStorageWorkspace } from "./support/storage-workspace";

const text = (value: string) => new TextEncoder().encode(value);

describe("a name", () => {
  it.each(["ok", "party_parrot", "c-3po", "a1", "1a", "--a", "a".repeat(30)])("may be %s", (name) => {
    expect(validateCustomEmojiName(name)).toEqual({ ok: true, value: name });
    expect(customEmojiNameIn(`:${name}:`)).toBe(name);
    expect(validateReactionEmoji(`:${name}:`)).toEqual({ ok: true, value: `:${name}:` });
  });

  it.each(["", "a", "12", "_-", "Party", "é1", "a b", "a:b", "a\n", "a".repeat(31)])("may not be %j", (name) => {
    expect(validateCustomEmojiName(name).ok).toBe(false);
    expect(customEmojiNameIn(`:${name}:`)).toBeNull();
  });

  it("counts only with both colons, and nothing around them", () => {
    for (const value of ["parrot", ":parrot", "parrot:", " :parrot:", ":parrot: ", "::parrot::", ":"]) {
      expect(customEmojiNameIn(value), value).toBeNull();
      expect(validateReactionEmoji(value).ok, value).toBe(false);
    }
  });

  it("fits a stored Reaction, though it is longer than any Unicode emoji", () => {
    expect(`:${"a".repeat(30)}:`.length).toBe(32);
    expect(REACTION_EMOJI_MAX_CODE_POINTS).toBeLessThan(32);
  });

  it("is no emoji for a Custom status", () => {
    expect(validateSetCustomStatusInput({ emoji: ":parrot:", text: "Hi" }).ok).toBe(false);
  });
});

describe("a picture", () => {
  it("is known by its first bytes, and only here may it be a GIF", () => {
    expect(detectCustomEmojiContentType(minimalPngBytes())).toBe("image/png");
    expect(detectCustomEmojiContentType(minimalJpegBytes())).toBe("image/jpeg");
    expect(detectCustomEmojiContentType(minimalWebpBytes())).toBe("image/webp");
    for (const gif of ["GIF87a", "GIF89a"]) {
      expect(detectCustomEmojiContentType(text(gif))).toBe("image/gif");
      expect(detectAvatarImageContentType(text(gif))).toBeNull();
    }
    for (const other of ["", "GIF88a", "GIF", "<svg xmlns='http://www.w3.org/2000/svg'/>", "<html>"]) {
      expect(detectCustomEmojiContentType(text(other)), other).toBeNull();
    }
  });
});

describe("the realtime events", () => {
  const customEmoji = { id: "emj_1", name: "parrot", addedBy: { id: "usr_bob", displayName: "Bob" } };
  const parse = (type: string, payload: unknown) =>
    parseRealtimeEventJson(JSON.stringify({ type, payload }));

  it("are read, and refused with anything missing or more", () => {
    const added = { type: "custom-emoji.added", payload: { customEmoji } };
    expect(parse(added.type, added.payload)).toEqual(added);
    expect(parse("custom-emoji.removed", { id: "emj_1" })).toEqual({
      type: "custom-emoji.removed",
      payload: { id: "emj_1" },
    });
    for (const wrong of [
      { ...customEmoji, name: "Parrot" },
      { ...customEmoji, email: "bob@example.test" },
      { ...customEmoji, addedBy: { id: "usr_bob" } },
      { ...customEmoji, id: "" },
    ]) {
      expect(parse("custom-emoji.added", { customEmoji: wrong })).toBeNull();
    }
    expect(parse("custom-emoji.removed", { id: "" })).toBeNull();
  });
});

describe("on the server", () => {
  const LIMITS = { pendingTtlSeconds: 60, maxPendingCount: 2, maxWorkspaceBytes: 1_000_000 };
  const TOGGLES = { maxAttempts: 1000, windowSeconds: 60 };
  let db: DatabaseSync;
  let sql: DomainSqlStorage;

  beforeEach(() => {
    db = openStorageWorkspace();
    sql = domainSql(db);
    db.exec(`
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
      VALUES ('usr_carol', 'carol@example.test', 'carol', 'Carol', 'hash', '${NOW_ISO}', '${NOW_ISO}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
      VALUES ('usr_carol', 'wsp_1', 'member', 'active', '${NOW_ISO}', '${NOW_ISO}');`);
  });

  let next = 0;
  const upload = (userId: string, name: string) => {
    next += 1;
    return { userId, name, id: `emj_${next}`, objectKey: `emjobj_${next}`, byteSize: 100 };
  };
  type Upload = ReturnType<typeof upload>;
  const begin = (input: Upload, limits = LIMITS) => beginCustomEmojiUpload(sql, input, limits, NOW).status;
  const finish = (input: Upload, nowMs = NOW) =>
    addCustomEmoji(sql, { ...input, contentType: "image/gif" }, nowMs).status;
  const add = (userId: string, name: string): string => {
    const input = upload(userId, name);
    expect([begin(input), finish(input)]).toEqual(["reserved", "ok"]);
    return input.id;
  };
  const names = () => {
    const result = listCustomEmoji(sql, "usr_bob");
    return result.status === "ok" ? result.customEmoji.map(({ name }) => name) : result.status;
  };
  const queued = () =>
    db.prepare("SELECT object_key, reason, byte_size FROM avatar_cleanup ORDER BY object_key").all();
  const deactivate = (userId: string) =>
    db.prepare("UPDATE memberships SET status = 'deactivated' WHERE user_id = ?").run(userId);

  it("lists them by name, with who added them", () => {
    add("usr_bob", "zebra");
    const id = add("usr_carol", "ant");
    expect(names()).toEqual(["ant", "zebra"]);
    expect(listCustomEmoji(sql, "usr_bob")).toMatchObject({
      customEmoji: [{ id, name: "ant", addedBy: { id: "usr_carol", displayName: "Carol" } }, {}],
    });
  });

  it("gives a name to the first of two that arrive together, and deletes the other's file", () => {
    const [first, second] = [upload("usr_bob", "parrot"), upload("usr_carol", "parrot")];
    expect([begin(first), begin(second)]).toEqual(["reserved", "reserved"]);
    expect([finish(first), finish(second)]).toEqual(["ok", "name_taken"]);
    expect(queued()).toEqual([{ object_key: second.objectKey, reason: "abandoned", byte_size: 100 }]);
    expect(begin(upload("usr_carol", "parrot"))).toBe("name_taken");
    expect(names()).toEqual(["parrot"]);
  });

  it("stops at 500, also when the last ones arrive together", () => {
    for (let index = 1; index < CUSTOM_EMOJI_MAX_COUNT; index += 1) {
      add("usr_bob", `e${index}`);
    }
    const [first, second] = [upload("usr_bob", "last"), upload("usr_carol", "more")];
    expect([begin(first), begin(second)]).toEqual(["reserved", "reserved"]);
    expect([finish(first), finish(second)]).toEqual(["ok", "too_many"]);
    expect(begin(upload("usr_bob", "more"))).toBe("too_many");
  });

  it("refuses a full Workspace, and too many uploads at once", () => {
    add("usr_bob", "parrot");
    expect(measureWorkspaceStorage(sql).referencedBytes).toBe(100);
    expect(begin(upload("usr_bob", "ant"), { ...LIMITS, maxWorkspaceBytes: 199 })).toBe(
      "workspace_storage_quota_exceeded",
    );
    expect(begin(upload("usr_bob", "ant"), { ...LIMITS, maxWorkspaceBytes: 200 })).toBe("reserved");
    expect(begin(upload("usr_bob", "bee"))).toBe("reserved");
    expect(begin(upload("usr_bob", "cat"))).toBe("too_many_pending");
  });

  it("leaves nothing of an upload that breaks off", () => {
    const [unread, unwritten, silent] = ["one", "two", "three"].map((name) => upload("usr_bob", name));
    begin(unread!);
    discardPendingAvatar(sql, { avatarId: unread!.id, userId: "usr_bob", objectWritten: false }, NOW);
    expect(queued()).toEqual([]);
    begin(unwritten!);
    discardPendingAvatar(sql, { avatarId: unwritten!.id, userId: "usr_bob" }, NOW);
    begin(silent!);
    expect(expirePendingAvatars(sql, NOW + 60_000)).toBe(1);
    expect(queued().map((row) => row.object_key)).toEqual([unwritten!.objectKey, silent!.objectKey].sort());
    expect(finish(silent!, NOW + 60_000)).toBe("expired");
    expect(names()).toEqual([]);
  });

  it("is removed by whoever added it or an Admin, and by nobody else", () => {
    const id = add("usr_bob", "parrot");
    const objectKey = `emjobj_${next}`;
    const remove = (userId: string) => removeCustomEmoji(sql, { userId, id }, NOW).status;
    expect(remove("usr_carol")).toBe("not_allowed");
    expect(resolveCustomEmojiPicture(sql, { actingUserId: "usr_carol", id })).toEqual({
      status: "ok",
      objectKey,
      contentType: "image/gif",
    });
    expect(remove("usr_bob")).toBe("ok");
    expect(remove("usr_bob")).toBe("not_found");
    expect(resolveCustomEmojiPicture(sql, { actingUserId: "usr_carol", id }).status).toBe("not_found");
    expect(queued()).toEqual([{ object_key: objectKey, reason: "removed", byte_size: 100 }]);
    expect(measureWorkspaceStorage(sql)).toEqual({ referencedBytes: 0, queuedBytes: 100 });
    // Its name is free again, with an ID of its own.
    expect(add("usr_carol", "parrot")).not.toBe(id);
  });

  it("stays when the Membership of whoever added it ends, and an Admin can remove it", () => {
    const id = add("usr_bob", "parrot");
    const late = upload("usr_bob", "late");
    begin(late);
    deactivate("usr_bob");
    expect(listCustomEmoji(sql, "usr_carol")).toMatchObject({
      customEmoji: [{ addedBy: { displayName: "Bob" } }],
    });
    expect(finish(late)).toBe("forbidden");
    expect(begin(upload("usr_bob", "new"))).toBe("forbidden");
    expect(listCustomEmoji(sql, "usr_bob").status).toBe("forbidden");
    expect(resolveCustomEmojiPicture(sql, { actingUserId: "usr_bob", id }).status).toBe("forbidden");
    expect(removeCustomEmoji(sql, { userId: "usr_bob", id }, NOW).status).toBe("forbidden");
    expect(removeCustomEmoji(sql, { userId: "usr_alice", id }, NOW).status).toBe("ok");
  });

  const react = (userId: string, emoji: string) =>
    addReaction(sql, { actingUserId: userId, messageId: "msg_1", emoji }, TOGGLES, NOW).status;
  const takeBack = (userId: string, emoji: string) =>
    removeReaction(sql, { actingUserId: userId, messageId: "msg_1", emoji }, TOGGLES, NOW);

  it("can be a Reaction only while it exists; those there are stay, and their owners can take them back", () => {
    db.exec(`INSERT INTO channel_members (conversation_id, user_id, joined_at)
             VALUES ('cnv_general', 'usr_carol', '${NOW_ISO}')`);
    expect(react("usr_bob", ":parrot:")).toBe("unknown_emoji");
    const id = add("usr_bob", "parrot");
    expect(react("usr_bob", ":parrot:")).toBe("ok");
    removeCustomEmoji(sql, { userId: "usr_bob", id }, NOW);
    expect(react("usr_carol", ":parrot:")).toBe("unknown_emoji");
    expect(takeBack("usr_carol", ":parrot:")).toMatchObject({
      changed: false,
      message: { reactions: [{ emoji: ":parrot:", count: 1 }] },
    });
    expect(takeBack("usr_bob", ":parrot:")).toMatchObject({ changed: true, message: { reactions: [] } });
    expect(react("usr_bob", ":parrot:")).toBe("unknown_emoji");
  });

  it("counts toward the 50 different Reactions of a Message", () => {
    const insert = db.prepare(
      "INSERT INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at) VALUES ('msg_1', 'cnv_general', 'usr_alice', ?, ?)",
    );
    for (let index = 0; index < 50; index += 1) {
      insert.run(String.fromCodePoint(0x1f600 + index), NOW_ISO);
    }
    add("usr_bob", "parrot");
    expect(react("usr_bob", ":parrot:")).toBe("reaction_limit_reached");
  });

  it("is kept to its form by the database itself", () => {
    add("usr_bob", "parrot");
    const reaction = (emoji: string) => () =>
      db
        .prepare(
          "INSERT INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at) VALUES ('msg_1', 'cnv_general', 'usr_alice', ?, ?)",
        )
        .run(emoji, NOW_ISO);
    for (const emoji of [":nobody:", ":parrot", "::parrot::", ":Parrot:", ":"]) {
      expect(reaction(emoji), emoji).toThrow(/no Custom emoji has this name/);
    }
    expect(reaction(":parrot:")).not.toThrow();
    const named = (name: string, contentType = "image/png") => () =>
      db
        .prepare(
          `INSERT INTO custom_emoji (id, name, object_key, content_type, byte_size, added_by, created_at)
           VALUES (?, ?, ?, ?, 1, 'usr_bob', ?)`,
        )
        .run(`x_${name}`, name, `k_${name}`, contentType, NOW_ISO);
    for (const name of ["parrot", "a", "12", "Party", "a b", "é1a", "a".repeat(31)]) {
      expect(named(name), name).toThrow();
    }
    expect(named("vector", "image/svg+xml")).toThrow();
    expect(named("fine")).not.toThrow();
  });
});
