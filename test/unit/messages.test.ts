import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  MESSAGE_PAGE_DEFAULT_LIMIT,
  MESSAGE_PAGE_MAX_LIMIT,
  formatSequenceCursor,
  isCompatibleMessageReplay,
  createClientMessageId,
  paginateBySequence,
  parseMessagePageQuery,
  parseSequenceCursor,
} from "../../src/shared/messages";
import { validateClientMessageId } from "../../src/shared/validation";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { editMessage, sendMessage } from "../../src/worker/domain/messages";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

describe("Message pagination query parsing", () => {
  it("defaults to 50 Messages and accepts an optional sequence cursor and limit", () => {
    expect(MESSAGE_PAGE_DEFAULT_LIMIT).toBe(50);
    expect(MESSAGE_PAGE_MAX_LIMIT).toBe(100);
    expect(parseMessagePageQuery({})).toEqual({
      ok: true,
      values: { before: null, limit: 50 },
    });
    expect(parseMessagePageQuery({ before: "17", limit: "25" })).toEqual({
      ok: true,
      values: { before: 17, limit: 25 },
    });
    expect(parseMessagePageQuery({ before: "1", limit: "1" })).toEqual({
      ok: true,
      values: { before: 1, limit: 1 },
    });
  });

  it("caps limits above 100 at the maximum page size", () => {
    expect(parseMessagePageQuery({ limit: "100" })).toEqual({
      ok: true,
      values: { before: null, limit: 100 },
    });
    expect(parseMessagePageQuery({ limit: "101" })).toEqual({
      ok: true,
      values: { before: null, limit: 100 },
    });
    expect(parseMessagePageQuery({ limit: "5000" })).toEqual({
      ok: true,
      values: { before: null, limit: 100 },
    });
  });

  it("rejects malformed or non-positive cursors and limits without echoing values", () => {
    for (const before of ["0", "-1", "1.5", "abc", "", " 5 ", "01", "SECRET_CURSOR"]) {
      const result = parseMessagePageQuery({ before });
      expect(result.ok, JSON.stringify(before)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["before"]);
        expect(result.fields.before).toMatch(/cursor/i);
        expect(result.fields.before).not.toContain("SECRET_CURSOR");
      }
    }
    for (const limit of ["0", "-1", "1.5", "abc", "", " 10 ", "01", "SECRET_LIMIT"]) {
      const result = parseMessagePageQuery({ limit });
      expect(result.ok, JSON.stringify(limit)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["limit"]);
        expect(result.fields.limit).toMatch(/limit/i);
        expect(result.fields.limit).not.toContain("SECRET_LIMIT");
      }
    }
    const both = parseMessagePageQuery({ before: "nope", limit: "nope" });
    expect(both.ok).toBe(false);
    if (!both.ok) {
      expect(Object.keys(both.fields).sort()).toEqual(["before", "limit"]);
    }
  });

  it("rejects integers outside the safe range", () => {
    expect(parseMessagePageQuery({ before: "9007199254740992" }).ok).toBe(false);
    expect(parseMessagePageQuery({ limit: "9007199254740992" }).ok).toBe(false);
  });
});

