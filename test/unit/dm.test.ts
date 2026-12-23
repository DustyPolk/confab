import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  directMessageCounterpartId,
  isDirectMessageParticipant,
  resolveDirectMessagePair,
} from "../../src/shared/dm";
import {
  DIRECT_MESSAGE_NEW_PATH,
  dmConversationPath,
  parseDirectMessagePath,
} from "../../src/shared/routes";
import { isCompatibleMessageReplay } from "../../src/shared/messages";
import { validateSendDirectMessageInput } from "../../src/shared/validation";
import {
  checkConversationAccess,
  checkConversationPostAccess,
} from "../../src/worker/domain/conversation-access";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

describe("1:1 DM participant pairs", () => {
  it("canonicalizes an unordered pair regardless of which participant acts", () => {
    expect(resolveDirectMessagePair("usr_a", "usr_b")).toEqual({
      ok: true,
      pair: { userLowId: "usr_a", userHighId: "usr_b" },
    });
    expect(resolveDirectMessagePair("usr_b", "usr_a")).toEqual({
      ok: true,
      pair: { userLowId: "usr_a", userHighId: "usr_b" },
    });
    // Ordering is by ID, not creation or acting order.
    expect(resolveDirectMessagePair("usr_z", "usr_a")).toEqual({
      ok: true,
      pair: { userLowId: "usr_a", userHighId: "usr_z" },
    });
    expect(resolveDirectMessagePair("usr_c", "usr_b")).toEqual({
      ok: true,
      pair: { userLowId: "usr_b", userHighId: "usr_c" },
    });
  });

  it("rejects a self-DM pair", () => {
    expect(resolveDirectMessagePair("usr_a", "usr_a")).toEqual({
      ok: false,
      reason: "self_dm",
    });
  });

  it("derives participants and the counterpart only for the fixed pair", () => {
    const pair = { userLowId: "usr_a", userHighId: "usr_b" };
    expect(isDirectMessageParticipant(pair, "usr_a")).toBe(true);
    expect(isDirectMessageParticipant(pair, "usr_b")).toBe(true);
    expect(isDirectMessageParticipant(pair, "usr_c")).toBe(false);
    expect(isDirectMessageParticipant(pair, "")).toBe(false);

    expect(directMessageCounterpartId(pair, "usr_a")).toBe("usr_b");
    expect(directMessageCounterpartId(pair, "usr_b")).toBe("usr_a");
    expect(directMessageCounterpartId(pair, "usr_c")).toBeNull();
  });
});

describe("DM SPA routes", () => {
  it("builds the fixed new-DM route and encoded Conversation routes", () => {
    expect(DIRECT_MESSAGE_NEW_PATH).toBe("/dm/new");
    expect(dmConversationPath("cnv_abc123")).toBe("/dm/cnv_abc123");
    expect(dmConversationPath("cnv_has/slash")).toBe("/dm/cnv_has%2Fslash");
    expect(dmConversationPath("cnv_has space")).toBe("/dm/cnv_has%20space");
  });

  it("parses the new-DM route and one Conversation ID segment", () => {
    expect(parseDirectMessagePath("/dm/new")).toEqual({ kind: "new" });
    expect(parseDirectMessagePath("/dm/cnv_abc123")).toEqual({
      kind: "conversation",
      conversationId: "cnv_abc123",
    });
    expect(parseDirectMessagePath("/dm/cnv%5Fabc123")).toEqual({
      kind: "conversation",
      conversationId: "cnv_abc123",
    });
  });

  it("returns null for malformed, nested, and non-DM paths", () => {
    for (const pathname of [
      "/",
      "/dm",
      "/dm/",
      "/dm/new/extra",
      "/dm/cnv_abc123/messages",
      "/dm/cnv_abc123/threads/1",
      "/dm/a/b",
      "/dm/%2F",
      "/dm/%E0%A4%A",
      "/dm/%6Eew",
      "/channels/general",
      "/channels/dm",
      "/admin/members",
    ]) {
      expect(parseDirectMessagePath(pathname), pathname).toBeNull();
    }
  });
});

