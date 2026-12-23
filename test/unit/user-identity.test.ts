import { describe, expect, it } from "vitest";

import type { MemberDirectoryEntry, MemberSummary, PublicUser } from "../../src/shared/api";
import { buildUserUpdatedEvent } from "../../src/shared/realtime";
import { createUserIdentityStore } from "../../src/web/user-identity-store";
import { createInMemoryRealtimePort } from "./in-memory-realtime";

const ADA_INITIAL: PublicUser = {
  id: "usr_ada",
  email: "ada@example.test",
  handle: "ada",
  displayName: "Ada Lovelace",
  avatar: { initials: "AL", color: "#0369a1", imageUrl: null },
  createdAt: "2026-12-16T12:00:00.000Z",
};

const BOB_INITIAL: MemberDirectoryEntry = {
  id: "usr_bob",
  handle: "bob",
  displayName: "Bob Builder",
  avatar: { initials: "BB", color: "#0f766e", imageUrl: null },
};

const BOB_ADMIN_SUMMARY: MemberSummary = {
  id: "usr_bob",
  email: "bob@example.test",
  handle: "bob",
  displayName: "Bob Builder",
  avatar: { initials: "BB", color: "#0f766e", imageUrl: null },
  role: "member",
  status: "active",
  createdAt: "2026-12-16T12:00:00.000Z",
  joinedAt: "2026-12-16T12:00:00.000Z",
  updatedAt: "2026-12-16T12:00:00.000Z",
  passwordReset: null,
  adminIssuedReset: null,
};

