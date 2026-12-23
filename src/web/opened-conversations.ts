/**
 * The Conversations opened in this tab, kept in memory so that going back to one
 * shows it at once. This is the only owner of that memory. It starts with those from
 * the Device copy, and hands each one over to be saved there when it changes.
 *
 * A Conversation that is not on screen keeps receiving realtime events but
 * requests nothing. What it may have missed is fetched when the Member goes back.
 * Showing something from here grants nothing: the server checks every request.
 */
import type { ConversationPin, MemberDirectoryEntry, MessageAuthor } from "../shared/api";
import { createChannelMembersStore, type ChannelMembersStore } from "./channel-members";
import { createConversationPinsStore, type ConversationPinsStore } from "./conversation-pins";
import {
  createConversationSyncEngine,
  type ConversationSyncEngine,
} from "./conversation-sync";
import { createLiveResource, type AccessEndHandlers, type LiveResourceStore } from "./live-resource";
import { MAX_KEPT_CONVERSATIONS, MAX_KEPT_MESSAGES, type SavedConversation } from "./saved-copy";
import { ApiRequestError, type WebTransportPort } from "./transport";

/** How many Conversations are kept: as many as the Device copy may hold. */
export const MAX_OPENED_CONVERSATIONS = MAX_KEPT_CONVERSATIONS;
/** How long changes wait to be saved, so that a busy Conversation is not saved all the time. */
const SAVE_DELAY_MS = 500;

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
  /** The Member asked for a Conversation that may be on screen already. */
  openAgain(conversationId: string): void;
  /** Adds Conversations from the Device copy, the one opened last first, behind those opened here. */
  restore(saved: readonly SavedConversation[]): void;
  /** Saves now what still waits to be saved. */
  save(): void;
  /** Forgets one Conversation. */
  drop(conversationId: string): void;
  /**
   * Forgets a Conversation, on the device too, when `caught` says that the Member can't
   * open it any more. A refusal of something in it, such as one deleted Message, changes nothing.
   */
  refused(conversationId: string, caught: unknown): void;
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
  /** The acting Member, for the Conversations that are restored. */
  currentUser?: MessageAuthor;
  /** Where the Conversations are saved; nothing is saved without it. */
  onSave?: (conversation: SavedConversation) => void;
  /** The Member lost access to a Conversation that may have been saved. */
  onDropped?: (conversationId: string) => void;
}

/** How the server answers for a Conversation that the Member can't open. */
const REFUSAL_CODES: ReadonlySet<string> = new Set(["channel_member_required", "channel_not_found"]);

interface Entry extends OpenedConversation {
  openedAt: number;
  /** Nothing was loaded for it, or all of it was forgotten. */
  isEmpty(): boolean;
  save(): void;
  openAgain(): void;
  /** Starts following events with what was saved, without requesting anything. */
  follow(currentUser: MessageAuthor): void;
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
    options.onDropped?.(conversationId);
    const entry = entries.get(conversationId);
    if (entry !== undefined) {
      dropped.add(entry);
      forget(conversationId);
    }
  }

  function refused(conversationId: string, caught: unknown): void {
    if (!(caught instanceof ApiRequestError) || !REFUSAL_CODES.has(caught.code)) {
      return;
    }
    if (entries.get(conversationId)?.isEmpty() === true) {
      // A screen may still show it. Another new entry would only ask, and be refused, once more.
      options.onDropped?.(conversationId);
    } else {
      drop(conversationId);
    }
  }

  function add(conversationId: string, entry: Entry): void {
    entries.set(conversationId, entry);
    followEvents();
    for (const oldest of entries.keys()) {
      if (entries.size <= limit) {
        break;
      }
      forget(oldest);
    }
  }

  function followEvents(): void {
    unsubscribe ??= transport.realtime.subscribe((event) => {
      if (event.type === "conversation.updated" && event.payload.removed) {
        drop(event.payload.conversationId);
      }
    });
  }

  function create(conversationId: string, saved: SavedConversation | null = null): Entry {
    const handlers: AccessEndHandlers = {
      onSignedOut,
      onAccessLost: (caught) => {
        refused(conversationId, caught);
        return onAccessLost(caught);
      },
    };
    let engine: ConversationSyncEngine | null = null;
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    const members = createChannelMembersStore({
      transport,
      channelId: conversationId,
      saved: saved?.members,
    });
    const saveSoon = (): void => {
      if (options.onSave !== undefined) {
        saveTimer ??= setTimeout(save, SAVE_DELAY_MS);
      }
    };
    function cancelSave(): boolean {
      if (saveTimer === null) {
        return false;
      }
      clearTimeout(saveTimer);
      saveTimer = null;
      return true;
    }
    function save(): void {
      if (!cancelSave()) {
        return;
      }
      const newest = engine?.getNewest(MAX_KEPT_MESSAGES) ?? null;
      if (newest !== null) {
        options.onSave?.({
          ...newest,
          id: conversationId,
          members: members.getSnapshot().members,
          openedAt: entry.openedAt,
        });
      }
    }
    members.subscribe(saveSoon);
    members.setHandlers(handlers);
    const pins = createConversationPinsStore({
      realtime: transport.realtime,
      conversationId,
      load: (signal) => fetchPins(conversationId, signal),
      ...handlers,
    });
    const entry: Entry = {
      place: null,
      openedAt: saved?.openedAt ?? Date.now(),
      members,
      pins,
      isEmpty: () =>
        (engine?.getNewest(1) ?? null) === null &&
        members.getSnapshot().members === null &&
        pins.getSnapshot().value === null,
      timeline(currentUser, anchorSequence = null) {
        if (engine === null) {
          engine = createConversationSyncEngine({
            target: { kind: "conversation", conversationId },
            currentUser,
            transport,
            callbacks: handlers,
            saved,
            initialAnchorSequence: anchorSequence,
            deferConnect: true,
          });
          engine.subscribe(saveSoon);
        }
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
        engine?.resume({ anchorSequence, placeSequence: () => entry.place?.sequence ?? null });
        saveSoon();
      },
      leaveTimeline() {
        if (engine?.getSnapshot().timeline.hasNewer === true) {
          // An old part of the history, reached by a jump. Going back shows the newest Messages.
          entry.place = null;
        }
        engine?.pause(entry.place?.sequence ?? null);
      },
      openAgain: () => engine?.openAgain(),
      save,
      follow(currentUser) {
        const followed = entry.timeline(currentUser);
        followed.connect();
        followed.pause(null);
        // Nothing has changed yet.
        cancelSave();
      },
      dispose() {
        cancelSave();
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
        kept.openedAt = Date.now();
        entries.delete(conversationId);
        entries.set(conversationId, kept);
        return kept;
      }
      const entry = create(conversationId);
      add(conversationId, entry);
      return entry;
    },
    has: (conversationId) => entries.has(conversationId),
    openAgain: (conversationId) => entries.get(conversationId)?.openAgain(),
    restore(saved) {
      const { currentUser } = options;
      if (currentUser === undefined) {
        return;
      }
      const opened = [...entries];
      entries.clear();
      const free = saved
        .filter(({ id }) => !opened.some(([openedId]) => openedId === id))
        .slice(0, Math.max(0, limit - opened.length));
      for (const conversation of free.reverse()) {
        const entry = create(conversation.id, conversation);
        entries.set(conversation.id, entry);
        entry.follow(currentUser);
      }
      for (const [conversationId, entry] of opened) {
        entries.set(conversationId, entry);
      }
      if (entries.size > 0) {
        followEvents();
      }
    },
    save() {
      for (const entry of entries.values()) {
        entry.save();
      }
    },
    drop,
    refused,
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