describe("DM send input validation", () => {
  it("accepts a body and client idempotency key like a root Message send", () => {
    const valid = validateSendDirectMessageInput({
      body: "Hello Bob",
      clientMessageId: "client-key-1",
    });
    expect(valid).toEqual({
      ok: true,
      values: { body: "Hello Bob", clientMessageId: "client-key-1", attachmentIds: [] },
    });
  });

  it("applies the same body and client-key rules as Channel Messages", () => {
    for (const body of ["", "   ", " \n\t ", "\u00a0\u00a0"]) {
      const result = validateSendDirectMessageInput({
        body,
        clientMessageId: "client-key-1",
      });
      expect(result.ok, JSON.stringify(body)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["body"]);
      }
    }

    const overLimit = validateSendDirectMessageInput({
      body: "🙂".repeat(10_001),
      clientMessageId: "client-key-1",
    });
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) {
      expect(overLimit.fields.body).toMatch(/10,000/);
    }
    const atLimit = validateSendDirectMessageInput({
      body: "🙂".repeat(10_000),
      clientMessageId: "client-key-1",
    });
    expect(atLimit.ok).toBe(true);

    for (const clientMessageId of ["", "bad key", "bad/slash", "x".repeat(129)]) {
      const result = validateSendDirectMessageInput({ body: "Hello", clientMessageId });
      expect(result.ok, JSON.stringify(clientMessageId)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["clientMessageId"]);
      }
    }

    const missing = validateSendDirectMessageInput({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(Object.keys(missing.fields).sort()).toEqual(["body", "clientMessageId"]);
    }
  });

  it("accepts Attachment IDs and Attachment-only DM Messages like any root send", () => {
    expect(
      validateSendDirectMessageInput({
        body: "See attached",
        clientMessageId: "client-key-1",
        attachmentIds: ["att_one", "att_two"],
      }),
    ).toEqual({
      ok: true,
      values: {
        body: "See attached",
        clientMessageId: "client-key-1",
        attachmentIds: ["att_one", "att_two"],
      },
    });
    expect(
      validateSendDirectMessageInput({
        body: "",
        clientMessageId: "client-key-1",
        attachmentIds: ["att_one"],
      }),
    ).toEqual({
      ok: true,
      values: { body: "", clientMessageId: "client-key-1", attachmentIds: ["att_one"] },
    });

    const malformedAttachments = validateSendDirectMessageInput({
      body: "Hello",
      clientMessageId: "client-key-1",
      attachmentIds: "SECRET_ATTACHMENT_VALUE",
    });
    expect(malformedAttachments.ok).toBe(false);
    if (!malformedAttachments.ok) {
      expect(Object.keys(malformedAttachments.fields)).toEqual(["attachmentIds"]);
      expect(JSON.stringify(malformedAttachments.fields)).not.toContain("SECRET_ATTACHMENT_VALUE");
    }
  });

  it("rejects replies and group DM fields explicitly without echoing values", () => {
    const unsupported = validateSendDirectMessageInput({
      body: "SECRET_BODY",
      clientMessageId: "client-key-1",
      rootMessageId: "msg_parent",
    });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(Object.keys(unsupported.fields).sort()).toEqual(["rootMessageId"]);
      expect(JSON.stringify(unsupported.fields)).not.toContain("SECRET_BODY");
    }

    for (const [field, value] of [
      ["recipientUserIds", ["usr_a", "usr_b"]],
      ["participantIds", ["usr_a", "usr_b"]],
      ["participantUserIds", ["usr_a", "usr_b"]],
      ["participants", ["usr_a", "usr_b"]],
      ["isGroup", true],
      ["group", "team"],
      ["groupDm", true],
    ] as const) {
      const result = validateSendDirectMessageInput({
        body: "Hello",
        clientMessageId: "client-key-1",
        [field]: value,
      });
      expect(result.ok, field).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields), field).toEqual([field]);
        expect(result.fields[field], field).toMatch(/group direct messages/i);
        expect(JSON.stringify(result.fields), field).not.toContain("Hello");
      }
    }

    const bodyRecipient = validateSendDirectMessageInput({
      body: "Hello",
      clientMessageId: "client-key-1",
      recipientUserId: "usr_someone_else",
    });
    expect(bodyRecipient.ok).toBe(false);
    if (!bodyRecipient.ok) {
      expect(Object.keys(bodyRecipient.fields)).toEqual(["recipientUserId"]);
      expect(bodyRecipient.fields.recipientUserId).toMatch(/route/i);
      expect(JSON.stringify(bodyRecipient.fields)).not.toContain("usr_someone_else");
    }
  });
});

