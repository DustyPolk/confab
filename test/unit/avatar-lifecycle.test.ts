import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  beginAvatarUpload,
  discardPendingAvatar,
  expirePendingAvatars,
  hasAvatarMaintenanceWork,
  listAvatarCleanupRows,
  removeAvatarCleanupRows,
  removeUserAvatar,
  resolveAvatarDownload,
  setUserAvatar,
} from "../../src/worker/domain/avatars";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
const T0_ISO = new Date(T0).toISOString();

const LIMITS = {
  pendingTtlSeconds: 60,
  uploadRateLimit: { maxAttempts: 2, windowSeconds: 300 },
} as const;

function createSqliteWorkspace(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }

  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
    VALUES (1, 'wsp_1', 'Test Workspace', '${T0_ISO}', '${T0_ISO}');

    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'hash', '${T0_ISO}', '${T0_ISO}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${T0_ISO}', '${T0_ISO}');

    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_alice', 'wsp_1', 'admin', 'active', '${T0_ISO}', '${T0_ISO}'),
      ('usr_bob', 'wsp_1', 'member', 'active', '${T0_ISO}', '${T0_ISO}');

    INSERT INTO conversations (id, kind, last_sequence, created_at)
    VALUES ('cnv_general', 'channel', 0, '${T0_ISO}');

    INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
    VALUES ('cnv_general', 'general', 'public', 1, '${T0_ISO}');

    INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
      ('cnv_general', 'usr_alice', '${T0_ISO}'),
      ('cnv_general', 'usr_bob', '${T0_ISO}');
  `);

  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      const isQuery = /^\s*SELECT\b/i.test(query);
      if (isQuery) {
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

describe("Avatar pre-write reservation, rate limiting, and orphan-safe cleanup lifecycle", () => {
  it("reserves pending metadata before R2 write, promotes on commit, and queues replaced/removed objects", () => {
    const { sql } = createSqliteWorkspace();
    expect(hasAvatarMaintenanceWork(sql)).toBe(false);

    // 1. Reserve first Avatar before writing bytes.
    const firstBegin = beginAvatarUpload(
      sql,
      {
        userId: "usr_alice",
        avatarId: "avt_1",
        objectKey: "avtobj_1",
        contentType: "image/png",
        byteSize: 1024,
      },
      LIMITS,
      T0,
    );
    expect(firstBegin).toEqual({
      status: "reserved",
      expiresAt: new Date(T0 + 60_000).toISOString(),
    });
    expect(hasAvatarMaintenanceWork(sql)).toBe(true);

    // Pending Avatar is not downloadable before commit.
    expect(resolveAvatarDownload(sql, { actingUserId: "usr_bob", avatarId: "avt_1" })).toEqual({
      status: "not_found",
    });

    // Commit first Avatar: clears pending row, activates Avatar, no prior object to clean up.
    const firstCommit = setUserAvatar(
      sql,
      {
        userId: "usr_alice",
        avatarId: "avt_1",
        objectKey: "avtobj_1",
        contentType: "image/png",
        byteSize: 1024,
      },
      T0 + 1_000,
    );
    expect(firstCommit.status).toBe("updated");
    if (firstCommit.status === "updated") {
      expect(firstCommit.queuedCleanup).toBe(false);
      expect(firstCommit.identity.user.avatarId).toBe("avt_1");
    }
    expect(hasAvatarMaintenanceWork(sql)).toBe(false);
    expect(resolveAvatarDownload(sql, { actingUserId: "usr_bob", avatarId: "avt_1" })).toEqual({
      status: "ok",
      objectKey: "avtobj_1",
      contentType: "image/png",
    });

    // 2. Replace with second Avatar: queues avtobj_1 with reason 'replaced'.
    const secondBegin = beginAvatarUpload(
      sql,
      {
        userId: "usr_alice",
        avatarId: "avt_2",
        objectKey: "avtobj_2",
        contentType: "image/webp",
        byteSize: 2048,
      },
      LIMITS,
      T0 + 2_000,
    );
    expect(secondBegin.status).toBe("reserved");

    const secondCommit = setUserAvatar(
      sql,
      {
        userId: "usr_alice",
        avatarId: "avt_2",
        objectKey: "avtobj_2",
        contentType: "image/webp",
        byteSize: 2048,
      },
      T0 + 3_000,
    );
    expect(secondCommit.status).toBe("updated");
    if (secondCommit.status === "updated") {
      expect(secondCommit.queuedCleanup).toBe(true);
      expect(secondCommit.identity.user.avatarId).toBe("avt_2");
    }
    expect(listAvatarCleanupRows(sql)).toEqual([
      {
        object_key: "avtobj_1",
        avatar_id: "avt_1",
        reason: "replaced",
        queued_at: new Date(T0 + 3_000).toISOString(),
      },
    ]);
    removeAvatarCleanupRows(sql, ["avtobj_1"]);
    expect(hasAvatarMaintenanceWork(sql)).toBe(false);

    // 3. Remove Avatar: clears imageUrl and queues avtobj_2 with reason 'removed'.
    const removed = removeUserAvatar(sql, { userId: "usr_alice" }, T0 + 4_000);
    expect(removed.status).toBe("updated");
    if (removed.status === "updated") {
      expect(removed.queuedCleanup).toBe(true);
      expect(removed.identity.user.avatarId).toBeNull();
    }
    expect(listAvatarCleanupRows(sql)).toEqual([
      {
        object_key: "avtobj_2",
        avatar_id: "avt_2",
        reason: "removed",
        queued_at: new Date(T0 + 4_000).toISOString(),
      },
    ]);
  });

  it("enforces per-Member Avatar upload rate limits without blocking other Members", () => {
    const { sql } = createSqliteWorkspace();

    for (let index = 1; index <= 2; index += 1) {
      const reserved = beginAvatarUpload(
        sql,
        {
          userId: "usr_alice",
          avatarId: `avt_${index}`,
          objectKey: `avtobj_${index}`,
          contentType: "image/png",
          byteSize: 512,
        },
        LIMITS,
        T0 + index * 1_000,
      );
      expect(reserved.status).toBe("reserved");
    }

    const denied = beginAvatarUpload(
      sql,
      {
        userId: "usr_alice",
        avatarId: "avt_3",
        objectKey: "avtobj_3",
        contentType: "image/png",
        byteSize: 512,
      },
      LIMITS,
      T0 + 3_000,
    );
    expect(denied.status).toBe("rate_limited");
    if (denied.status === "rate_limited") {
      expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }

    // Bob has an independent rate-limit bucket.
    const bobReserved = beginAvatarUpload(
      sql,
      {
        userId: "usr_bob",
        avatarId: "avt_bob_1",
        objectKey: "avtobj_bob_1",
        contentType: "image/jpeg",
        byteSize: 512,
      },
      LIMITS,
      T0 + 3_000,
    );
    expect(bobReserved.status).toBe("reserved");
  });

  it("sweeps interrupted or abandoned pending Avatar reservations into avatar_cleanup after TTL", () => {
    const { sql } = createSqliteWorkspace();

    // Simulate a Worker crash after beginAvatarUpload + R2 put (setUserAvatar is never called).
    const reserved = beginAvatarUpload(
      sql,
      {
        userId: "usr_alice",
        avatarId: "avt_orphan",
        objectKey: "avtobj_orphan",
        contentType: "image/png",
        byteSize: 4096,
      },
      LIMITS,
      T0,
    );
    expect(reserved.status).toBe("reserved");
    expect(hasAvatarMaintenanceWork(sql)).toBe(true);

    // Before TTL expires, maintenance leaves the in-flight upload untouched.
    expect(expirePendingAvatars(sql, T0 + 59_999)).toBe(0);
    expect(listAvatarCleanupRows(sql)).toEqual([]);
    expect(hasAvatarMaintenanceWork(sql)).toBe(true);

    // At/after TTL expiry, maintenance moves the orphan key into avatar_cleanup ('abandoned').
    expect(expirePendingAvatars(sql, T0 + 60_000)).toBe(1);
    expect(listAvatarCleanupRows(sql)).toEqual([
      {
        object_key: "avtobj_orphan",
        avatar_id: "avt_orphan",
        reason: "abandoned",
        queued_at: new Date(T0 + 60_000).toISOString(),
      },
    ]);

    // If a stalled Worker later tries to commit the swept reservation, commit refuses and keeps cleanup queued.
    const staleCommit = setUserAvatar(
      sql,
      {
        userId: "usr_alice",
        avatarId: "avt_orphan",
        objectKey: "avtobj_orphan",
        contentType: "image/png",
        byteSize: 4096,
      },
      T0 + 61_000,
    );
    expect(staleCommit).toEqual({ status: "expired", queuedCleanup: true });
    expect(resolveAvatarDownload(sql, { actingUserId: "usr_alice", avatarId: "avt_orphan" })).toEqual(
      { status: "not_found" },
    );

    // Once R2 deletion removes the cleanup row, no maintenance work remains.
    removeAvatarCleanupRows(sql, ["avtobj_orphan"]);
    expect(hasAvatarMaintenanceWork(sql)).toBe(false);
  });

  it("discards a failed upload reservation into avatar_cleanup and handles mid-upload deactivation safely", () => {
    const { db, sql } = createSqliteWorkspace();

    // 1. Explicit discard after R2 put failure.
    beginAvatarUpload(
      sql,
      {
        userId: "usr_alice",
        avatarId: "avt_fail",
        objectKey: "avtobj_fail",
        contentType: "image/png",
        byteSize: 256,
      },
      LIMITS,
      T0,
    );
    expect(discardPendingAvatar(sql, { avatarId: "avt_fail", userId: "usr_bob" }, T0 + 100)).toEqual({
      status: "not_found",
    });
    expect(discardPendingAvatar(sql, { avatarId: "avt_fail", userId: "usr_alice" }, T0 + 100)).toEqual({
      status: "discarded",
    });
    expect(listAvatarCleanupRows(sql)).toEqual([
      {
        object_key: "avtobj_fail",
        avatar_id: "avt_fail",
        reason: "abandoned",
        queued_at: new Date(T0 + 100).toISOString(),
      },
    ]);
    removeAvatarCleanupRows(sql, ["avtobj_fail"]);

    // 2. Member deactivated while R2 write is in flight.
    beginAvatarUpload(
      sql,
      {
        userId: "usr_bob",
        avatarId: "avt_deact",
        objectKey: "avtobj_deact",
        contentType: "image/png",
        byteSize: 256,
      },
      LIMITS,
      T0 + 200,
    );
    db.exec(`UPDATE memberships SET status = 'deactivated' WHERE user_id = 'usr_bob'`);

    const commitAfterDeactivation = setUserAvatar(
      sql,
      {
        userId: "usr_bob",
        avatarId: "avt_deact",
        objectKey: "avtobj_deact",
        contentType: "image/png",
        byteSize: 256,
      },
      T0 + 300,
    );
    expect(commitAfterDeactivation).toEqual({ status: "unauthenticated", queuedCleanup: true });
    expect(listAvatarCleanupRows(sql)).toEqual([
      {
        object_key: "avtobj_deact",
        avatar_id: "avt_deact",
        reason: "abandoned",
        queued_at: new Date(T0 + 300).toISOString(),
      },
    ]);
  });
});
