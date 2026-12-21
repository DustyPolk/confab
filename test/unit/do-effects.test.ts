import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  computeNextMaintenanceAlarmAt,
  createWorkspaceTransactionRunner,
  ensureScheduledAlarm,
  type AlarmStorage,
  type WorkspaceEffectPorts,
} from "../../src/worker/do-effects";
import { toUserDirectoryIdentity } from "../../src/worker/auth/presentation";
import { SESSION_ROLL_INTERVAL_MS } from "../../src/worker/auth/session";
import { authenticateSession, nextActiveSessionExpiryMs } from "../../src/worker/domain/auth";
import {
  beginAvatarUpload,
  discardPendingAvatar,
  hasPendingAvatarReservations,
  listAvatarCleanupRows,
  removeAvatarCleanupRows,
  removeUserAvatar,
  setUserAvatar,
} from "../../src/worker/domain/avatars";
import { listDirectoryMembers } from "../../src/worker/domain/members";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

function createTransactionalSqlite(): {
  db: DatabaseSync;
  transactionSync: <T>(work: (sql: DomainSqlStorage) => T) => T;
} {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");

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

  function transactionSync<T>(work: (txSql: DomainSqlStorage) => T): T {
    db.exec("BEGIN");
    try {
      const value = work(sql);
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return { db, transactionSync };
}

describe("Workspace Durable Object transaction-and-effect runner", () => {
  it("runs synchronous SQLite transactions with injected clock and returns the committed value", async () => {
    const { db, transactionSync } = createTransactionalSqlite();
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)");

    const events: string[] = [];
    const ports: WorkspaceEffectPorts<DomainSqlStorage> = {
      transactionSync,
      now: () => 1_700_000_000_000,
      closeSockets: () => events.push("closeSockets"),
      publishRealtime: () => events.push("publishRealtime"),
      log: () => events.push("log"),
      runMaintenance: async () => {
        events.push("runMaintenance");
      },
      ensureAlarm: async () => {
        events.push("ensureAlarm");
      },
    };
    const runner = createWorkspaceTransactionRunner(ports);

    const inserted = await runner.run((sql, nowMs) => {
      sql.exec("INSERT INTO items (id, created_at) VALUES (?, ?)", "itm_1", nowMs);
      return { id: "itm_1", createdAt: nowMs };
    });

    expect(inserted).toEqual({ id: "itm_1", createdAt: 1_700_000_000_000 });
    expect(events).toEqual([]);
    const rows = db.prepare("SELECT id, created_at FROM items").all();
    expect(rows).toEqual([{ id: "itm_1", created_at: 1_700_000_000_000 }]);
  });

  it("dispatches post-commit effects in deterministic order after commit and awaits maintenance before resolving", async () => {
    const { db, transactionSync } = createTransactionalSqlite();
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");

    const order: string[] = [];
    let releaseMaintenance!: () => void;
    const maintenanceGate = new Promise<void>((resolve) => {
      releaseMaintenance = resolve;
    });

    const runner = createWorkspaceTransactionRunner<DomainSqlStorage>({
      transactionSync: (work) => {
        order.push("tx:start");
        const value = transactionSync(work);
        order.push("tx:committed");
        return value;
      },
      closeSockets: (effect) => {
        // Verify SQLite commit is already visible when effects execute.
        const count = Number(
          (db.prepare("SELECT COUNT(*) AS count FROM items").get() as { count: number }).count,
        );
        order.push(`closeSockets:${effect.kind}:${effect.kind === "session" ? effect.sessionId : effect.userId}:rows=${count}`);
      },
      publishRealtime: (effect) => {
        order.push(`publishRealtime:${effect.kind}`);
      },
      log: (effect) => {
        order.push(`log:${effect.kind}`);
      },
      runMaintenance: async () => {
        order.push("runMaintenance:start");
        await maintenanceGate;
        order.push("runMaintenance:done");
      },
      ensureAlarm: async () => {
        order.push("ensureAlarm");
      },
    });

    let resolved = false;
    const pending = runner
      .run(
        (sql) => {
          sql.exec("INSERT INTO items (id) VALUES (?)", "itm_1");
          order.push("tx:body");
          return "ok";
        },
        () => ({
          closeSockets: [
            { kind: "session", sessionId: "ses_1" },
            { kind: "user", userId: "usr_1", reason: "membership_deactivated" },
          ],
          publishRealtime: [
            { kind: "reaction.updated", conversationId: "cnv_1", messageId: "msg_1" },
            {
              kind: "conversation.updated",
              conversationId: "cnv_1",
              affectedUserIds: ["usr_1"],
            },
          ],
          log: { kind: "setup_completed", workspaceId: "wsp_1", adminUserId: "usr_1" },
          maintenance: "run_maintenance",
        }),
      )
      .then((value) => {
        resolved = true;
        return value;
      });

    // Synchronous effects and maintenance start run immediately after commit,
    // but the RPC promise must not resolve until awaited maintenance finishes.
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(order).toEqual([
      "tx:start",
      "tx:body",
      "tx:committed",
      "closeSockets:session:ses_1:rows=1",
      "closeSockets:user:usr_1:rows=1",
      "publishRealtime:reaction.updated",
      "publishRealtime:conversation.updated",
      "log:setup_completed",
      "runMaintenance:start",
    ]);

    releaseMaintenance();
    expect(await pending).toBe("ok");
    expect(resolved).toBe(true);
    expect(order).toEqual([
      "tx:start",
      "tx:body",
      "tx:committed",
      "closeSockets:session:ses_1:rows=1",
      "closeSockets:user:usr_1:rows=1",
      "publishRealtime:reaction.updated",
      "publishRealtime:conversation.updated",
      "log:setup_completed",
      "runMaintenance:start",
      "runMaintenance:done",
    ]);
  });

  it("rolls back SQLite writes and runs zero post-commit effects when the transaction throws", async () => {
    const { db, transactionSync } = createTransactionalSqlite();
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");

    const events: string[] = [];
    let selectorCalled = false;

    const runner = createWorkspaceTransactionRunner<DomainSqlStorage>({
      transactionSync,
      closeSockets: () => events.push("closeSockets"),
      publishRealtime: () => events.push("publishRealtime"),
      log: () => events.push("log"),
      runMaintenance: async () => {
        events.push("runMaintenance");
      },
      ensureAlarm: async () => {
        events.push("ensureAlarm");
      },
    });

    await expect(
      runner.run(
        (sql) => {
          sql.exec("INSERT INTO items (id) VALUES (?)", "itm_should_rollback");
          throw new Error("constraint failure");
        },
        () => {
          selectorCalled = true;
          return {
            closeSockets: [{ kind: "session", sessionId: "ses_1" }],
            publishRealtime: [
              { kind: "reaction.updated", conversationId: "cnv_1", messageId: "msg_1" },
            ],
            maintenance: "run_maintenance",
          };
        },
      ),
    ).rejects.toThrow("constraint failure");

    expect(selectorCalled).toBe(false);
    expect(events).toEqual([]);
    expect(db.prepare("SELECT id FROM items").all()).toEqual([]);
  });

  it("dispatches ensure_alarm without invoking runMaintenance when maintenance is ensure_alarm", async () => {
    const { transactionSync } = createTransactionalSqlite();
    const events: string[] = [];

    const runner = createWorkspaceTransactionRunner<DomainSqlStorage>({
      transactionSync,
      closeSockets: () => events.push("closeSockets"),
      publishRealtime: () => events.push("publishRealtime"),
      runMaintenance: async () => {
        events.push("runMaintenance");
      },
      ensureAlarm: async () => {
        events.push("ensureAlarm");
      },
    });

    const result = await runner.run(
      () => ({ status: "authenticated" as const }),
      () => ({ maintenance: "ensure_alarm" }),
    );

    expect(result).toEqual({ status: "authenticated" });
    expect(events).toEqual(["ensureAlarm"]);
  });
});

describe("Maintenance alarm computation and scheduling", () => {
  const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
  const SWEEP_SECONDS = 300;
  const CADENCE_AT = NOW + SWEEP_SECONDS * 1000;

  it("returns null when no cadence work and no active sessions exist", () => {
    expect(
      computeNextMaintenanceAlarmAt({
        nowMs: NOW,
        sweepSeconds: SWEEP_SECONDS,
        hasCadenceWork: false,
        nextSessionExpiryMs: null,
      }),
    ).toBeNull();
  });

  it("schedules due work, such as the next search index rebuild unit, when it is due", () => {
    const at = (dueWorkAt: number | null, hasCadenceWork: boolean) =>
      computeNextMaintenanceAlarmAt({
        nowMs: NOW,
        sweepSeconds: SWEEP_SECONDS,
        dueWorkAt,
        hasCadenceWork,
        nextSessionExpiryMs: NOW + 10_000,
      });
    expect(at(NOW + 1, true)).toBe(NOW + 1);
    // A retry later than the cadence does not delay cadence work.
    expect(at(NOW + 3_600_000, true)).toBe(CADENCE_AT);
    expect(at(NOW + 3_600_000, false)).toBe(CADENCE_AT);
    expect(at(null, false)).toBe(CADENCE_AT);
  });

  it("schedules on the sweep cadence whenever cadence work exists, even if an active session expires later", () => {
    expect(
      computeNextMaintenanceAlarmAt({
        nowMs: NOW,
        sweepSeconds: SWEEP_SECONDS,
        hasCadenceWork: true,
        nextSessionExpiryMs: NOW + 30 * 86_400_000,
      }),
    ).toBe(CADENCE_AT);
  });

  it("schedules at the later of sweep cadence and earliest active session expiry when only sessions exist", () => {
    const farExpiry = NOW + 30 * 86_400_000;
    expect(
      computeNextMaintenanceAlarmAt({
        nowMs: NOW,
        sweepSeconds: SWEEP_SECONDS,
        hasCadenceWork: false,
        nextSessionExpiryMs: farExpiry,
      }),
    ).toBe(farExpiry);

    const imminentExpiry = NOW + 10_000;
    expect(
      computeNextMaintenanceAlarmAt({
        nowMs: NOW,
        sweepSeconds: SWEEP_SECONDS,
        hasCadenceWork: false,
        nextSessionExpiryMs: imminentExpiry,
      }),
    ).toBe(CADENCE_AT);
  });

  it("sets an alarm when none exists or when the new target is earlier, and never delays an earlier alarm", async () => {
    let scheduledAt: number | null = null;
    const setCalls: number[] = [];
    const storage: AlarmStorage = {
      getAlarm: async () => scheduledAt,
      setAlarm: async (timestampMs) => {
        scheduledAt = timestampMs;
        setCalls.push(timestampMs);
      },
    };

    // Null target does nothing.
    expect(await ensureScheduledAlarm(storage, null)).toBe(false);
    expect(setCalls).toEqual([]);

    // Missing alarm is scheduled.
    const farTarget = NOW + 30 * 86_400_000;
    expect(await ensureScheduledAlarm(storage, farTarget)).toBe(true);
    expect(scheduledAt).toBe(farTarget);

    // Later target does not overwrite the earlier alarm.
    expect(await ensureScheduledAlarm(storage, farTarget + 60_000)).toBe(false);
    expect(scheduledAt).toBe(farTarget);

    // Earlier target (e.g. cadence work arriving) pulls the alarm forward.
    expect(await ensureScheduledAlarm(storage, CADENCE_AT)).toBe(true);
    expect(scheduledAt).toBe(CADENCE_AT);
    expect(setCalls).toEqual([farTarget, CADENCE_AT]);
  });

  it("schedules a maintenance alarm after rolling session expiry in authenticateSession", async () => {
    const { db, transactionSync } = createTransactionalSqlite();
    for (const migration of MIGRATIONS) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }

    const createdIso = new Date(NOW - 86_400_000).toISOString();
    const initialExpiryIso = new Date(NOW + 29 * 86_400_000).toISOString();
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_1', 'Test Workspace', '${createdIso}', '${createdIso}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
      VALUES ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'hash', '${createdIso}', '${createdIso}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
      VALUES ('usr_alice', 'wsp_1', 'admin', 'active', '${createdIso}', '${createdIso}');
      INSERT INTO conversations (id, kind, last_sequence, created_at)
      VALUES ('cnv_general', 'channel', 0, '${createdIso}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
      VALUES ('cnv_general', 'general', 'public', 1, '${createdIso}');
      INSERT INTO channel_members (conversation_id, user_id, joined_at)
      VALUES ('cnv_general', 'usr_alice', '${createdIso}');
      INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at)
      VALUES ('ses_1', 'usr_alice', 'tok_hash_1', '${createdIso}', '${createdIso}', '${initialExpiryIso}', NULL);
    `);

    let currentNowMs = NOW;
    let scheduledAt: number | null = null;
    let ensureAlarmCalls = 0;
    const alarmStorage: AlarmStorage = {
      getAlarm: async () => scheduledAt,
      setAlarm: async (ts) => {
        scheduledAt = ts;
      },
    };

    const writeQueries: string[] = [];
    const countingTransactionSync = <T>(work: (sql: DomainSqlStorage) => T): T =>
      transactionSync((sql) =>
        work({
          exec(query, ...bindings) {
            if (!/^\s*SELECT\b/i.test(query)) {
              writeQueries.push(query);
            }
            return sql.exec(query, ...bindings);
          },
        }),
      );

    const runner = createWorkspaceTransactionRunner<DomainSqlStorage>({
      transactionSync: countingTransactionSync,
      now: () => currentNowMs,
      closeSockets: () => {},
      publishRealtime: () => {},
      runMaintenance: async () => {},
      ensureAlarm: async () => {
        ensureAlarmCalls += 1;
        const nextAt = transactionSync((sql) =>
          computeNextMaintenanceAlarmAt({
            nowMs: currentNowMs,
            sweepSeconds: SWEEP_SECONDS,
            hasCadenceWork: false,
            nextSessionExpiryMs: nextActiveSessionExpiryMs(sql),
          }),
        );
        await ensureScheduledAlarm(alarmStorage, nextAt);
      },
    });

    const selectSessionEffects = (session: ReturnType<typeof authenticateSession>) =>
      session !== null && session.rolled ? { maintenance: "ensure_alarm" as const } : undefined;

    // Unknown token: returns null, writes nothing, and schedules no alarm.
    const unknown = await runner.run(
      (sql, nowMs) => authenticateSession(sql, "wrong_hash", nowMs),
      selectSessionEffects,
    );
    expect(unknown).toBeNull();
    expect(scheduledAt).toBeNull();
    expect(ensureAlarmCalls).toBe(0);
    expect(writeQueries).toEqual([]);

    // Valid token past the 1-hour roll interval (24h old): rolls expiry forward, writes once, and schedules alarm.
    const firstAuth = await runner.run(
      (sql, nowMs) => authenticateSession(sql, "tok_hash_1", nowMs),
      selectSessionEffects,
    );
    expect(firstAuth?.sessionId).toBe("ses_1");
    expect(firstAuth?.rolled).toBe(true);
    expect(scheduledAt).toBe(NOW + 30 * 86_400_000);
    expect(ensureAlarmCalls).toBe(1);
    expect(writeQueries).toHaveLength(1);

    // Inside the 1-hour interval (59m59.999s later): returns rolled=false, zero SQLite writes, zero alarm calls.
    writeQueries.length = 0;
    currentNowMs = NOW + SESSION_ROLL_INTERVAL_MS - 1;
    const unrolledAuth = await runner.run(
      (sql, nowMs) => authenticateSession(sql, "tok_hash_1", nowMs),
      selectSessionEffects,
    );
    expect(unrolledAuth?.sessionId).toBe("ses_1");
    expect(unrolledAuth?.rolled).toBe(false);
    expect(writeQueries).toEqual([]);
    expect(ensureAlarmCalls).toBe(1);
    const unchangedRow = db
      .prepare("SELECT last_used_at, expires_at FROM sessions WHERE id = 'ses_1'")
      .get() as { last_used_at: string; expires_at: string };
    expect(unchangedRow).toEqual({
      last_used_at: new Date(NOW).toISOString(),
      expires_at: new Date(NOW + 30 * 86_400_000).toISOString(),
    });

    // At the exact 1-hour interval boundary: rolls forward again and triggers ensureAlarm.
    currentNowMs = NOW + SESSION_ROLL_INTERVAL_MS;
    const secondRolledAuth = await runner.run(
      (sql, nowMs) => authenticateSession(sql, "tok_hash_1", nowMs),
      selectSessionEffects,
    );
    expect(secondRolledAuth?.sessionId).toBe("ses_1");
    expect(secondRolledAuth?.rolled).toBe(true);
    expect(writeQueries).toHaveLength(1);
    expect(ensureAlarmCalls).toBe(2);
    const rolledRow = db
      .prepare("SELECT last_used_at, expires_at FROM sessions WHERE id = 'ses_1'")
      .get() as { last_used_at: string; expires_at: string };
    expect(rolledRow).toEqual({
      last_used_at: new Date(currentNowMs).toISOString(),
      expires_at: new Date(currentNowMs + 30 * 86_400_000).toISOString(),
    });

    // Unparseable last_used_at rolls immediately to repair the row.
    writeQueries.length = 0;
    db.prepare("UPDATE sessions SET last_used_at = 'corrupt-timestamp' WHERE id = 'ses_1'").run();
    currentNowMs = NOW + SESSION_ROLL_INTERVAL_MS + 1_000;
    const repairedAuth = await runner.run(
      (sql, nowMs) => authenticateSession(sql, "tok_hash_1", nowMs),
      selectSessionEffects,
    );
    expect(repairedAuth?.rolled).toBe(true);
    expect(writeQueries).toHaveLength(1);
    expect(ensureAlarmCalls).toBe(3);

    // Even well inside the 1-hour interval, Membership deactivation is rejected synchronously and immediately.
    writeQueries.length = 0;
    db.prepare("UPDATE memberships SET status = 'deactivated' WHERE user_id = 'usr_alice'").run();
    const deactivatedAuth = await runner.run(
      (sql, nowMs) => authenticateSession(sql, "tok_hash_1", nowMs),
      selectSessionEffects,
    );
    expect(deactivatedAuth).toBeNull();
    expect(writeQueries).toEqual([]);
    expect(ensureAlarmCalls).toBe(3);

    // Reactivate Membership, then revoke the session: also rejected synchronously inside the interval.
    db.prepare("UPDATE memberships SET status = 'active' WHERE user_id = 'usr_alice'").run();
    db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = 'ses_1'").run(
      new Date(currentNowMs).toISOString(),
    );
    const revokedAuth = await runner.run(
      (sql, nowMs) => authenticateSession(sql, "tok_hash_1", nowMs),
      selectSessionEffects,
    );
    expect(revokedAuth).toBeNull();
    expect(writeQueries).toEqual([]);
    expect(ensureAlarmCalls).toBe(3);

    // Unrevoke, then advance clock to exact expiry: rejected synchronously.
    db.prepare("UPDATE sessions SET revoked_at = NULL WHERE id = 'ses_1'").run();
    currentNowMs = currentNowMs + 30 * 86_400_000;
    const expiredAuth = await runner.run(
      (sql, nowMs) => authenticateSession(sql, "tok_hash_1", nowMs),
      selectSessionEffects,
    );
    expect(expiredAuth).toBeNull();
    expect(writeQueries).toEqual([]);
    expect(ensureAlarmCalls).toBe(3);
  });

  it("coordinates Avatar reservation alarms, replacement fanout before awaited cleanup, and idempotent no-op removal", async () => {
    const { db, transactionSync } = createTransactionalSqlite();
    for (const migration of MIGRATIONS) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }

    const createdIso = new Date(NOW - 86_400_000).toISOString();
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_1', 'Test Workspace', '${createdIso}', '${createdIso}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
      VALUES ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'hash', '${createdIso}', '${createdIso}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
      VALUES ('usr_alice', 'wsp_1', 'admin', 'active', '${createdIso}', '${createdIso}');
      INSERT INTO conversations (id, kind, last_sequence, created_at)
      VALUES ('cnv_general', 'channel', 0, '${createdIso}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
      VALUES ('cnv_general', 'general', 'public', 1, '${createdIso}');
      INSERT INTO channel_members (conversation_id, user_id, joined_at)
      VALUES ('cnv_general', 'usr_alice', '${createdIso}');
    `);

    const events: string[] = [];
    let scheduledAt: number | null = null;
    const alarmStorage: AlarmStorage = {
      getAlarm: async () => scheduledAt,
      setAlarm: async (ts) => {
        scheduledAt = ts;
      },
    };
    const deletedR2Keys: string[] = [];

    const runner = createWorkspaceTransactionRunner<DomainSqlStorage>({
      transactionSync,
      now: () => NOW,
      closeSockets: (effect) => events.push(`close:${effect.kind}`),
      publishRealtime: (effect) => {
        if (effect.kind === "user.updated") {
          events.push(`publish:user.updated:${effect.user.avatar.imageUrl ?? "initials"}`);
        } else {
          events.push(`publish:${effect.kind}`);
        }
      },
      runMaintenance: async () => {
        events.push("maintenance:start");
        const keys = transactionSync((sql) =>
          listAvatarCleanupRows(sql).map((row) => row.object_key),
        );
        deletedR2Keys.push(...keys);
        if (keys.length > 0) {
          transactionSync((sql) => removeAvatarCleanupRows(sql, keys));
        }
        events.push(`maintenance:drained:${keys.join(",")}`);
      },
      ensureAlarm: async () => {
        const nextAt = transactionSync((sql) =>
          computeNextMaintenanceAlarmAt({
            nowMs: NOW,
            sweepSeconds: SWEEP_SECONDS,
            hasCadenceWork: hasPendingAvatarReservations(sql),
            nextSessionExpiryMs: nextActiveSessionExpiryMs(sql),
          }),
        );
        await ensureScheduledAlarm(alarmStorage, nextAt);
        events.push(`ensureAlarm:${scheduledAt ?? "none"}`);
      },
    });

    const limits = {
      pendingTtlSeconds: 60,
      uploadRateLimit: { maxAttempts: 5, windowSeconds: 300 },
      maxPendingCount: 2,
      maxWorkspaceBytes: 100 * 1024 * 1024,
    };

    // 1. Reserve first Avatar -> schedules cadence alarm.
    await runner.run(
      (sql, nowMs) =>
        beginAvatarUpload(
          sql,
          {
            userId: "usr_alice",
            avatarId: "avt_1",
            objectKey: "avtobj_1",
            contentType: "image/png",
            byteSize: 64,
          },
          limits,
          nowMs,
        ),
      (res) => (res.status !== "unauthenticated" ? { maintenance: "ensure_alarm" } : undefined),
    );
    expect(scheduledAt).toBe(CADENCE_AT);

    // 2. Promote first Avatar -> publishes user.updated, no cleanup needed.
    await runner.run(
      (sql, nowMs) =>
        setUserAvatar(
          sql,
          {
            userId: "usr_alice",
            avatarId: "avt_1",
            objectKey: "avtobj_1",
            contentType: "image/png",
            byteSize: 64,
          },
          nowMs,
        ),
      (res) => ({
        publishRealtime:
          res.status === "updated"
            ? [{ kind: "user.updated", user: toUserDirectoryIdentity(res.identity.user) }]
            : undefined,
        maintenance: res.queuedCleanup ? "run_maintenance" : undefined,
      }),
    );

    // 3. Reserve & promote replacement Avatar -> publishes user.updated BEFORE awaiting maintenance cleanup.
    await runner.run(
      (sql, nowMs) =>
        beginAvatarUpload(
          sql,
          {
            userId: "usr_alice",
            avatarId: "avt_2",
            objectKey: "avtobj_2",
            contentType: "image/png",
            byteSize: 64,
          },
          limits,
          nowMs,
        ),
      (res) => (res.status !== "unauthenticated" ? { maintenance: "ensure_alarm" } : undefined),
    );
    events.length = 0;

    await runner.run(
      (sql, nowMs) =>
        setUserAvatar(
          sql,
          {
            userId: "usr_alice",
            avatarId: "avt_2",
            objectKey: "avtobj_2",
            contentType: "image/png",
            byteSize: 64,
          },
          nowMs,
        ),
      (res) => ({
        publishRealtime:
          res.status === "updated"
            ? [{ kind: "user.updated", user: toUserDirectoryIdentity(res.identity.user) }]
            : undefined,
        maintenance: res.queuedCleanup ? "run_maintenance" : undefined,
      }),
    );
    expect(events).toEqual([
      "publish:user.updated:/api/avatars/avt_2",
      "maintenance:start",
      "maintenance:drained:avtobj_1",
    ]);

    // 4. Remove Avatar -> publishes initials user.updated BEFORE draining avtobj_2.
    events.length = 0;
    await runner.run(
      (sql, nowMs) => removeUserAvatar(sql, { userId: "usr_alice" }, nowMs),
      (res) =>
        res.status === "updated" && res.queuedCleanup
          ? {
              publishRealtime: [
                { kind: "user.updated", user: toUserDirectoryIdentity(res.identity.user) },
              ],
              maintenance: "run_maintenance",
            }
          : undefined,
    );
    expect(events).toEqual([
      "publish:user.updated:initials",
      "maintenance:start",
      "maintenance:drained:avtobj_2",
    ]);

    // 5. Removing again when already on initials -> zero effects.
    events.length = 0;
    await runner.run(
      (sql, nowMs) => removeUserAvatar(sql, { userId: "usr_alice" }, nowMs),
      (res) =>
        res.status === "updated" && res.queuedCleanup
          ? {
              publishRealtime: [
                { kind: "user.updated", user: toUserDirectoryIdentity(res.identity.user) },
              ],
              maintenance: "run_maintenance",
            }
          : undefined,
    );
    expect(events).toEqual([]);

    // 6. Reserve then discard failed upload -> drains abandoned object key immediately.
    await runner.run(
      (sql, nowMs) =>
        beginAvatarUpload(
          sql,
          {
            userId: "usr_alice",
            avatarId: "avt_3",
            objectKey: "avtobj_3",
            contentType: "image/png",
            byteSize: 64,
          },
          limits,
          nowMs,
        ),
      (res) => (res.status !== "unauthenticated" ? { maintenance: "ensure_alarm" } : undefined),
    );
    events.length = 0;
    await runner.run(
      (sql, nowMs) =>
        discardPendingAvatar(sql, { avatarId: "avt_3", userId: "usr_alice" }, nowMs),
      (res) =>
        res.status === "discarded" && res.queuedCleanup
          ? { maintenance: "run_maintenance" }
          : undefined,
    );
    expect(events).toEqual(["maintenance:start", "maintenance:drained:avtobj_3"]);
    expect(deletedR2Keys).toEqual(["avtobj_1", "avtobj_2", "avtobj_3"]);
  });
});