describe("createUserIdentityStore", () => {
  it("falls back to snapshot identity and projects live user.updated Display name and Avatar changes", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createUserIdentityStore({ realtime });
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    // Without live updates, references come back untouched (referentially stable).
    const initialProjection = store.getSnapshot();
    expect(initialProjection.resolveUser(BOB_INITIAL)).toBe(BOB_INITIAL);
    expect(initialProjection.resolveDisplayName({ id: "usr_bob", displayName: "Bob Builder" })).toBe(
      "Bob Builder",
    );

    // Receiving a teammate's user.updated projects both Display name and Avatar
    // onto every User reference shape without clobbering unrelated fields.
    const bobAvatar = { initials: "BM", color: "#0f766e", imageUrl: "/api/avatars/avt_bob1" };
    realtime.emit(
      buildUserUpdatedEvent({
        id: "usr_bob",
        handle: "bob",
        displayName: "Bob Maker",
        avatar: bobAvatar,
      }, null),
    );

    expect(notifications).toBe(1);
    const afterUpdate = store.getSnapshot();
    expect(afterUpdate).not.toBe(initialProjection);

    const resolvedDirectory = afterUpdate.resolveUser(BOB_INITIAL);
    expect(resolvedDirectory).toEqual({
      id: "usr_bob",
      handle: "bob",
      displayName: "Bob Maker",
      avatar: bobAvatar,
    });

    const resolvedAdminMember = afterUpdate.resolveUser(BOB_ADMIN_SUMMARY);
    expect(resolvedAdminMember).toEqual({
      ...BOB_ADMIN_SUMMARY,
      displayName: "Bob Maker",
      avatar: bobAvatar,
    });
    expect(resolvedAdminMember.email).toBe("bob@example.test");

    expect(afterUpdate.resolveDisplayName({ id: "usr_bob", displayName: "Bob Builder" })).toBe(
      "Bob Maker",
    );

    // Already-matching snapshots keep their reference; duplicate events are no-ops.
    const alreadyFresh: MemberDirectoryEntry = {
      id: "usr_bob",
      handle: "bob",
      displayName: "Bob Maker",
      avatar: { ...bobAvatar },
    };
    expect(afterUpdate.resolveUser(alreadyFresh)).toBe(alreadyFresh);

    realtime.emit(
      buildUserUpdatedEvent({
        id: "usr_bob",
        handle: "bob",
        displayName: "Bob Maker",
        avatar: { ...bobAvatar },
      }, null),
    );
    expect(notifications).toBe(1);
    expect(store.getSnapshot()).toBe(afterUpdate);

    // Removing the Avatar reverts imageUrl to null live.
    const revertedAvatar = { initials: "BM", color: "#0f766e", imageUrl: null };
    realtime.emit(
      buildUserUpdatedEvent({
        id: "usr_bob",
        handle: "bob",
        displayName: "Bob Maker",
        avatar: revertedAvatar,
      }, null),
    );
    expect(notifications).toBe(2);
    expect(store.getSnapshot().resolveUser(alreadyFresh).avatar).toEqual(revertedAvatar);

    unsubscribe();
    store.dispose();
  });

  it("syncs current session updates, notifies self user.updated for multi-tab sync, and clears on user switch or sign-out", () => {
    const realtime = createInMemoryRealtimePort();
    const selfUpdates: MemberDirectoryEntry[] = [];
    const store = createUserIdentityStore({
      realtime,
      initialUser: ADA_INITIAL,
      onCurrentUserUpdated: (user) => {
        selfUpdates.push(user);
      },
    });

    // Updating the signed-in session immediately projects across all snapshots of self.
    const adaRenamed: PublicUser = {
      ...ADA_INITIAL,
      displayName: "Ada Byron",
      avatar: { initials: "AB", color: "#0369a1", imageUrl: "/api/avatars/avt_ada1" },
    };
    store.syncSession(adaRenamed);
    expect(store.getSnapshot().resolveUser(ADA_INITIAL)).toEqual(adaRenamed);
    // Local session sync does not fire onCurrentUserUpdated; only remote user.updated for self does.
    expect(selfUpdates).toEqual([]);

    // A teammate update does not trigger onCurrentUserUpdated.
    realtime.emit(
      buildUserUpdatedEvent({
        ...BOB_INITIAL,
        displayName: "Bob Remote",
      }, null),
    );
    expect(selfUpdates).toEqual([]);

    // A user.updated event for the signed-in User (from another open tab) updates both overlay and callback.
    const adaFromTab2: MemberDirectoryEntry = {
      id: "usr_ada",
      handle: "ada",
      displayName: "Ada Countess",
      avatar: { initials: "AC", color: "#0369a1", imageUrl: "/api/avatars/avt_ada2" },
    };
    realtime.emit(buildUserUpdatedEvent(adaFromTab2, null));
    expect(selfUpdates).toEqual([adaFromTab2]);
    expect(store.getSnapshot().resolveUser(ADA_INITIAL).displayName).toBe("Ada Countess");
    expect(store.getSnapshot().resolveUser(ADA_INITIAL).avatar).toEqual(adaFromTab2.avatar);

    // Switching to another signed-in User clears previous overlay entries.
    const carol: PublicUser = {
      id: "usr_carol",
      email: "carol@example.test",
      handle: "carol",
      displayName: "Carol Danvers",
      avatar: { initials: "CD", color: "#15803d", imageUrl: null },
      createdAt: "2026-12-16T12:00:00.000Z",
    };
    store.syncSession(carol);
    expect(store.getSnapshot().resolveUser(BOB_INITIAL)).toBe(BOB_INITIAL);
    expect(store.getSnapshot().resolveUser(ADA_INITIAL)).toBe(ADA_INITIAL);

    // Signing out clears everything cleanly.
    store.syncSession(null);
    expect(store.getSnapshot().resolveUser(carol)).toBe(carol);

    store.dispose();
  });

  it("clears stale pre-disconnect overlay entries on reconnect so refreshed authoritative data wins", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createUserIdentityStore({
      realtime,
      initialUser: ADA_INITIAL,
    });

    // Before disconnect, Bob updated to "Bob Pre-Offline".
    realtime.emit(
      buildUserUpdatedEvent({
        ...BOB_INITIAL,
        displayName: "Bob Pre-Offline",
        avatar: { initials: "BP", color: "#0f766e", imageUrl: "/api/avatars/avt_old" },
      }, null),
    );
    expect(store.getSnapshot().resolveUser(BOB_INITIAL).displayName).toBe("Bob Pre-Offline");

    // While offline, Bob changed to "Bob Authoritative" and removed his Avatar.
    // On reconnect, stale pre-disconnect overlay state is cleared.
    realtime.emitReconnect();

    // Unchanged session re-renders after reconnect do not re-insert stale entries.
    store.syncSession(ADA_INITIAL);

    // Authoritative HTTP data fetched after reconnect must not be overwritten by "Bob Pre-Offline".
    const bobAuthoritative: MemberDirectoryEntry = {
      id: "usr_bob",
      handle: "bob",
      displayName: "Bob Authoritative",
      avatar: { initials: "BA", color: "#0f766e", imageUrl: null },
    };
    expect(store.getSnapshot().resolveUser(bobAuthoritative)).toBe(bobAuthoritative);

    // New live updates received after reconnect still project immediately.
    realtime.emit(
      buildUserUpdatedEvent({
        ...bobAuthoritative,
        displayName: "Bob Post-Reconnect",
      }, null),
    );
    expect(store.getSnapshot().resolveUser(bobAuthoritative).displayName).toBe("Bob Post-Reconnect");

    store.dispose();
  });

  it("retains the signed-in User's updated Display name and Avatar across reconnect while clearing stale teammate entries", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createUserIdentityStore({
      realtime,
      initialUser: ADA_INITIAL,
    });

    // Signed-in User edits Display name and uploads an Avatar.
    const adaUpdated: PublicUser = {
      ...ADA_INITIAL,
      displayName: "Ada Updated",
      avatar: { initials: "AU", color: "#0369a1", imageUrl: "/api/avatars/avt_ada_new" },
    };
    store.syncSession(adaUpdated);

    // Teammate also had a pre-disconnect overlay entry.
    realtime.emit(
      buildUserUpdatedEvent({
        ...BOB_INITIAL,
        displayName: "Bob Stale Pre-Disconnect",
        avatar: { initials: "BS", color: "#0f766e", imageUrl: "/api/avatars/avt_bob_stale" },
      }, null),
    );

    // WebSocket disconnects and reconnects; session re-sync receives the identical session object.
    realtime.emitReconnect();
    store.syncSession({ ...adaUpdated, avatar: { ...adaUpdated.avatar } });

    // An older un-refreshed Message authored by Ada still resolves to her updated Display name & Avatar.
    const olderAdaAuthor: MemberDirectoryEntry = {
      id: ADA_INITIAL.id,
      handle: ADA_INITIAL.handle,
      displayName: ADA_INITIAL.displayName,
      avatar: ADA_INITIAL.avatar,
    };
    const resolvedSelf = store.getSnapshot().resolveUser(olderAdaAuthor);
    expect(resolvedSelf.displayName).toBe("Ada Updated");
    expect(resolvedSelf.avatar).toEqual(adaUpdated.avatar);

    // Stale teammate overlay entry WAS cleared so refreshed authoritative teammate data wins.
    const bobAuthoritative: MemberDirectoryEntry = {
      id: "usr_bob",
      handle: "bob",
      displayName: "Bob Refreshed",
      avatar: { initials: "BR", color: "#0f766e", imageUrl: null },
    };
    expect(store.getSnapshot().resolveUser(bobAuthoritative)).toBe(bobAuthoritative);

    store.dispose();
  });

  it("detaches all realtime subscriptions cleanly on dispose", () => {
    const realtime = createInMemoryRealtimePort();
    const store = createUserIdentityStore({ realtime });

    expect(realtime.eventListenerCount()).toBe(1);
    expect(realtime.reconnectListenerCount()).toBe(1);

    store.dispose();

    expect(realtime.eventListenerCount()).toBe(0);
    expect(realtime.reconnectListenerCount()).toBe(0);

    realtime.emit(
      buildUserUpdatedEvent({
        ...BOB_INITIAL,
        displayName: "Ignored After Dispose",
      }, null),
    );
    expect(store.getSnapshot().resolveUser(BOB_INITIAL).displayName).toBe("Bob Builder");
  });
});
