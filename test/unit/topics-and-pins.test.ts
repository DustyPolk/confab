import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { MAX_PINS_PER_CONVERSATION } from "../../src/shared/api";
import { buildPinUpdatedEvent, parseRealtimeEvent } from "../../src/shared/realtime";
import {
  CHANNEL_TOPIC_MAX_LENGTH,
  validateChannelTopicInput,
  validatePinMessageInput,
} from "../../src/shared/validation";
import {
  createChannel,
  listJoinedChannels,
  listPublicChannels,
  updateChannelTopic,
} from "../../src/worker/domain/channels";
import { buildConversationSummaryForUser } from "../../src/worker/domain/conversations";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { deleteMessage, editMessage, sendMessage } from "../../src/worker/domain/messages";
import { listConversationPins, pinMessage, unpinMessage } from "../../src/worker/domain/pins";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { sendReply } from "../../src/worker/domain/threads";
import { MIGRATIONS } from "../../src/worker/migrations";

function createTestSql(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = statement.all(...params) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) {
              throw new Error(`Expected 1 row, received ${rows.length}`);
            }
            return rows[0]!;
          },
        };
      }
      statement.run(...params);
      return {
        toArray: () => [] as T[],
        one: () => {
          throw new Error("Statement did not return a row");
        },
      };
    },
  };
  return { db, sql };
}

function seedWorkspace(db: DatabaseSync): {
  adminId: string;
  memberId: string;
  deactivatedId: string;
  generalId: string;
} {
  const now = "2026-12-18T00:00:00.000Z";
  db.prepare("INSERT INTO workspace (id, name, created_at, updated_at) VALUES ('wsp_1', 'Test WS', ?, ?)").run(
    now,
    now,
  );
  const insertUser = db.prepare(
    `INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'hash', ?, ?)`,
  );
  const insertMembership = db.prepare(
    `INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
     VALUES (?, 'wsp_1', ?, ?, ?, ?)`,
  );
  insertUser.run("usr_admin", "admin@example.test", "admin", "Admin User", now, now);
  insertMembership.run("usr_admin", "admin", "active", now, now);
  insertUser.run("usr_member", "member@example.test", "member", "Member User", now, now);
  insertMembership.run("usr_member", "member", "active", now, now);
  insertUser.run("usr_deact", "deact@example.test", "deact", "Deactivated User", now, now);
  insertMembership.run("usr_deact", "member", "deactivated", now, now);

  db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES ('cnv_general', 'channel', 0, ?)").run(
    now,
  );
  db.prepare(
    "INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES ('cnv_general', 'general', 'public', 1, ?)",
  ).run(now);
  const joinGeneral = db.prepare(
    "INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES ('cnv_general', ?, ?)",
  );
  joinGeneral.run("usr_admin", now);
  joinGeneral.run("usr_member", now);

  return {
    adminId: "usr_admin",
    memberId: "usr_member",
    deactivatedId: "usr_deact",
    generalId: "cnv_general",
  };
}

describe("Channel topic validation", () => {
  it("trims valid topics, normalizes empty/whitespace strings to null, and counts Unicode code points", () => {
    expect(CHANNEL_TOPIC_MAX_LENGTH).toBe(250);
    expect(validateChannelTopicInput({ topic: "  Sprint 12 rollout & ops  " })).toEqual({
      ok: true,
      values: { topic: "Sprint 12 rollout & ops" },
    });
    expect(validateChannelTopicInput({ topic: null })).toEqual({
      ok: true,
      values: { topic: null },
    });
    expect(validateChannelTopicInput({ topic: "" })).toEqual({
      ok: true,
      values: { topic: null },
    });
    expect(validateChannelTopicInput({ topic: "   \t  " })).toEqual({
      ok: true,
      values: { topic: null },
    });
    // 250 surrogate-pair emoji code points (500 UTF-16 code units) are allowed, matching SQLite length().
    const emoji250 = "🚀".repeat(250);
    expect(validateChannelTopicInput({ topic: emoji250 })).toEqual({
      ok: true,
      values: { topic: emoji250 },
    });
  });

  it("rejects topics exceeding 250 code points, control chars, wrong types, missing topic, and unknown fields", () => {
    const tooLong = validateChannelTopicInput({ topic: "🚀".repeat(251) });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(Object.keys(tooLong.fields)).toEqual(["topic"]);
    }

    const withNewline = validateChannelTopicInput({ topic: "line one\nline two" });
    expect(withNewline.ok).toBe(false);
    if (!withNewline.ok) {
      expect(Object.keys(withNewline.fields)).toEqual(["topic"]);
    }

    const missing = validateChannelTopicInput({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(Object.keys(missing.fields)).toEqual(["topic"]);
    }

    const wrongType = validateChannelTopicInput({ topic: 123 });
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) {
      expect(Object.keys(wrongType.fields)).toEqual(["topic"]);
    }

    const extraFields = validateChannelTopicInput({
      topic: "Release coordination",
      slug: "renamed",
      secretField: "SUPER_SECRET_VALUE",
    });
    expect(extraFields.ok).toBe(false);
    if (!extraFields.ok) {
      expect(Object.keys(extraFields.fields).sort()).toEqual(["secretField", "slug"]);
      expect(JSON.stringify(extraFields.fields)).not.toContain("SUPER_SECRET_VALUE");
    }
  });
});