describe("Workspace DO Member directory authorization", () => {
  it("enforces active Membership inside the Workspace DO transaction for listDirectoryMembers", async () => {
    const { db, transactionSync } = createTransactionalSqlite();
    for (const migration of MIGRATIONS) {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }
    const createdAt = "2026-12-17T12:00:00.000Z";
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_1', 'Test Workspace', '${createdAt}', '${createdAt}');

      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
        ('usr_alice', 'alice@example.test', 'alice', 'Alice Active', 'hash', '${createdAt}', '${createdAt}'),
        ('usr_bob', 'bob@example.test', 'bob', 'Bob Active', 'hash', '${createdAt}', '${createdAt}'),
        ('usr_carol', 'carol@example.test', 'carol', 'Carol Inactive', 'hash', '${createdAt}', '${createdAt}');

      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
        ('usr_alice', 'wsp_1', 'admin', 'active', '${createdAt}', '${createdAt}'),
        ('usr_bob', 'wsp_1', 'member', 'active', '${createdAt}', '${createdAt}'),
        ('usr_carol', 'wsp_1', 'member', 'deactivated', '${createdAt}', '${createdAt}');
    `);

    const runner = createWorkspaceTransactionRunner<DomainSqlStorage>({
      transactionSync,
      closeSockets: () => {},
      publishRealtime: () => {},
      log: () => {},
      runMaintenance: async () => {},
      ensureAlarm: async () => {},
    });

    const activeResult = await runner.run((sql) =>
      listDirectoryMembers(sql, { actingUserId: "usr_bob" }),
    );
    expect(activeResult.status).toBe("ok");
    if (activeResult.status === "ok") {
      expect(activeResult.members.map((member) => member.handle)).toEqual(["alice", "bob"]);
      expect(JSON.stringify(activeResult.members)).not.toContain("@example.test");
    }

    const deactivatedResult = await runner.run((sql) =>
      listDirectoryMembers(sql, { actingUserId: "usr_carol" }),
    );
    expect(deactivatedResult).toEqual({ status: "forbidden" });

    const unknownResult = await runner.run((sql) =>
      listDirectoryMembers(sql, { actingUserId: "usr_missing" }),
    );
    expect(unknownResult).toEqual({ status: "forbidden" });
  });
});
