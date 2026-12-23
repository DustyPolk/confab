import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  REALTIME_CLOSE_REASONS,
  buildPresenceChangedEvent,
  buildPresenceSnapshotEvent,
  buildPresenceUpdatedEvent,
  buildSessionRevokedEvent,
  buildUserUpdatedEvent,
  parseRealtimeEventJson,
} from "../../src/shared/realtime";
import { createPresenceStore, EMPTY_PRESENCE_PROJECTION } from "../../src/web/presence-store";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";
import {
  partitionAuthorizedSockets,
  planPresence,
} from "../../src/worker/realtime/delivery";
import { createInMemoryRealtimePort } from "./in-memory-realtime";

describe("createPresenceStore", () => {
  it("folds presence.changed into one notification, and none when nothing changes", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createPresenceStore({ realtime });
    realtime.emit(buildPresenceSnapshotEvent(["usr_ada", "usr_bob"]));
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    const change = buildPresenceChangedEvent({ online: ["usr_carol", "usr_dave"], offline: ["usr_bob"] });
    realtime.emit(change);
    expect([...store.getSnapshot().onlineUserIds].sort()).toEqual(["usr_ada", "usr_carol", "usr_dave"]);
    expect(notifications).toBe(1);

    realtime.emit(change);
    expect(notifications).toBe(1);
  });

  it("folds presence.snapshot and presence.updated events and suppresses no-op notifications", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createPresenceStore({ realtime });
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    const initial = store.getSnapshot();
    expect(initial).toBe(EMPTY_PRESENCE_PROJECTION);
    expect(initial.isOnline("usr_ada")).toBe(false);
    expect(initial.statusOf("usr_ada")).toBe("offline");
    expect([...initial.onlineUserIds]).toEqual([]);

    // Initial snapshot populates online Members.
    realtime.emit(buildPresenceSnapshotEvent(["usr_ada", "usr_bob"]));
    expect(notifications).toBe(1);
    const afterSnapshot = store.getSnapshot();
    expect(afterSnapshot).not.toBe(initial);
    expect(afterSnapshot.isOnline("usr_ada")).toBe(true);
    expect(afterSnapshot.isOnline("usr_bob")).toBe(true);
    expect(afterSnapshot.isOnline("usr_carol")).toBe(false);
    expect(afterSnapshot.statusOf("usr_ada")).toBe("online");
    expect(afterSnapshot.statusOf("usr_carol")).toBe("offline");
    expect([...afterSnapshot.onlineUserIds].sort()).toEqual(["usr_ada", "usr_bob"]);

    // Identical snapshot (even in a different order) is a referential no-op.
    realtime.emit(buildPresenceSnapshotEvent(["usr_bob", "usr_ada"]));
    expect(notifications).toBe(1);
    expect(store.getSnapshot()).toBe(afterSnapshot);

    // A Member connecting transitions them online; duplicate online is a no-op.
    realtime.emit(buildPresenceUpdatedEvent("usr_carol", "online"));
    expect(notifications).toBe(2);
    const afterCarolOnline = store.getSnapshot();
    expect(afterCarolOnline.isOnline("usr_carol")).toBe(true);
    expect(afterCarolOnline.statusOf("usr_carol")).toBe("online");

    realtime.emit(buildPresenceUpdatedEvent("usr_carol", "online"));
    expect(notifications).toBe(2);
    expect(store.getSnapshot()).toBe(afterCarolOnline);

    // A Member disconnecting transitions them offline; duplicate offline is a no-op.
    realtime.emit(buildPresenceUpdatedEvent("usr_bob", "offline"));
    expect(notifications).toBe(3);
    const afterBobOffline = store.getSnapshot();
    expect(afterBobOffline.isOnline("usr_bob")).toBe(false);
    expect(afterBobOffline.statusOf("usr_bob")).toBe("offline");
    expect(afterBobOffline.isOnline("usr_ada")).toBe(true);
    expect(afterBobOffline.isOnline("usr_carol")).toBe(true);

    realtime.emit(buildPresenceUpdatedEvent("usr_bob", "offline"));
    expect(notifications).toBe(3);
    expect(store.getSnapshot()).toBe(afterBobOffline);

    // Unrelated realtime events never mutate Presence state.
    realtime.emit(
      buildUserUpdatedEvent({
        id: "usr_bob",
        handle: "bob",
        displayName: "Bob",
        avatar: { initials: "BO", color: "#0f766e", imageUrl: null },
      }, null),
    );
    realtime.emit(buildSessionRevokedEvent("session_revoked"));
    expect(notifications).toBe(3);
    expect(store.getSnapshot()).toBe(afterBobOffline);

    unsubscribe();
    store.dispose();
  });

  it("resets cleanly on reconnect via the fresh presence.snapshot without wiping a snapshot that arrived before onReconnect", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createPresenceStore({ realtime, initialUserId: "usr_ada" });

    // Pre-disconnect state: Ada and Bob are online.
    realtime.emit(buildPresenceSnapshotEvent(["usr_ada", "usr_bob"]));
    expect(store.getSnapshot().isOnline("usr_bob")).toBe(true);

    // While disconnected, Bob went offline and Carol came online.
    // On reconnect, the server immediately sends a fresh presence.snapshot,
    // and RealtimeProvider's async GET /api/auth/me resolves onReconnect afterwards.
    realtime.emit(buildPresenceSnapshotEvent(["usr_ada", "usr_carol"]));
    realtime.emitReconnect();

    const afterReconnect = store.getSnapshot();
    expect(afterReconnect.isOnline("usr_ada")).toBe(true);
    expect(afterReconnect.isOnline("usr_bob")).toBe(false);
    expect(afterReconnect.isOnline("usr_carol")).toBe(true);
    expect([...afterReconnect.onlineUserIds].sort()).toEqual(["usr_ada", "usr_carol"]);

    // Subsequent live diffs apply cleanly on top of the reconnected snapshot.
    realtime.emit(buildPresenceUpdatedEvent("usr_carol", "offline"));
    expect(store.getSnapshot().isOnline("usr_carol")).toBe(false);

    store.dispose();
  });

  it("clears Presence state on sign-out and User switch, and keeps state on same-User session sync", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createPresenceStore({ realtime, initialUserId: "usr_ada" });
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    realtime.emit(buildPresenceSnapshotEvent(["usr_ada", "usr_bob"]));
    expect(notifications).toBe(1);

    // Re-syncing the same User ID (e.g., rolling session refresh) preserves Presence.
    store.syncSession("usr_ada");
    expect(notifications).toBe(1);
    expect(store.getSnapshot().isOnline("usr_bob")).toBe(true);

    // Switching to a different User clears prior Presence cleanly.
    store.syncSession("usr_carol");
    expect(notifications).toBe(2);
    expect(store.getSnapshot().isOnline("usr_ada")).toBe(false);
    expect(store.getSnapshot().isOnline("usr_bob")).toBe(false);
    expect([...store.getSnapshot().onlineUserIds]).toEqual([]);

    // Populate again, then sign out (`null`) clears cleanly (and repeating is a no-op).
    realtime.emit(buildPresenceSnapshotEvent(["usr_carol", "usr_dave"]));
    expect(notifications).toBe(3);
    store.syncSession(null);
    expect(notifications).toBe(4);
    expect([...store.getSnapshot().onlineUserIds]).toEqual([]);

    store.syncSession(null);
    expect(notifications).toBe(4);

    store.dispose();
  });

  it("supports deferConnect and detaches realtime subscriptions cleanly on dispose", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createPresenceStore({ realtime, deferConnect: true });

    expect(realtime.eventListenerCount()).toBe(0);
    store.connect();
    store.connect(); // idempotent
    expect(realtime.eventListenerCount()).toBe(1);

    realtime.emit(buildPresenceSnapshotEvent(["usr_ada"]));
    expect(store.getSnapshot().isOnline("usr_ada")).toBe(true);

    store.dispose();
    expect(realtime.eventListenerCount()).toBe(0);

    realtime.emit(buildPresenceUpdatedEvent("usr_bob", "online"));
    expect(store.getSnapshot().isOnline("usr_bob")).toBe(false);
  });
});