describe("Pin message validation", () => {
  it("accepts a trimmed non-empty messageId and rejects missing, blank, or extra fields", () => {
    expect(MAX_PINS_PER_CONVERSATION).toBe(25);
    expect(validatePinMessageInput({ messageId: "  msg_123  " })).toEqual({
      ok: true,
      values: { messageId: "msg_123" },
    });

    for (const raw of [{}, { messageId: "" }, { messageId: "   " }, { messageId: 42 }, { messageId: null }]) {
      const result = validatePinMessageInput(raw);
      expect(result.ok, JSON.stringify(raw)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["messageId"]);
      }
    }

    const extra = validatePinMessageInput({
      messageId: "msg_123",
      pinnedBy: "usr_spoof",
    });
    expect(extra.ok).toBe(false);
    if (!extra.ok) {
      expect(Object.keys(extra.fields)).toEqual(["pinnedBy"]);
      expect(JSON.stringify(extra.fields)).not.toContain("usr_spoof");
    }
  });
});

describe("pin.updated realtime events", () => {
  it("builds and parses valid pin.updated envelopes and rejects malformed payloads", () => {
    const pinned = buildPinUpdatedEvent({
      conversationId: "cnv_room",
      action: "pinned",
      messageId: "msg_1",
      pinCount: 3,
    });
    expect(pinned).toEqual({
      type: "pin.updated",
      payload: {
        conversationId: "cnv_room",
        action: "pinned",
        messageId: "msg_1",
        pinCount: 3,
      },
    });
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(pinned)))).toEqual(pinned);

    const unpinned = buildPinUpdatedEvent({
      conversationId: "cnv_room",
      action: "unpinned",
      messageId: "msg_1",
      pinCount: 0,
    });
    expect(parseRealtimeEvent(JSON.parse(JSON.stringify(unpinned)))).toEqual(unpinned);

    const badPayloads: unknown[] = [
      {},
      { conversationId: "", action: "pinned", messageId: "msg_1", pinCount: 1 },
      { conversationId: "cnv_room", action: "toggled", messageId: "msg_1", pinCount: 1 },
      { conversationId: "cnv_room", action: "pinned", messageId: "", pinCount: 1 },
      { conversationId: "cnv_room", action: "pinned", messageId: "msg_1", pinCount: -1 },
      { conversationId: "cnv_room", action: "pinned", messageId: "msg_1", pinCount: 1.5 },
      { conversationId: "cnv_room", action: "pinned", messageId: "msg_1", pinCount: "1" },
      {
        conversationId: "cnv_room",
        action: "pinned",
        messageId: "msg_1",
        pinCount: 1,
        extra: true,
      },
    ];
    for (const payload of badPayloads) {
      expect(parseRealtimeEvent({ type: "pin.updated", payload }), JSON.stringify(payload)).toBeNull();
    }
  });
});