describe("sequence cursors and slicing", () => {
  it("formats and parses positive sequence cursors", () => {
    expect(formatSequenceCursor(1)).toBe("1");
    expect(formatSequenceCursor(42)).toBe("42");
    expect(parseSequenceCursor("1")).toBe(1);
    expect(parseSequenceCursor("42")).toBe(42);
    for (const invalid of ["0", "-1", "1.5", "abc", "", " 5", "01", "9007199254740992"]) {
      expect(parseSequenceCursor(invalid), JSON.stringify(invalid)).toBeNull();
    }
    expect(() => formatSequenceCursor(0)).toThrow(RangeError);
    expect(() => formatSequenceCursor(1.5)).toThrow(RangeError);
  });

  it("returns the newest page, slicing off the lookahead row, with a cursor to older Messages", () => {
    const rows = [10, 9, 8, 7, 6].map((sequence) => ({ sequence, body: `m${sequence}` }));

    expect(paginateBySequence(rows, 2)).toEqual({
      items: [
        { sequence: 10, body: "m10" },
        { sequence: 9, body: "m9" },
      ],
      nextCursor: "9",
    });

    const exact = paginateBySequence(
      [5, 4, 3].map((sequence) => ({ sequence })),
      3,
    );
    expect(exact.items.map((item) => item.sequence)).toEqual([5, 4, 3]);
    expect(exact.nextCursor).toBeNull();
  });

  it("returns an empty page with no cursor and handles a single-page short list", () => {
    expect(paginateBySequence([], 50)).toEqual({ items: [], nextCursor: null });
    const short = paginateBySequence([{ sequence: 3 }, { sequence: 2 }], 50);
    expect(short.items.map((item) => item.sequence)).toEqual([3, 2]);
    expect(short.nextCursor).toBeNull();
  });

  it("rejects invalid page limits", () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(() => paginateBySequence([], limit)).toThrow(RangeError);
    }
  });
});

describe("idempotent send compatibility", () => {
  const existing = {
    conversationId: "cnv_one",
    body: "Hello team",
    rootMessageId: null,
    attachmentIds: [] as string[],
  };

  it("treats an identical target and payload as a replay", () => {
    expect(isCompatibleMessageReplay(existing, { ...existing })).toBe(true);
    expect(
      isCompatibleMessageReplay(existing, {
        conversationId: "cnv_one",
        body: "Hello team",
        rootMessageId: null,
        attachmentIds: [],
      }),
    ).toBe(true);
    expect(
      isCompatibleMessageReplay(
        { ...existing, attachmentIds: ["att_one", "att_two"] },
        { ...existing, attachmentIds: ["att_one", "att_two"] },
      ),
    ).toBe(true);
  });

  it("rejects a reused key aimed at a different Conversation, body, root, or Attachment set", () => {
    expect(
      isCompatibleMessageReplay(existing, { ...existing, conversationId: "cnv_two" }),
    ).toBe(false);
    expect(isCompatibleMessageReplay(existing, { ...existing, body: "Different" })).toBe(false);
    expect(isCompatibleMessageReplay(existing, { ...existing, body: "Hello team " })).toBe(false);
    expect(
      isCompatibleMessageReplay(existing, { ...existing, rootMessageId: "msg_root" }),
    ).toBe(false);
    expect(
      isCompatibleMessageReplay(existing, { ...existing, attachmentIds: ["att_one"] }),
    ).toBe(false);
    expect(
      isCompatibleMessageReplay(
        { ...existing, attachmentIds: ["att_one"] },
        { ...existing, attachmentIds: [] },
      ),
    ).toBe(false);
    // Attachment order is part of the payload: display order is preserved, so a
    // different order is an incompatible reuse rather than a replay.
    expect(
      isCompatibleMessageReplay(
        { ...existing, attachmentIds: ["att_one", "att_two"] },
        { ...existing, attachmentIds: ["att_two", "att_one"] },
      ),
    ).toBe(false);
  });
});

describe("client-generated idempotency keys", () => {
  it("produces keys accepted by the shared validation helper", () => {
    const first = createClientMessageId();
    const second = createClientMessageId();
    expect(first).not.toBe(second);
    expect(validateClientMessageId(first).ok).toBe(true);
    expect(validateClientMessageId(second).ok).toBe(true);
  });
});

