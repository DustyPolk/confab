/**
 * The one member list of the open Channel, free of React.
 *
 * The Channel header, Members panel, mention suggestions, Assignee picker, and
 * the option to delete Channel content all read this list, so they always agree.
 */
import type { MemberDirectoryEntry } from "../shared/api";
import { ApiRequestError, type WebTransportPort } from "./transport";

export interface ChannelMembersSnapshot {
  /** Null until the first load succeeds. */
  readonly members: readonly MemberDirectoryEntry[] | null;
  /** Why the first load failed. A failed refresh keeps the last list and shows nothing. */
  readonly error: string | null;
}

export interface ChannelMembersHandlers {
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
}

export interface ChannelMembersStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ChannelMembersSnapshot;
  /** Starts loading and following reconnects (idempotent). */
  connect(): void;
  /** Stops following and drops a load in flight. */
  dispose(): void;
  /** Loads the list again, keeping the last one meanwhile. */
  refresh(): void;
  /** Adds a Member. Rejects with the reason when the server refuses. */
  add(userId: string): Promise<void>;
  /** Removes a Channel member. Rejects with the reason when the server refuses. */
  remove(userId: string): Promise<void>;
  setHandlers(handlers: ChannelMembersHandlers): void;
}

/** The order the server lists Channel members in: by display name, then Handle. */
export function sortMembers(members: readonly MemberDirectoryEntry[]): MemberDirectoryEntry[] {
  return [...members].sort(
    (left, right) =>
      left.displayName.localeCompare(right.displayName, undefined, { sensitivity: "base" }) ||
      left.handle.localeCompare(right.handle),
  );
}

export function createChannelMembersStore(options: {
  transport: WebTransportPort;
  channelId: string;
}): ChannelMembersStore {
  const { transport, channelId } = options;
  const listeners = new Set<() => void>();
  let snapshot: ChannelMembersSnapshot = { members: null, error: null };
  let handlers: ChannelMembersHandlers | null = null;
  let unsubscribeReconnect: (() => void) | null = null;
  let loading: AbortController | null = null;

  function publish(next: ChannelMembersSnapshot): void {
    if (next.members === snapshot.members && next.error === snapshot.error) {
      return;
    }
    snapshot = next;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  /** Tells the app when the session or access has ended. */
  async function reportEnded(caught: unknown): Promise<void> {
    if (!(caught instanceof ApiRequestError)) {
      return;
    }
    if (caught.status === 401) {
      handlers?.onSignedOut();
    } else if (caught.status === 403 || caught.status === 404) {
      await handlers?.onAccessLost();
    }
  }

  /** Replaces any load in flight, so an older answer cannot win. */
  async function load(): Promise<void> {
    if (unsubscribeReconnect === null) {
      return;
    }
    loading?.abort();
    const controller = new AbortController();
    loading = controller;
    publish({ members: snapshot.members, error: null });
    try {
      const { members } = await transport.fetchChannelMembers(channelId, controller.signal);
      if (!controller.signal.aborted) {
        loading = null;
        publish({ members, error: null });
      }
    } catch (caught) {
      if (controller.signal.aborted) {
        return;
      }
      loading = null;
      const isSignedOut = caught instanceof ApiRequestError && caught.status === 401;
      if (snapshot.members === null && !isSignedOut) {
        publish({
          members: null,
          error:
            caught instanceof ApiRequestError
              ? caught.message
              : "Could not load Members. Please try again.",
        });
      }
      await reportEnded(caught);
    }
  }

  /** Makes a change on the server, then in the list. */
  async function change(
    request: () => Promise<
      (members: readonly MemberDirectoryEntry[]) => readonly MemberDirectoryEntry[]
    >,
  ): Promise<void> {
    try {
      const update = await request();
      const { members, error } = snapshot;
      if (members !== null) {
        publish({ members: update(members), error });
      }
      // A load in flight may have read the list before this change.
      if (members === null || loading !== null) {
        void load();
      }
    } catch (caught) {
      await reportEnded(caught);
      throw caught;
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    connect() {
      if (unsubscribeReconnect === null) {
        unsubscribeReconnect = transport.realtime.onReconnect(() => void load());
        void load();
      }
    },
    dispose() {
      unsubscribeReconnect?.();
      unsubscribeReconnect = null;
      loading?.abort();
      loading = null;
    },
    refresh() {
      void load();
    },
    add: (userId) =>
      change(async () => {
        const { member } = await transport.addChannelMember(channelId, userId);
        return (members) =>
          sortMembers([...members.filter((entry) => entry.id !== member.id), member]);
      }),
    remove: (userId) =>
      change(async () => {
        await transport.removeChannelMember(channelId, userId);
        return (members) => members.filter((entry) => entry.id !== userId);
      }),
    setHandlers(next) {
      handlers = next;
    },
  };
}