describe("updateChannelTopic domain rules", () => {
  const generousLimit = { maxAttempts: 20, windowSeconds: 900 };

  it("enforces Admin-only on #general, membership on other Channels, ADR-0003 on private Channels, and rate limiting", () => {
    const { db, sql } = createTestSql();
    try {
      const { adminId, memberId, deactivatedId, generalId } = seedWorkspace(db);
      const nowMs = Date.parse("2026-12-18T01:00:00.000Z");

      // Create one public Channel (owned by Admin) and one private Channel (owned by Member).
      const pub = createChannel(
        sql,
        {
          actingUserId: adminId,
          channelId: "cnv_pub",
          slug: "engineering",
          visibility: "public",
          maxAttempts: 20,
          windowSeconds: 900,
        },
        nowMs,
      );
      expect(pub.status).toBe("created");
      const priv = createChannel(
        sql,
        {
          actingUserId: memberId,
          channelId: "cnv_priv",
          slug: "secret-ops",
          visibility: "private",
          maxAttempts: 20,
          windowSeconds: 900,
        },
        nowMs,
      );
      expect(priv.status).toBe("created");

      // Non-Admin cannot edit #general topic.
      expect(
        updateChannelTopic(
          sql,
          { actingUserId: memberId, channelId: generalId, topic: "Member hijack" },
          generousLimit,
          nowMs,
        ),
      ).toEqual({ status: "admin_required" });

      // Admin can set and clear #general topic.
      const setGeneral = updateChannelTopic(
        sql,
        { actingUserId: adminId, channelId: generalId, topic: "Company announcements" },
        generousLimit,
        nowMs + 1000,
      );
      expect(setGeneral).toEqual({
        status: "updated",
        changed: true,
        channel: {
          id: generalId,
          slug: "general",
          visibility: "public",
          isGeneral: true,
          joined: true,
          topic: "Company announcements",
          archivedAt: null,
          previousSlugs: [],
        },
      });
      expect(listPublicChannels(sql, { actingUserId: memberId })).toEqual({
        status: "ok",
        channels: [
          expect.objectContaining({ id: generalId, topic: "Company announcements" }),
          expect.objectContaining({ id: "cnv_pub", topic: null }),
        ],
      });
      expect(buildConversationSummaryForUser(sql, generalId, memberId)?.channel?.topic).toBe(
        "Company announcements",
      );

      // Clear back to null.
      const clearGeneral = updateChannelTopic(
        sql,
        { actingUserId: adminId, channelId: generalId, topic: null },
        generousLimit,
        nowMs + 2000,
      );
      expect(clearGeneral).toEqual({
        status: "updated",
        changed: true,
        channel: expect.objectContaining({ id: generalId, topic: null }),
      });

      // Unjoined Member on public Channel gets member_required.
      expect(
        updateChannelTopic(
          sql,
          { actingUserId: memberId, channelId: "cnv_pub", topic: "Unjoined edit" },
          generousLimit,
          nowMs + 3000,
        ),
      ).toEqual({ status: "member_required" });

      // Non-member Admin on private Channel gets not_found (ADR-0003).
      expect(
        updateChannelTopic(
          sql,
          { actingUserId: adminId, channelId: "cnv_priv", topic: "Admin snoop" },
          generousLimit,
          nowMs + 4000,
        ),
      ).toEqual({ status: "not_found" });

      // Joined Member on private Channel can edit its topic.
      const setPriv = updateChannelTopic(
        sql,
        { actingUserId: memberId, channelId: "cnv_priv", topic: "Incident response" },
        generousLimit,
        nowMs + 5000,
      );
      expect(setPriv).toEqual({
        status: "updated",
        changed: true,
        channel: {
          id: "cnv_priv",
          slug: "secret-ops",
          visibility: "private",
          isGeneral: false,
          joined: true,
          topic: "Incident response",
          archivedAt: null,
          previousSlugs: [],
        },
      });
      expect(listJoinedChannels(sql, memberId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "cnv_priv", topic: "Incident response" }),
        ]),
      );

      // Idempotent same-value update sets changed: false.
      const samePriv = updateChannelTopic(
        sql,
        { actingUserId: memberId, channelId: "cnv_priv", topic: "Incident response" },
        generousLimit,
        nowMs + 6000,
      );
      expect(samePriv).toEqual({
        status: "updated",
        changed: false,
        channel: expect.objectContaining({ id: "cnv_priv", topic: "Incident response" }),
      });

      // Deactivated User gets forbidden; unknown Channel gets not_found.
      expect(
        updateChannelTopic(
          sql,
          { actingUserId: deactivatedId, channelId: generalId, topic: "Nope" },
          generousLimit,
          nowMs + 7000,
        ),
      ).toEqual({ status: "forbidden" });
      expect(
        updateChannelTopic(
          sql,
          { actingUserId: adminId, channelId: "cnv_missing", topic: "Nope" },
          generousLimit,
          nowMs + 8000,
        ),
      ).toEqual({ status: "not_found" });

      // Rate limit kicks in after maxAttempts in window.
      const tightLimit = { maxAttempts: 1, windowSeconds: 60 };
      const r1 = updateChannelTopic(
        sql,
        { actingUserId: adminId, channelId: "cnv_pub", topic: "One" },
        tightLimit,
        nowMs + 100_000,
      );
      expect(r1.status).toBe("updated");
      const r2 = updateChannelTopic(
        sql,
        { actingUserId: adminId, channelId: "cnv_pub", topic: "Two" },
        tightLimit,
        nowMs + 101_000,
      );
      expect(r2).toEqual({ status: "rate_limited", retryAfterSeconds: 59 });
    } finally {
      db.close();
    }
  });
});