function createMessagesSqliteWorkspace(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const t0 = new Date(Date.UTC(2026, 11, 17, 12, 0, 0)).toISOString();
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_1', 'Messages Unit Workspace', '${t0}', '${t0}');

    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_ada', 'ada@example.test', 'ada', 'Ada Lovelace', 'hash', '${t0}', '${t0}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob Builder', 'hash', '${t0}', '${t0}'),
      ('usr_deactivated', 'off@example.test', 'off', 'Deactivated User', 'hash', '${t0}', '${t0}');

    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_ada', 'wsp_1', 'admin', 'active', '${t0}', '${t0}'),
      ('usr_bob', 'wsp_1', 'member', 'active', '${t0}', '${t0}'),
      ('usr_deactivated', 'wsp_1', 'member', 'deactivated', '${t0}', '${t0}');

    INSERT INTO conversations (id, kind, last_sequence, created_at)
    VALUES ('cnv_general', 'channel', 0, '${t0}');

    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
    VALUES ('cnv_general', 'general', 'public', 1, '${t0}');

    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_ada', '${t0}'),
      ('cnv_general', 'usr_bob', '${t0}'),
      ('cnv_general', 'usr_deactivated', '${t0}');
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

describe("Message send per-Member rate limit", () => {
  const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
  const TIGHT_LIMIT = { maxAttempts: 2, windowSeconds: 60 } as const;

  it("shares the per-Member messageSend window across Channel and DM sends without blocking other Members", () => {
    const { db, sql } = createMessagesSqliteWorkspace();

    // Deactivated User is rejected before writing any rate-limit bucket.
    expect(
      sendMessage(
        sql,
        {
          actingUserId: "usr_deactivated",
          conversationId: "cnv_general",
          messageId: "msg_off",
          body: "Blocked",
          attachmentIds: [],
          clientMessageId: "cmid_off",
        },
        TIGHT_LIMIT,
        T0,
      ),
    ).toEqual({ status: "forbidden" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM rate_limit_buckets").get()).toEqual({
      count: 0,
    });

    // 1st attempt: Channel Message succeeds.
    const first = sendMessage(
      sql,
      {
        actingUserId: "usr_ada",
        conversationId: "cnv_general",
        messageId: "msg_1",
        body: "First",
        attachmentIds: [],
        clientMessageId: "cmid_1",
      },
      TIGHT_LIMIT,
      T0,
    );
    expect(first.status).toBe("created");

    // 2nd attempt: DM send shares Ada's messageSend bucket and succeeds.
    const second = sendDirectMessage(
      sql,
      {
        actingUserId: "usr_ada",
        recipientUserId: "usr_bob",
        conversationId: "cnv_dm_1",
        messageId: "msg_2",
        body: "Hello Bob",
        attachmentIds: [],
        clientMessageId: "cmid_2",
      },
      TIGHT_LIMIT,
      T0 + 5_000,
    );
    expect(second.status).toBe("created");

    // 3rd attempt in the same window is throttled on both Channel and DM sends.
    expect(
      sendMessage(
        sql,
        {
          actingUserId: "usr_ada",
          conversationId: "cnv_general",
          messageId: "msg_3",
          body: "Throttled channel",
          attachmentIds: [],
          clientMessageId: "cmid_3",
        },
        TIGHT_LIMIT,
        T0 + 10_000,
      ),
    ).toEqual({ status: "rate_limited", retryAfterSeconds: 50 });

    expect(
      sendDirectMessage(
        sql,
        {
          actingUserId: "usr_ada",
          recipientUserId: "usr_bob",
          conversationId: "cnv_dm_2",
          messageId: "msg_4",
          body: "Throttled DM",
          attachmentIds: [],
          clientMessageId: "cmid_4",
        },
        TIGHT_LIMIT,
        T0 + 10_000,
      ),
    ).toEqual({ status: "rate_limited", retryAfterSeconds: 50 });

    // Bob's independent bucket is unaffected.
    const bobMsg = sendMessage(
      sql,
      {
        actingUserId: "usr_bob",
        conversationId: "cnv_general",
        messageId: "msg_bob_1",
        body: "Bob still sends",
        attachmentIds: [],
        clientMessageId: "cmid_bob_1",
      },
      TIGHT_LIMIT,
      T0 + 10_000,
    );
    expect(bobMsg.status).toBe("created");

    // After the window expires, Ada can send again.
    const afterWindow = sendMessage(
      sql,
      {
        actingUserId: "usr_ada",
        conversationId: "cnv_general",
        messageId: "msg_5",
        body: "Recovered",
        attachmentIds: [],
        clientMessageId: "cmid_5",
      },
      TIGHT_LIMIT,
      T0 + 60_000,
    );
    expect(afterWindow.status).toBe("created");
  });

  it("throttles Message edits per Member independently from Message sends and other Members", () => {
    const { db, sql } = createMessagesSqliteWorkspace();
    const editLimit = { maxAttempts: 2, windowSeconds: 60 } as const;
    const sendLimit = { maxAttempts: 10, windowSeconds: 60 } as const;

    const adaRoot = sendMessage(
      sql,
      {
        actingUserId: "usr_ada",
        conversationId: "cnv_general",
        messageId: "msg_ada",
        body: "Original Ada",
        attachmentIds: [],
        clientMessageId: "cmid_ada",
      },
      sendLimit,
      T0,
    );
    expect(adaRoot.status).toBe("created");

    const bobRoot = sendMessage(
      sql,
      {
        actingUserId: "usr_bob",
        conversationId: "cnv_general",
        messageId: "msg_bob",
        body: "Original Bob",
        attachmentIds: [],
        clientMessageId: "cmid_bob",
      },
      sendLimit,
      T0,
    );
    expect(bobRoot.status).toBe("created");

    // Deactivated User gets forbidden without creating an edit rate-limit bucket.
    expect(
      editMessage(
        sql,
        { actingUserId: "usr_deactivated", messageId: "msg_ada", body: "Nope" },
        editLimit,
        T0,
      ),
    ).toEqual({ status: "forbidden" });
    expect(
      db
        .prepare("SELECT COUNT(*) AS count FROM rate_limit_buckets WHERE bucket LIKE 'message_edit:%'")
        .get(),
    ).toEqual({ count: 0 });

    // Ada's first 2 edits succeed.
    expect(
      editMessage(
        sql,
        { actingUserId: "usr_ada", messageId: "msg_ada", body: "Edit 1" },
        editLimit,
        T0,
      ).status,
    ).toBe("edited");
    expect(
      editMessage(
        sql,
        { actingUserId: "usr_ada", messageId: "msg_ada", body: "Edit 2" },
        editLimit,
        T0 + 5_000,
      ).status,
    ).toBe("edited");

    // 3rd edit inside the window is rate-limited.
    expect(
      editMessage(
        sql,
        { actingUserId: "usr_ada", messageId: "msg_ada", body: "Edit 3 throttled" },
        editLimit,
        T0 + 15_000,
      ),
    ).toEqual({ status: "rate_limited", retryAfterSeconds: 45 });

    // Ada can still send Messages (separate bucket) and Bob can still edit (separate Member).
    expect(
      sendMessage(
        sql,
        {
          actingUserId: "usr_ada",
          conversationId: "cnv_general",
          messageId: "msg_ada_2",
          body: "Still sends",
          attachmentIds: [],
          clientMessageId: "cmid_ada_2",
        },
        sendLimit,
        T0 + 15_000,
      ).status,
    ).toBe("created");
    expect(
      editMessage(
        sql,
        { actingUserId: "usr_bob", messageId: "msg_bob", body: "Bob edit" },
        editLimit,
        T0 + 15_000,
      ).status,
    ).toBe("edited");

    // Once the edit window expires, Ada can edit again.
    expect(
      editMessage(
        sql,
        { actingUserId: "usr_ada", messageId: "msg_ada", body: "Edit 3 recovered" },
        editLimit,
        T0 + 60_000,
      ).status,
    ).toBe("edited");
  });
});
