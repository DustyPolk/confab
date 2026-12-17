/**
 * Presentation-free User identity projection store.
 *
 * Maintains a live overlay of `{ displayName, avatar }` keyed by User ID,
 * updated from `user.updated` realtime events and local `session.user` changes.
 * Clears stale pre-disconnect teammate entries on WebSocket reconnect while
 * preserving the signed-in User's identity so refreshed authoritative HTTP
 * responses are never overwritten by outdated local teammate state and older
 * un-refreshed Messages authored by self retain the current profile.
 */
import type { Avatar, MemberDirectoryEntry } from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";
import type { WebRealtimePort } from "./transport";

/** Minimal User reference carrying an ID and Display name (e.g., `AdminActor`). */
export interface NamedUserRef {
  readonly id: string;
  readonly displayName: string;
}

/** Minimal User reference carrying Display name and Avatar. */
export interface UserIdentityRef extends NamedUserRef {
  readonly avatar: Avatar;
}

/** Live projected identity fields for one User. */
export interface LiveUserIdentity {
  readonly displayName: string;
  readonly avatar: Avatar;
}

/** Immutable snapshot exposed to views via `useSyncExternalStore` or direct reads. */
export interface UserIdentityProjection {
  readonly version: number;
  resolveUser<T extends UserIdentityRef>(user: T): T;
  resolveDisplayName(user: NamedUserRef): string;
  get(userId: string): LiveUserIdentity | undefined;
}

export interface CreateUserIdentityStoreOptions {
  realtime: WebRealtimePort;
  /** Optional initial signed-in User to seed into the store. */
  initialUser?: UserIdentityRef | null;
  /**
   * Called when a `user.updated` realtime event updates the currently signed-in
   * User (for example when the User edits their profile in another open tab).
   */
  onCurrentUserUpdated?: (user: MemberDirectoryEntry) => void;
  /**
   * When true, defers subscribing to `realtime` until `connect()` is called.
   * Useful inside React StrictMode effects where mount/cleanup can run twice.
   */
  deferConnect?: boolean;
}

export interface UserIdentityStore {
  /** Subscribes to snapshot changes; returns an unsubscribe callback. */
  subscribe(listener: () => void): () => void;
  /** Returns the current immutable identity projection snapshot. */
  getSnapshot(): UserIdentityProjection;
  /**
   * Synchronizes the signed-in User from session state. Clears the overlay on
   * sign-out (`null`) or User switch, and projects local profile updates
   * immediately when the signed-in User's Display name or Avatar changed.
   */
  syncSession(user: UserIdentityRef | null): void;
  /** Updates the callback invoked when a remote `user.updated` matches the signed-in User. */
  setOnCurrentUserUpdated(callback: ((user: MemberDirectoryEntry) => void) | undefined): void;
  /** Attaches to the realtime port (idempotent). */
  connect(): void;
  /** Detaches from the realtime port and stops processing future events. */
  dispose(): void;
}

function copyAvatar(avatar: Avatar): Avatar {
  return {
    initials: avatar.initials,
    color: avatar.color,
    imageUrl: avatar.imageUrl,
  };
}

function sameAvatar(left: Avatar, right: Avatar): boolean {
  return (
    left.initials === right.initials &&
    left.color === right.color &&
    left.imageUrl === right.imageUrl
  );
}

function sameIdentity(left: LiveUserIdentity, right: LiveUserIdentity): boolean {
  return left.displayName === right.displayName && sameAvatar(left.avatar, right.avatar);
}

function buildProjection(
  version: number,
  overlay: ReadonlyMap<string, LiveUserIdentity>,
): UserIdentityProjection {
  return {
    version,
    resolveUser<T extends UserIdentityRef>(user: T): T {
      const live = overlay.get(user.id);
      if (live === undefined || sameIdentity(live, user)) {
        return user;
      }
      return {
        ...user,
        displayName: live.displayName,
        avatar: live.avatar,
      };
    },
    resolveDisplayName(user: NamedUserRef): string {
      return overlay.get(user.id)?.displayName ?? user.displayName;
    },
    get(userId: string): LiveUserIdentity | undefined {
      return overlay.get(userId);
    },
  };
}