describe("DM send idempotency compatibility", () => {
  it("uses the shared replay rules for DM Conversations", () => {
    const existing = {
      conversationId: "cnv_dm_one",
      body: "Hello Bob",
      rootMessageId: null,
      attachmentIds: [] as string[],
    };
    expect(isCompatibleMessageReplay(existing, { ...existing })).toBe(true);
    expect(
      isCompatibleMessageReplay(existing, {
        conversationId: "cnv_dm_one",
        body: "Hello Bob",
        rootMessageId: null,
        attachmentIds: [],
      }),
    ).toBe(true);
    // A retry aimed at another DM or Channel, or with a different body, is a conflict.
    expect(
      isCompatibleMessageReplay(existing, { ...existing, conversationId: "cnv_dm_two" }),
    ).toBe(false);
    expect(isCompatibleMessageReplay(existing, { ...existing, body: "Hello Bob " })).toBe(false);
    expect(
      isCompatibleMessageReplay(existing, { ...existing, attachmentIds: ["att_one"] }),
    ).toBe(false);
  });
});

function createSqliteWorkspace(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const at = "2026-12-17T12:00:00.000Z";
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_1', 'DM Access Workspace', '${at}', '${at}');

    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_admin', 'admin@example.test', 'admin', 'Admin', 'hash', '${at}', '${at}'),
      ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'hash', '${at}', '${at}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${at}', '${at}');

    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_admin', 'wsp_1', 'admin', 'active', '${at}', '${at}'),
      ('usr_alice', 'wsp_1', 'member', 'active', '${at}', '${at}'),
      ('usr_bob', 'wsp_1', 'member', 'active', '${at}', '${at}');

    INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES
      ('cnv_general', 'channel', 0, '${at}'),
      ('cnv_private', 'channel', 0, '${at}'),
      ('cnv_dm', 'dm', 0, '${at}');

    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES
      ('cnv_general', 'general', 'public', 1, '${at}'),
      ('cnv_private', 'secret', 'private', 0, '${at}');

    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_alice', '${at}'),
      ('cnv_private', 'usr_alice', '${at}');

    INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at)
    VALUES ('cnv_dm', 'usr_alice', 'usr_bob', '${at}');
  `);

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
              throw new Error(`Expected 1 row, got ${rows.length}`);
            }
            return rows[0]!;
          },
        };
      }
      statement.run(...params);
      return {
        toArray: () => [] as T[],
        one: () => {
          throw new Error("No rows returned");
        },
      };
    },
  };

  return { db, sql };
}

describe("DM Conversation read vs post access when a DM participant is deactivated", () => {
  it("allows reading and posting while both DM participants are active, then blocks only posting on deactivation", () => {
    const { db, sql } = createSqliteWorkspace();

    expect(checkConversationAccess(sql, "cnv_dm", "usr_alice")).toEqual({
      status: "allowed",
      conversationId: "cnv_dm",
      kind: "dm",
      visibility: null,
      counterpartUserId: "usr_bob",
    });
    expect(checkConversationPostAccess(sql, "cnv_dm", "usr_alice")).toEqual({
      status: "allowed",
      conversationId: "cnv_dm",
      kind: "dm",
      visibility: null,
      counterpartUserId: "usr_bob",
    });

    // Deactivate Bob: Alice keeps read access, loses post access.
    db.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = 'usr_bob'");
    expect(checkConversationAccess(sql, "cnv_dm", "usr_alice")).toEqual({
      status: "allowed",
      conversationId: "cnv_dm",
      kind: "dm",
      visibility: null,
      counterpartUserId: "usr_bob",
    });
    expect(checkConversationPostAccess(sql, "cnv_dm", "usr_alice")).toEqual({
      status: "dm_participant_not_active",
    });

    // Non-participants (including Admins) still receive not_found — never leaking deactivation.
    expect(checkConversationAccess(sql, "cnv_dm", "usr_admin")).toEqual({ status: "not_found" });
    expect(checkConversationPostAccess(sql, "cnv_dm", "usr_admin")).toEqual({
      status: "not_found",
    });

    // Deactivated acting caller receives forbidden.
    expect(checkConversationAccess(sql, "cnv_dm", "usr_bob")).toEqual({ status: "forbidden" });
    expect(checkConversationPostAccess(sql, "cnv_dm", "usr_bob")).toEqual({ status: "forbidden" });

    // Channel access semantics are unchanged for posting.
    expect(checkConversationPostAccess(sql, "cnv_general", "usr_alice")).toEqual({
      status: "allowed",
      conversationId: "cnv_general",
      kind: "channel",
      visibility: "public",
      archived: false,
    });
    expect(checkConversationPostAccess(sql, "cnv_general", "usr_admin")).toEqual({
      status: "member_required",
    });
    expect(checkConversationPostAccess(sql, "cnv_private", "usr_admin")).toEqual({
      status: "not_found",
    });
  });
});
