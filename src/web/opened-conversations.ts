/**
 * The Conversations opened in this tab, kept in memory so that going back to one
 * shows it at once. This is the only owner of that memory.
 *
 * A Conversation that is not on screen keeps receiving realtime events but
 * requests nothing. What it may have missed is fetched when the Member goes back.
 * Showing something from here grants nothing: the server checks every request.
 */
import type { ConversationPin, MemberDirectoryEntry, MessageAuthor } from "../shared/api";
import { createChannelMembersStore, type ChannelMembersStore } from "./channel-members";
import { createConversationPinsStore, type ConversationPinsStore } from "./conversation-pins";
import { createConversationSyncEngine, type ConversationSyncEngine } from "./conversation-sync";
import { createLiveResource, type AccessEndHandlers, type LiveResourceStore } from "./live-resource";
import type { WebTransportPort } from "./transport";

/** How many Conversations are kept: as many as the Device copy may hold. */
export const MAX_OPENED_CONVERSATIONS = 30;

/** The first Message on screen, and how far its top is below the top of the list. */
export interface ReadingPlace {
  readonly messageId: string;
  readonly sequence: number;
  readonly offset: number;
}

export interface OpenedConversation {
  /** Where the Member was reading, or null when that was the newest Message. */
  place: ReadingPlace | null;
  /** The Messages. They load on the first `showTimeline`, around `anchorSequence` when given. */
  timeline(currentUser: MessageAuthor, anchorSequence?: number | null): ConversationSyncEngine;
  readonly members: ChannelMembersStore;
  readonly pins: ConversationPinsStore;
  /** The Messages are on screen, at `anchorSequence` when a link asked for that Message. */
  showTimeline(anchorSequence: number | null): void;
  leaveTimeline(): void;
}

export interface OpenedConversations {
  /** The active Members of the Workspace, which says who can be mentioned in any DM. */
  readonly directory: LiveResourceStore<readonly MemberDirectoryEntry[]>;
  /** The kept Conversation, or a new empty one. Counts as opening it. */
  get(conversationId: string): OpenedConversation;
  has(conversationId: string): boolean;
  /** Forgets one Conversation. */
  drop(conversationId: string): void;
  /** Forgets every Conversation that is not in the Member's list any more. */
  keepOnly(conversationIds: ReadonlySet<string>): void;
  /** Forgets everything. */
  clear(): void;
}

export interface OpenedConversationsOptions extends AccessEndHandlers {
  transport: WebTransportPort;
  fetchPins: (conversationId: string, signal: AbortSignal) => Promise<readonly ConversationPin[]>;
  fetchMembers: (signal: AbortSignal) => Promise<readonly MemberDirectoryEntry[]>;
  limit?: number;
}

interface Entry extends OpenedConversation {
  dispose(): void;
}

export function createOpenedConversations(options: OpenedConversationsOptions): OpenedConversations {
  const { transport, fetchPins, onSignedOut, onAccessLost } = options;
  const limit = options.limit ?? MAX_OPENED_CONVERSATIONS;
  /** Oldest opened first. */
  const entries = new Map<string, Entry>();
  /** Forgotten for good, so a screen that still holds one can't bring it back. */
  const dropped = new WeakSet<Entry>();
  let unsubscribe: (() => void) | null = null;
  const directory = createLiveResource<readonly MemberDirectoryEntry[]>({
    realtime: transport.realtime,
    load: options.fetchMembers,
    applyEvent: (members) => members,
    onSignedOut,
    onAccessLost,
    keepContent: true,
  });

  function forget(conversationId: string): void {
    const entry = entries.get(conversationId);
    if (entry !== undefined) {
      entries.delete(conversationId);
      entry.dispose();
    }
    if (entries.size === 0) {
      unsubscribe?.();
      unsubscribe = null;
    }
  }

  function drop(conversationId: string): void {
    const entry = entries.get(conversationId);
    if (entry !== undefined) {
      dropped.add(entry);
      forget(conversationId);
    }
  }

  function add(conversationId: string, entry: Entry): void {
    entries.set(conversationId, entry);
    unsubscribe ??= transport.realtime.subscribe((event) => {
      if (event.type === "conversation.updated" && event.payload.removed) {
        drop(event.payload.conversationId);
      }
    });
    for (const oldest of entries.keys()) {
      if (entries.size <= limit) {
        break;
      }
      forget(oldest);
    }
  }

  function create(conversationId: string): Entry {
    let engine: ConversationSyncEngine | null = null;
    const members = createChannelMembersStore({ transport, channelId: conversationId });
    members.setHandlers({ onSignedOut, onAccessLost });
    const pins = createConversationPinsStore({
      realtime: transport.realtime,
      conversationId,
      load: (signal) => fetchPins(conversationId, signal),
      onSignedOut,
      onAccessLost,
    });
    const entry: Entry = {
      place: null,
      members,
      pins,
      timeline(currentUser, anchorSequence = null) {
        engine ??= createConversationSyncEngine({
          target: { kind: "conversation", conversationId },
          currentUser,
          transport,
          callbacks: { onSignedOut, onAccessLost },
          initialAnchorSequence: anchorSequence,
          deferConnect: true,
        });
        return engine;
      },
      showTimeline(anchorSequence) {
        if (dropped.has(entry)) {
          return;
        }
        // React's StrictMode clears the store and goes on with the same screen.
        if (!entries.has(conversationId)) {
          add(conversationId, entry);
        }
        engine?.resume({ anchorSequence, placeSequence: entry.place?.sequence ?? null });
      },
      leaveTimeline() {
        if (engine?.getSnapshot().timeline.hasNewer === true) {
          // An old part of the history, reached by a jump. Going back shows the newest Messages.
          entry.place = null;
        }
        engine?.pause(entry.place?.sequence ?? null);
      },
      dispose() {
        engine?.dispose();
        members.dispose();
        pins.dispose();
      },
    };
    return entry;
  }

  return {
    directory,
    get(conversationId) {
      const kept = entries.get(conversationId);
      if (kept !== undefined) {
        entries.delete(conversationId);
        entries.set(conversationId, kept);
        return kept;
      }
      const entry = create(conversationId);
      add(conversationId, entry);
      return entry;
    },
    has: (conversationId) => entries.has(conversationId),
    drop,
    keepOnly(conversationIds) {
      for (const conversationId of [...entries.keys()]) {
        if (!conversationIds.has(conversationId)) {
          drop(conversationId);
        }
      }
    },
    clear() {
      for (const conversationId of [...entries.keys()]) {
        forget(conversationId);
      }
      directory.dispose();
    },
  };
}
