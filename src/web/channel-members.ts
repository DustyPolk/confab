/**
 * The one member list of the open Channel, free of React.
 *
 * The Channel header, Members panel, mention suggestions, Assignee picker, and
 * the option to delete Channel content all read this list, so they always agree.
 */
import type { MemberDirectoryEntry } from "../shared/api";
import type { AccessEndHandlers } from "./live-resource";
import { ApiRequestError, type WebTransportPort } from "./transport";

/** How long changes announced close together wait, so that they cause one fetch. */
const CHANGE_DEBOUNCE_MS = 50;

export interface ChannelMembersSnapshot {
  /** Null until the first load succeeds. */
  readonly members: readonly MemberDirectoryEntry[] | null;
  /** Why the first load failed. A failed refresh keeps the last list and shows nothing. */
  readonly error: string | null;
}

export interface ChannelMembersStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ChannelMembersSnapshot;
  /** Starts loading and following changes and reconnects (idempotent). */
  connect(): void;
  /** Stops following and drops a load in flight. */
  dispose(): void;
  /** Off screen: only notes that the list changed, and leaves loading it for `resume`. */
  pause(): void;
  /** On screen again: connects, or loads a list that changed or failed to load meanwhile. */
  resume(): void;
  /** Loads the list again, keeping the last one meanwhile. */
  refresh(): void;
  /** Adds a Member. Rejects with the reason when the server refuses. */
  add(userId: string): Promise<void>;
  /** Removes a Channel member. Rejects with the reason when the server refuses. */
  remove(userId: string): Promise<void>;
  setHandlers(handlers: AccessEndHandlers): void;
}

/** The order the server lists Channel members in: by display name, then Handle. */
export function sortMembers(members: readonly MemberDirectoryEntry[]): MemberDirectoryEntry[] {
  return [...members].sort(
    (left, right) =>
      left.displayName.localeCompare(right.displayName, undefined, { sensitivity: "base" }) ||
      left.handle.localeCompare(right.handle),
  );
}

/** Whether two answers from the server say the same, so nothing needs to redraw. */
function sameMembers(
  left: readonly MemberDirectoryEntry[] | null,
  right: readonly MemberDirectoryEntry[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function createChannelMembersStore(options: {
  transport: WebTransportPort;
  channelId: string;
}): ChannelMembersStore {
  const { transport, channelId } = options;
  const listeners = new Set<() => void>();
  let snapshot: ChannelMembersSnapshot = { members: null, error: null };
  let handlers: AccessEndHandlers | null = null;
  let unsubscribe: (() => void) | null = null;
  let loading: AbortController | null = null;
  let loadsStarted = 0;
  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  /** A change was announced that the load in flight may have missed. */
  let changedWhileLoading = false;
  let paused = false;
  /** The list may be out of date, so `resume` loads it again. */
  let outdated = false;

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

  /** Drops the load in flight and any wait to start one. */
  function cancelLoads(): void {
    loading?.abort();
    loading = null;
    if (changeTimer !== null) {
      clearTimeout(changeTimer);
      changeTimer = null;
    }
    changedWhileLoading = false;
  }

  /**
   * Loads again soon after the server announces a change. It lets a load in
   * flight finish first, so a steady stream of changes cannot hold the list back.
   */
  function handleChange(): void {
    if (paused) {
      outdated = true;
      return;
    }
    changeTimer ??= setTimeout(() => {
      changeTimer = null;
      if (loading === null) {
        void load();
      } else {
        changedWhileLoading = true;
      }
    }, CHANGE_DEBOUNCE_MS);
  }

  /** Replaces any load in flight, so an older answer cannot win. */
  async function load(): Promise<void> {
    if (unsubscribe === null) {
      return;
    }
    cancelLoads();
    const controller = new AbortController();
    loading = controller;
    loadsStarted += 1;
    outdated = false;
    publish({ members: snapshot.members, error: null });
    try {
      const { members } = await transport.fetchChannelMembers(channelId, controller.signal);
      if (!controller.signal.aborted) {
        loading = null;
        publish({
          members: sameMembers(snapshot.members, members) ? snapshot.members : members,
          error: null,
        });
        if (changedWhileLoading) {
          void load();
        }
      }
    } catch (caught) {
      if (controller.signal.aborted) {
        return;
      }
      loading = null;
      outdated = true;
      if (changedWhileLoading) {
        // The next load reports a problem that lasts.
        void load();
        return;
      }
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
    const loadsBefore = loadsStarted;
    try {
      const update = await request();
      const { members, error } = snapshot;
      if (members !== null) {
        publish({ members: update(members), error });
      }
      // A load since the request may have read the list before this change, or
      // already show a later one that this answer knows nothing about.
      if (members === null || loading !== null || loadsStarted !== loadsBefore) {
        void load();
      }
    } catch (caught) {
      await reportEnded(caught);
      throw caught;
    }
  }

  function connect(): void {
    if (unsubscribe !== null) {
      return;
    }
    const unsubscribeEvents = transport.realtime.subscribe((event) => {
      // The server sends `presence.snapshot` when a connection opens. A change
      // before the tab's first one was not announced, and that one is no reconnect.
      if (
        event.type === "presence.snapshot" ||
        (event.type === "channel-members.updated" && event.payload.conversationId === channelId)
      ) {
        handleChange();
      }
    });
    const unsubscribeReconnect = transport.realtime.onReconnect(() => {
      if (paused) {
        outdated = true;
      } else {
        void load();
      }
    });
    unsubscribe = () => {
      unsubscribeEvents();
      unsubscribeReconnect();
    };
    void load();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    connect,
    dispose() {
      unsubscribe?.();
      unsubscribe = null;
      cancelLoads();
    },
    pause() {
      paused = true;
      if (changeTimer !== null) {
        clearTimeout(changeTimer);
        changeTimer = null;
        outdated = true;
      }
    },
    resume() {
      paused = false;
      if (unsubscribe === null) {
        connect();
      } else if (outdated) {
        void load();
      }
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