describe("Conversation pins domain rules", () => {
  const generousLimit = { maxAttempts: 100, windowSeconds: 60 };

  it("pins roots and Replies newest-first, enforces idempotency, 25-pin cap, Tombstone auto-unpin, ADR-0003, deactivated DMs, and rate limits", () => {
    const { db, sql } = createTestSql();
    try {
      const { adminId, memberId, deactivatedId, generalId } = seedWorkspace(db);
      const nowMs = Date.parse("2026-12-18T02:00:00.000Z");

      // Private Channel owned by Member (Admin is not a member).
      const priv = createChannel(
        sql,
        {
          actingUserId: memberId,
          channelId: "cnv_priv",
          slug: "priv-pins",
          visibility: "private",
          maxAttempts: 20,
          windowSeconds: 900,
        },
        nowMs,
      );
      expect(priv.status).toBe("created");

      // Send root + Reply in #general, and a root in private Channel.
      const root1 = sendMessage(
        sql,
        {
          actingUserId: adminId,
          conversationId: generalId,
          messageId: "msg_root_1",
          body: "Pinned runbook",
          attachmentIds: [],
          clientMessageId: "cid_root_1",
        },
        generousLimit,
        nowMs + 1000,
      );
      expect(root1.status).toBe("created");

      const reply1 = sendReply(
        sql,
        {
          actingUserId: memberId,
          conversationId: generalId,
          rootMessageId: "msg_root_1",
          messageId: "msg_reply_1",
          body: "Key follow-up answer",
          attachmentIds: [],
          clientMessageId: "cid_reply_1",
        },
        generousLimit,
        nowMs + 2000,
      );
      expect(reply1.status).toBe("created");

      const privMsg = sendMessage(
        sql,
        {
          actingUserId: memberId,
          conversationId: "cnv_priv",
          messageId: "msg_priv_1",
          body: "Private note",
          attachmentIds: [],
          clientMessageId: "cid_priv_1",
        },
        generousLimit,
        nowMs + 3000,
      );
      expect(privMsg.status).toBe("created");

      // Pin root first, then Reply; list returns newest-pinned-first with rootSequence for Reply.
      const p1 = pinMessage(
        sql,
        { actingUserId: adminId, conversationId: generalId, messageId: "msg_root_1" },
        generousLimit,
        nowMs + 4000,
      );
      expect(p1.status).toBe("pinned");
      if (p1.status === "pinned") {
        expect(p1.pinCount).toBe(1);
        expect(p1.pin.rootSequence).toBeNull();
        expect(p1.pin.pinnedBy).toEqual(
          expect.objectContaining({ id: adminId, handle: "admin", displayName: "Admin User" }),
        );
        expect("email" in p1.pin.pinnedBy).toBe(false);
      }

      const p2 = pinMessage(
        sql,
        { actingUserId: memberId, conversationId: generalId, messageId: "msg_reply_1" },
        generousLimit,
        nowMs + 5000,
      );
      expect(p2.status).toBe("pinned");
      if (p2.status === "pinned") {
        expect(p2.pinCount).toBe(2);
        expect(p2.pin.rootSequence).toBe(1);
      }

      // Idempotent re-pin returns already_pinned without altering count or timestamp.
      const p2Repeat = pinMessage(
        sql,
        { actingUserId: adminId, conversationId: generalId, messageId: "msg_reply_1" },
        generousLimit,
        nowMs + 6000,
      );
      expect(p2Repeat.status).toBe("already_pinned");
      if (p2Repeat.status === "already_pinned") {
        expect(p2Repeat.pinCount).toBe(2);
        expect(p2Repeat.pin.pinnedBy.id).toBe(memberId);
      }

      // Edit a pinned Message -> GET pins immediately shows updated body.
      const edited = editMessage(
        sql,
        { actingUserId: adminId, messageId: "msg_root_1", body: "Updated runbook v2" },
        generousLimit,
        nowMs + 7000,
      );
      expect(edited.status).toBe("edited");

      const listed = listConversationPins(sql, {
        actingUserId: memberId,
        conversationId: generalId,
      });
      expect(listed.status).toBe("ok");
      if (listed.status === "ok") {
        expect(listed.pins.map((p) => p.message.id)).toEqual(["msg_reply_1", "msg_root_1"]);
        expect(listed.pins[0]?.rootSequence).toBe(1);
        expect(listed.pins[1]?.message.body).toBe("Updated runbook v2");
      }

      // Cross-Conversation foreign Message rejected with message_not_found.
      expect(
        pinMessage(
          sql,
          { actingUserId: memberId, conversationId: generalId, messageId: "msg_priv_1" },
          generousLimit,
          nowMs + 8000,
        ),
      ).toEqual({ status: "message_not_found" });

      // ADR-0003: Admin cannot read or pin in private Channel they don't belong to.
      expect(
        listConversationPins(sql, { actingUserId: adminId, conversationId: "cnv_priv" }),
      ).toEqual({ status: "not_found" });
      expect(
        pinMessage(
          sql,
          { actingUserId: adminId, conversationId: "cnv_priv", messageId: "msg_priv_1" },
          generousLimit,
          nowMs + 8500,
        ),
      ).toEqual({ status: "not_found" });

      // Deleting a pinned Message removes its Pin atomically and reports remaining pinCount.
      const delReply = deleteMessage(
        sql,
        { actingUserId: memberId, messageId: "msg_reply_1" },
        nowMs + 9000,
      );
      expect(delReply.status).toBe("deleted");
      if (delReply.status === "deleted") {
        expect(delReply.unpinnedPinCount).toBe(1);
      }
      // Pinning or unpinning a Tombstone returns message_deleted.
      expect(
        pinMessage(
          sql,
          { actingUserId: adminId, conversationId: generalId, messageId: "msg_reply_1" },
          generousLimit,
          nowMs + 9500,
        ),
      ).toEqual({ status: "message_deleted" });
      expect(
        unpinMessage(
          sql,
          { actingUserId: adminId, conversationId: generalId, messageId: "msg_reply_1" },
          generousLimit,
          nowMs + 9600,
        ),
      ).toEqual({ status: "message_deleted" });

      // Deleting an unpinned Message reports unpinnedPinCount: null.
      const unpinnedMsg = sendMessage(
        sql,
        {
          actingUserId: adminId,
          conversationId: generalId,
          messageId: "msg_unpinned",
          body: "Ephemeral",
          attachmentIds: [],
          clientMessageId: "cid_unpinned",
        },
        generousLimit,
        nowMs + 10_000,
      );
      expect(unpinnedMsg.status).toBe("created");
      const delUnpinned = deleteMessage(
        sql,
        { actingUserId: adminId, messageId: "msg_unpinned" },
        nowMs + 10_500,
      );
      expect(delUnpinned.status).toBe("deleted");
      if (delUnpinned.status === "deleted") {
        expect(delUnpinned.unpinnedPinCount).toBeNull();
      }

      // Unpin idempotency: first removes (removed: true), second is no-op (removed: false).
      const u1 = unpinMessage(
        sql,
        { actingUserId: adminId, conversationId: generalId, messageId: "msg_root_1" },
        generousLimit,
        nowMs + 11_000,
      );
      expect(u1).toEqual({ status: "ok", removed: true, messageId: "msg_root_1", pinCount: 0 });
      const u2 = unpinMessage(
        sql,
        { actingUserId: adminId, conversationId: generalId, messageId: "msg_root_1" },
        generousLimit,
        nowMs + 11_500,
      );
      expect(u2).toEqual({ status: "ok", removed: false, messageId: "msg_root_1", pinCount: 0 });

      // 25-pin cap in #general.
      for (let index = 1; index <= MAX_PINS_PER_CONVERSATION + 1; index += 1) {
        const msgId = `msg_cap_${index}`;
        const sent = sendMessage(
          sql,
          {
            actingUserId: adminId,
            conversationId: generalId,
            messageId: msgId,
            body: `Pin #${index}`,
            attachmentIds: [],
            clientMessageId: `cid_cap_${index}`,
          },
          generousLimit,
          nowMs + 20_000 + index * 10,
        );
        expect(sent.status).toBe("created");
        const pinned = pinMessage(
          sql,
          { actingUserId: adminId, conversationId: generalId, messageId: msgId },
          generousLimit,
          nowMs + 30_000 + index * 10,
        );
        if (index <= MAX_PINS_PER_CONVERSATION) {
          expect(pinned.status).toBe("pinned");
        } else {
          expect(pinned).toEqual({ status: "pin_limit_reached" });
        }
      }

      // DM with a subsequently deactivated participant: reads stay allowed, mutations return dm_participant_not_active.
      const dm = sendDirectMessage(
        sql,
        {
          actingUserId: adminId,
          recipientUserIds: [memberId],
          conversationId: "cnv_dm",
          messageId: "msg_dm_1",
          body: "Important DM note",
          attachmentIds: [],
          clientMessageId: "cid_dm_1",
        },
        generousLimit,
        nowMs + 40_000,
      );
      expect(dm.status).toBe("created");
      const dmPin = pinMessage(
        sql,
        { actingUserId: adminId, conversationId: "cnv_dm", messageId: "msg_dm_1" },
        generousLimit,
        nowMs + 41_000,
      );
      expect(dmPin.status).toBe("pinned");
      // Deactivate memberId.
      db.prepare("UPDATE memberships SET status = 'deactivated' WHERE user_id = ?").run(memberId);
      const dmPinsRead = listConversationPins(sql, {
        actingUserId: adminId,
        conversationId: "cnv_dm",
      });
      expect(dmPinsRead.status).toBe("ok");
      if (dmPinsRead.status === "ok") {
        expect(dmPinsRead.pins).toHaveLength(1);
      }
      expect(
        pinMessage(
          sql,
          { actingUserId: adminId, conversationId: "cnv_dm", messageId: "msg_dm_1" },
          generousLimit,
          nowMs + 42_000,
        ),
      ).toEqual({ status: "dm_participant_not_active" });
      expect(
        unpinMessage(
          sql,
          { actingUserId: adminId, conversationId: "cnv_dm", messageId: "msg_dm_1" },
          generousLimit,
          nowMs + 42_500,
        ),
      ).toEqual({ status: "dm_participant_not_active" });
      // Deactivated user gets forbidden.
      expect(
        listConversationPins(sql, { actingUserId: deactivatedId, conversationId: generalId }),
      ).toEqual({ status: "forbidden" });

      // Rate limit enforcement.
      const tight = { maxAttempts: 1, windowSeconds: 60 };
      const rl1 = unpinMessage(
        sql,
        { actingUserId: adminId, conversationId: generalId, messageId: "msg_cap_1" },
        tight,
        nowMs + 200_000,
      );
      expect(rl1.status).toBe("ok");
      const rl2 = unpinMessage(
        sql,
        { actingUserId: adminId, conversationId: generalId, messageId: "msg_cap_2" },
        tight,
        nowMs + 201_000,
      );
      expect(rl2).toEqual({ status: "rate_limited", retryAfterSeconds: 59 });
    } finally {
      db.close();
    }
  });
});
