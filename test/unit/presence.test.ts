import { describe, expect, it } from "vitest";

import {
  buildPresenceSnapshotEvent,
  buildPresenceUpdatedEvent,
  buildSessionRevokedEvent,
  buildUserUpdatedEvent,
} from "../../src/shared/realtime";
import { createPresenceStore, EMPTY_PRESENCE_PROJECTION } from "../../src/web/presence-store";
import { createInMemoryRealtimePort } from "./in-memory-realtime";

describe("createPresenceStore", () => {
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
      }),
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