/** Fallback projection with no overrides (returns every User reference unchanged). */
export const EMPTY_USER_IDENTITY_PROJECTION: UserIdentityProjection = buildProjection(
  0,
  new Map(),
);

export function createUserIdentityStore(
  options: CreateUserIdentityStoreOptions,
): UserIdentityStore {
  const { realtime } = options;
  let onCurrentUserUpdated = options.onCurrentUserUpdated;
  let currentSessionUser: (LiveUserIdentity & { readonly id: string }) | null = null;
  let overlay = new Map<string, LiveUserIdentity>();
  let version = 0;
  let snapshot: UserIdentityProjection = EMPTY_USER_IDENTITY_PROJECTION;
  const listeners = new Set<() => void>();
  let unsubscribeEvents: (() => void) | null = null;
  let unsubscribeReconnect: (() => void) | null = null;

  function publishSnapshot(): void {
    version += 1;
    snapshot = buildProjection(version, new Map(overlay));
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function applyIdentity(userId: string, next: LiveUserIdentity): boolean {
    const existing = overlay.get(userId);
    if (existing !== undefined && sameIdentity(existing, next)) {
      return false;
    }
    overlay.set(userId, {
      displayName: next.displayName,
      avatar: copyAvatar(next.avatar),
    });
    publishSnapshot();
    return true;
  }

  function clearOverlay(): void {
    if (overlay.size === 0) {
      return;
    }
    overlay = new Map();
    publishSnapshot();
  }

  function handleRealtimeEvent(event: RealtimeEvent): void {
    if (event.type !== "user.updated") {
      return;
    }
    const updated = event.payload.user;
    applyIdentity(updated.id, updated);
    if (currentSessionUser !== null && currentSessionUser.id === updated.id) {
      if (!sameIdentity(currentSessionUser, updated)) {
        currentSessionUser = {
          id: updated.id,
          displayName: updated.displayName,
          avatar: copyAvatar(updated.avatar),
        };
        onCurrentUserUpdated?.(updated);
      }
    }
  }

  function handleReconnect(): void {
    if (currentSessionUser === null) {
      clearOverlay();
      return;
    }
    const existingSelf = overlay.get(currentSessionUser.id);
    if (
      overlay.size === 1 &&
      existingSelf !== undefined &&
      sameIdentity(existingSelf, currentSessionUser)
    ) {
      return;
    }
    overlay = new Map([
      [
        currentSessionUser.id,
        {
          displayName: currentSessionUser.displayName,
          avatar: copyAvatar(currentSessionUser.avatar),
        },
      ],
    ]);
    publishSnapshot();
  }

  function syncSession(user: UserIdentityRef | null): void {
    if (user === null) {
      currentSessionUser = null;
      clearOverlay();
      return;
    }
    if (currentSessionUser !== null && currentSessionUser.id !== user.id) {
      overlay = new Map();
      currentSessionUser = {
        id: user.id,
        displayName: user.displayName,
        avatar: copyAvatar(user.avatar),
      };
      overlay.set(user.id, {
        displayName: user.displayName,
        avatar: copyAvatar(user.avatar),
      });
      publishSnapshot();
      return;
    }
    const existingInOverlay = overlay.get(user.id);
    if (
      currentSessionUser === null ||
      !sameIdentity(currentSessionUser, user) ||
      existingInOverlay === undefined ||
      !sameIdentity(existingInOverlay, user)
    ) {
      currentSessionUser = {
        id: user.id,
        displayName: user.displayName,
        avatar: copyAvatar(user.avatar),
      };
      applyIdentity(user.id, user);
    }
  }

  function connect(): void {
    if (unsubscribeEvents !== null) {
      return;
    }
    unsubscribeEvents = realtime.subscribe(handleRealtimeEvent);
    unsubscribeReconnect = realtime.onReconnect(handleReconnect);
  }

  function dispose(): void {
    if (unsubscribeEvents !== null) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    if (unsubscribeReconnect !== null) {
      unsubscribeReconnect();
      unsubscribeReconnect = null;
    }
  }

  if (options.initialUser !== undefined && options.initialUser !== null) {
    syncSession(options.initialUser);
  }
  if (options.deferConnect !== true) {
    connect();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    syncSession,
    setOnCurrentUserUpdated(callback) {
      onCurrentUserUpdated = callback;
    },
    connect,
    dispose,
  };
}