function createDeliveryTestSql() {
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

  const now = new Date().toISOString();
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO workspace (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run("wks_1", "Hub Test Workspace", now, now);

  function seedMember(id: string, handle: string, sessionId: string, expiresAt = future): void {
    db.prepare(
      `INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, `${handle}@example.test`, handle, handle, "hash", now, now);
    db.prepare(
      `INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
       VALUES (?, 'wks_1', 'member', 'active', ?, ?)`,
    ).run(id, now, now);
    db.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, id, `tok_${sessionId}`, now, now, expiresAt);
  }

  function addSession(userId: string, sessionId: string, expiresAt = future): void {
    db.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, userId, `tok_${sessionId}`, now, now, expiresAt);
  }

  return { db, sql, seedMember, addSession };
}

describe("Realtime Hub socket partitioning and passive offline Presence planning", () => {
  it("classifies expired sockets as revocations and appends presence.updated (offline) only for Users with zero remaining active sockets", () => {
    const harness = createDeliveryTestSql();
    const nowMs = Date.now();
    const past = new Date(nowMs - 60_000).toISOString();
    harness.seedMember("usr_alice", "alice", "ses_alice");
    harness.seedMember("usr_bob", "bob", "ses_bob_expired", past);
    harness.seedMember("usr_carol", "carol", "ses_carol_active");
    harness.addSession("usr_carol", "ses_carol_expired", past);

    const candidates = [
      { webSocket: "ws_alice", identity: { userId: "usr_alice", sessionId: "ses_alice" } },
      { webSocket: "ws_bob_expired", identity: { userId: "usr_bob", sessionId: "ses_bob_expired" } },
      { webSocket: "ws_carol_active", identity: { userId: "usr_carol", sessionId: "ses_carol_active" } },
      { webSocket: "ws_carol_expired", identity: { userId: "usr_carol", sessionId: "ses_carol_expired" } },
      { webSocket: "ws_malformed", identity: null },
    ];
    const partitioned = partitionAuthorizedSockets(harness.sql, candidates, nowMs);

    expect(partitioned.authorized.map((entry) => entry.webSocket)).toEqual([
      "ws_alice",
      "ws_carol_active",
    ]);
    expect(partitioned.revocations).toEqual([
      { webSocket: "ws_bob_expired", reason: REALTIME_CLOSE_REASONS.sessionRevoked },
      { webSocket: "ws_carol_expired", reason: REALTIME_CLOSE_REASONS.sessionRevoked },
      { webSocket: "ws_malformed", reason: REALTIME_CLOSE_REASONS.sessionRevoked },
    ]);
    expect([...partitioned.onlineUserIds].sort()).toEqual(["usr_alice", "usr_carol"]);
    expect([...partitioned.revokedUserIds].sort()).toEqual(["usr_bob", "usr_carol"]);

    const { deliveries } = planPresence(
      harness.sql,
      candidates,
      { newSockets: new Set(), announced: new Map() },
      () => false,
      nowMs,
    );

    // Bob had 0 active sockets left -> offline broadcast to Alice and Carol.
    // Carol still has ws_carol_active -> NO offline broadcast for Carol.
    expect(
      deliveries.map((entry) => ({
        webSocket: entry.webSocket,
        event: parseRealtimeEventJson(entry.payload),
      })),
    ).toEqual([
      {
        webSocket: "ws_alice",
        event: { type: "presence.updated", payload: { userId: "usr_bob", status: "offline" } },
      },
      {
        webSocket: "ws_carol_active",
        event: { type: "presence.updated", payload: { userId: "usr_bob", status: "offline" } },
      },
    ]);
    harness.db.close();
  });

  it("announces several changes in one frame to clients that take it, and one by one to the others", () => {
    const harness = createDeliveryTestSql();
    for (const name of ["alice", "bob", "carol", "dave"]) {
      harness.seedMember(`usr_${name}`, name, `ses_${name}`);
    }
    const socketOf = (name: string) => ({
      webSocket: `ws_${name}`,
      identity: { userId: `usr_${name}`, sessionId: `ses_${name}` },
    });

    const { deliveries } = planPresence(
      harness.sql,
      [socketOf("alice"), socketOf("bob"), socketOf("carol")],
      {
        newSockets: new Set(["ws_carol"]),
        announced: new Map([
          ["usr_carol", "offline"],
          ["usr_dave", "online"],
          // Bob left and came back since the last announcement: nothing to say.
          ["usr_bob", "online"],
        ]),
      },
      (webSocket) => webSocket === "ws_alice",
      Date.now(),
    );

    expect(
      deliveries.map((entry) => [entry.webSocket, parseRealtimeEventJson(entry.payload)]),
    ).toEqual([
      ["ws_alice", { type: "presence.changed", payload: { online: ["usr_carol"], offline: ["usr_dave"] } }],
      ["ws_bob", { type: "presence.updated", payload: { userId: "usr_carol", status: "online" } }],
      ["ws_bob", { type: "presence.updated", payload: { userId: "usr_dave", status: "offline" } }],
      ["ws_carol", { type: "presence.snapshot", payload: { onlineUserIds: ["usr_alice", "usr_bob", "usr_carol"] } }],
    ]);
    harness.db.close();
  });
});
