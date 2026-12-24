import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationPin, MemberDirectoryEntry, Message } from "../../src/shared/api";
import {
  buildChannelMembersUpdatedEvent,
  buildMessageCreatedEvent,
  buildMessageDeletedEvent,
  buildMessageUpdatedEvent,
  buildMessageRefreshedEvent,
} from "../../src/shared/realtime";
import {
  createOpenedConversations,
  type OpenedConversation,
  type OpenedConversationsOptions,
} from "../../src/web/opened-conversations";
import type { SavedConversation } from "../../src/web/saved-copy";
import { ApiRequestError } from "../../src/web/transport";
import { createInMemoryWebTransport, flushMicrotasks } from "./in-memory-transport";

const PAGE = 50;
const ada: MemberDirectoryEntry = {
  id: "usr_ada",
  handle: "ada",
  displayName: "Ada",
  avatar: { initials: "A", color: "#0369a1", imageUrl: null },
};
const bob: MemberDirectoryEntry = { ...ada, id: "usr_bob", handle: "bob", displayName: "Bob" };

function message(conversationId: string, sequence: number, changes: Partial<Message> = {}): Message {
  return {
    id: `${conversationId}_${sequence}`,
    conversationId,
    sequence,
    author: bob,
    body: `message ${sequence}`,
    attachments: [],
    mentions: [],
    channelMention: null,
    clientMessageId: `client_${conversationId}_${sequence}`,
    rootMessageId: null,
    thread: { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 },
    reactions: [],
    reactionsVersion: 0,
    linkPreview: null,
    linkPreviewVersion: 0,
    threadParticipant: false,
    unreadReplyCount: 0,
    createdAt: "2026-12-22T12:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    ...changes,
  };
}

/** A tab whose server holds the Messages in `history`, in pages like the real one. */
function setup(options: Partial<OpenedConversationsOptions> = {}, initialCount = 3) {
  const history = new Map<string, Message[]>();
  const historyOf = (id: string): Message[] => {
    let messages = history.get(id);
    if (messages === undefined) {
      messages = Array.from({ length: initialCount }, (_, i) => message(id, i + 1));
      history.set(id, messages);
    }
    return messages;
  };
  const failure: { error: Error | null } = { error: null };
  const transport = createInMemoryWebTransport({
    fetchMessages: async (id, { before, around, limit } = {}) => {
      if (failure.error !== null) {
        throw failure.error;
      }
      const all = historyOf(id);
      const end = around ? Number(around) + PAGE / 2 : before ? Number(before) - 1 : all.length;
      const window = all.slice(0, end).slice(-(limit ?? PAGE));
      const cursor = window[0] !== undefined && window[0].sequence > 1 ? String(window[0].sequence) : null;
      const hasNewer = around != null && end < all.length;
      return {
        messages: [...window].reverse(),
        nextCursor: cursor,
        hasOlder: cursor !== null,
        hasNewer,
        nextBeforeCursor: cursor,
        nextAfterCursor: hasNewer ? String(window.at(-1)!.sequence) : null,
        latestSequence: all.length,
      };
    },
    fetchChannelMembers: async () => ({ members: [ada, bob] }),
  });
  const fetchPins = vi.fn(async (): Promise<readonly ConversationPin[]> => []);
  const onSignedOut = vi.fn();
  const onAccessLost = vi.fn(async () => undefined);
  const opened = createOpenedConversations({
    transport,
    fetchPins,
    fetchMembers: async () => [ada, bob],
    onSignedOut,
    onAccessLost,
    ...options,
  });

  let onScreen: OpenedConversation | null = null;
  const leave = (): void => {
    if (onScreen !== null) {
      onScreen.leaveTimeline();
      onScreen.members.pause();
      onScreen.pins.pause();
      onScreen = null;
    }
  };
  return {
    opened,
    transport,
    historyOf,
    failure,
    fetchPins,
    onSignedOut,
    onAccessLost,
    leave,
    /** What a Member sees in the first frame after opening a Conversation. */
    show(id: string, anchorSequence: number | null = null) {
      leave();
      onScreen = opened.get(id);
      const { timeline } = onScreen.timeline(ada, anchorSequence).getSnapshot();
      onScreen.showTimeline(anchorSequence);
      onScreen.members.resume();
      onScreen.pins.resume();
      return { conversation: onScreen, timeline };
    },
    sequences: (id: string) =>
      opened
        .get(id)
        .timeline(ada)
        .getSnapshot()
        .timeline.entries.map((entry) => (entry.kind === "sent" ? entry.message.sequence : 0)),
    requests: () =>
      transport.calls.fetchMessages.length +
      transport.calls.fetchChannelMembers.length +
      fetchPins.mock.calls.length,
    /** Someone else posts; `live` says whether this tab hears of it. */
    post(id: string, live = true) {
      const all = historyOf(id);
      const next = message(id, all.length + 1);
      all.push(next);
      if (live) {
        transport.realtime.emit(buildMessageCreatedEvent(next, null));
      }
    },
  };
}

type Tab = ReturnType<typeof setup>;
const bodies = (tab: Tab, id: string) =>
  tab.opened
    .get(id)
    .timeline(ada)
    .getSnapshot()
    .timeline.entries.map((entry) => (entry.kind === "sent" ? entry.message.body : entry.body));

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("going back to a Conversation", () => {
  it("shows its Messages at once and requests nothing", async () => {
    const tab = setup();
    expect(tab.show("one").timeline.loading).toBe(true);
    await flushMicrotasks();
    tab.show("two");
    await flushMicrotasks();
    const before = tab.requests();

    const { timeline } = tab.show("one");

    expect(timeline.loading).toBe(false);
    expect(timeline.entries).toHaveLength(3);
    await flushMicrotasks();
    expect(tab.requests()).toBe(before);
    expect(tab.opened.get("one").members.getSnapshot().members).toEqual([ada, bob]);
  });

  it("has the Messages, edits, deletions, and Reactions that happened meanwhile", async () => {
    const tab = setup();
    tab.show("one");
    await flushMicrotasks();
    tab.show("two");
    await flushMicrotasks();
    const before = tab.requests();

    const { realtime } = tab.transport;
    tab.post("one");
    realtime.emit(
      buildMessageUpdatedEvent(
        message("one", 1, { body: "edited", editedAt: "2026-12-22T12:01:00.000Z" }),
        null,
      ),
    );
    realtime.emit(
      buildMessageDeletedEvent(
        message("one", 2, { body: "", deletedAt: "2026-12-22T12:01:00.000Z" }),
        null,
      ),
    );
    const reactions = [{ emoji: "👍", count: 1, reacted: false }] as unknown as Message["reactions"];
    realtime.emit(buildMessageRefreshedEvent("reaction.updated", message("one", 3, { reactions, reactionsVersion: 1 })));

    const { timeline } = tab.show("one");
    expect(bodies(tab, "one")).toEqual(["edited", "", "message 3", "message 4"]);
    expect(timeline.entries[2]).toMatchObject({ message: { reactions } });
    expect(tab.requests()).toBe(before);
  });

  it("keeps the reading place, and the Messages around it", async () => {
    const tab = setup({}, 300);
    const { conversation } = tab.show("one");
    await flushMicrotasks();
    for (let i = 0; i < 3; i += 1) {
      await conversation.timeline(ada).loadOlder();
    }
    expect(tab.sequences("one")).toEqual(range(101, 300));
    conversation.place = { messageId: "one_160", sequence: 160, offset: -7 };

    tab.show("two");
    expect(tab.show("one").conversation.place).toEqual({
      messageId: "one_160",
      sequence: 160,
      offset: -7,
    });
    expect(tab.sequences("one")).toEqual(range(110, 300));
    // What was let go of can be loaded again, without a hole.
    await tab.opened.get("one").timeline(ada).loadOlder();
    expect(tab.sequences("one")).toEqual(range(60, 300));
  });

  it("ignores older Messages that arrive after they were let go of", async () => {
    const tab = setup({}, 300);
    const engine = tab.show("one").conversation.timeline(ada);
    await flushMicrotasks();
    await engine.loadOlder();
    const loading = engine.loadOlder();
    tab.leave();
    await loading;
    expect(tab.sequences("one")).toEqual(range(251, 300));
    expect(engine.getSnapshot().timeline.older.loading).toBe(false);
  });

  it("shows the newest Messages after a jump to an old one", async () => {
    const tab = setup({}, 300);
    tab.show("one", 100);
    await flushMicrotasks();
    expect(tab.opened.get("one").timeline(ada).getSnapshot().timeline.hasNewer).toBe(true);
    tab.show("two");
    await flushMicrotasks();

    const { timeline } = tab.show("one");
    expect(timeline).toMatchObject({ loading: false, hasNewer: false, anchoredSequence: null });
    expect(tab.sequences("one")).toEqual(range(251, 300));
  });

  it("jumps to an old Message when the link asks for it", async () => {
    const tab = setup({}, 300);
    tab.show("one");
    await flushMicrotasks();
    tab.show("two");
    tab.show("one", 100);
    await flushMicrotasks();
    expect(tab.sequences("one")).toContain(100);
  });

  it("tries again when the first load failed", async () => {
    const tab = setup();
    tab.failure.error = new Error("offline");
    tab.show("one");
    await flushMicrotasks();
    tab.failure.error = null;
    tab.show("two");
    tab.show("one");
    await flushMicrotasks();
    expect(tab.sequences("one")).toEqual([1, 2, 3]);
  });
});

describe("after a lost connection", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  async function openBoth(tab: Tab): Promise<void> {
    tab.show("one");
    await flushMicrotasks();
    tab.show("two");
    await flushMicrotasks();
  }

  it("fetches what a Conversation missed when the Member goes back, not before", async () => {
    const tab = setup();
    await openBoth(tab);
    tab.post("one", false);
    tab.historyOf("one")[0] = message("one", 1, {
      body: "edited",
      editedAt: "2026-12-22T12:01:00.000Z",
    });
    tab.transport.calls.fetchMessages.length = 0;
    tab.transport.realtime.emitReconnect();
    await flushMicrotasks();
    expect(tab.transport.calls.fetchMessages.map((call) => call.conversationId)).toEqual(["two"]);

    expect(tab.show("one").timeline).toMatchObject({ loading: false, loaded: true });
    await flushMicrotasks();
    expect(bodies(tab, "one")).toEqual(["edited", "message 2", "message 3", "message 4"]);

    // Caught up: going back again needs nothing.
    const before = tab.requests();
    tab.show("two");
    tab.show("one");
    await flushMicrotasks();
    expect(tab.requests()).toBe(before);
  });

  it("fetches down to the reading place, and shows nothing from before the loss as current", async () => {
    const tab = setup({}, 300);
    const { conversation } = tab.show("one");
    await flushMicrotasks();
    await conversation.timeline(ada).loadOlder();
    await conversation.timeline(ada).loadOlder();
    conversation.place = { messageId: "one_170", sequence: 170, offset: 0 };
    tab.show("two");
    await flushMicrotasks();
    tab.historyOf("one")[169] = message("one", 170, {
      body: "",
      deletedAt: "2026-12-22T12:01:00.000Z",
    });
    for (let i = 0; i < 30; i += 1) {
      tab.post("one", false);
    }
    tab.transport.realtime.emitReconnect();

    tab.show("one");
    await flushMicrotasks(12);
    const sequences = tab.sequences("one");
    expect(sequences).toEqual(range(sequences[0]!, 330));
    expect(sequences[0]).toBeLessThanOrEqual(170);
    expect(bodies(tab, "one")[sequences.indexOf(170)]).toBe("");
  });

  it("tries again on the next visit when the fetch failed", async () => {
    const tab = setup();
    await openBoth(tab);
    tab.post("one", false);
    tab.transport.realtime.emitReconnect();
    await flushMicrotasks();
    tab.failure.error = new Error("offline");
    tab.show("one");
    await flushMicrotasks();
    expect(tab.sequences("one")).toEqual([1, 2, 3]);
    tab.failure.error = null;
    tab.show("two");
    tab.show("one");
    await flushMicrotasks();
    expect(tab.sequences("one")).toEqual([1, 2, 3, 4]);
  });

  it("notices a missed Message from the next one", async () => {
    const tab = setup();
    await openBoth(tab);
    tab.post("one", false);
    const before = tab.requests();
    tab.post("one");
    expect(tab.requests()).toBe(before);
    tab.show("one");
    await flushMicrotasks();
    expect(tab.sequences("one")).toEqual([1, 2, 3, 4, 5]);
  });

  it("asks for Members and Pins again only when they changed or may have", async () => {
    const tab = setup();
    await openBoth(tab);
    tab.transport.calls.fetchChannelMembers.length = 0;
    tab.fetchPins.mockClear();
    tab.transport.realtime.emit(buildChannelMembersUpdatedEvent("one"));
    tab.transport.realtime.emit({
      type: "pin.updated",
      payload: { conversationId: "one", messageId: "one_1", action: "pinned" },
    } as never);
    await vi.advanceTimersByTimeAsync(100);
    expect(tab.transport.calls.fetchChannelMembers).toHaveLength(0);
    expect(tab.fetchPins).not.toHaveBeenCalled();

    tab.show("one");
    await vi.advanceTimersByTimeAsync(100);
    expect(tab.transport.calls.fetchChannelMembers).toHaveLength(1);
    expect(tab.fetchPins).toHaveBeenCalledTimes(1);
    tab.show("two");
    tab.show("one");
    await vi.advanceTimersByTimeAsync(100);
    expect(tab.transport.calls.fetchChannelMembers).toHaveLength(1);
    expect(tab.fetchPins).toHaveBeenCalledTimes(1);
  });
});

describe("what is kept in memory", () => {
  /** Whether the Messages are still there, without keeping them longer by asking. */
  const isKept = (tab: Tab, id: string) => tab.opened.has(id);

  it("loses a Conversation at once when the Member loses access to it", async () => {
    const tab = setup();
    tab.show("one");
    await flushMicrotasks();
    tab.show("two");
    await flushMicrotasks();
    tab.transport.realtime.emit({
      type: "conversation.updated",
      payload: { conversationId: "one", conversation: null, removed: true },
    });
    expect(isKept(tab, "one")).toBe(false);
    expect(isKept(tab, "two")).toBe(true);
    expect(tab.show("one").timeline).toMatchObject({ loading: true, entries: [] });
  });

  it("loses the Conversations that are gone from the Member's list", async () => {
    const tab = setup();
    tab.show("one");
    tab.show("two");
    tab.opened.keepOnly(new Set(["two"]));
    expect(isKept(tab, "one")).toBe(false);
    expect(isKept(tab, "two")).toBe(true);
  });

  it.each([403, 404])("loses the Messages when the server refuses them with %i", async (status) => {
    const tab = setup();
    tab.show("one");
    await flushMicrotasks();
    tab.failure.error = new ApiRequestError(status, "refused", "Not yours.");
    tab.transport.realtime.emitReconnect();
    await flushMicrotasks();
    expect(tab.sequences("one")).toEqual([]);
    expect(tab.onAccessLost).toHaveBeenCalled();
  });

  it("is nothing after signing out, and nothing listens any more", async () => {
    const tab = setup();
    tab.show("one");
    tab.show("two");
    await flushMicrotasks();
    tab.opened.clear();
    expect(isKept(tab, "one") || isKept(tab, "two")).toBe(false);
    tab.leave();
    expect(isKept(tab, "two")).toBe(false);
    expect(tab.transport.realtime.eventListenerCount()).toBe(0);
    expect(tab.transport.realtime.reconnectListenerCount()).toBe(0);
  });

  it("is limited to the Conversations opened last", async () => {
    const tab = setup({ limit: 2 });
    tab.show("one");
    tab.show("two");
    tab.show("one");
    await flushMicrotasks();
    const listeners = tab.transport.realtime.eventListenerCount();
    tab.show("three");
    await flushMicrotasks();
    expect(["one", "two", "three"].map((id) => isKept(tab, id))).toEqual([true, false, true]);
    expect(tab.transport.realtime.eventListenerCount()).toBe(listeners);
  });

  it("stays level in a busy Conversation that is not on screen", async () => {
    const tab = setup({}, 60);
    tab.show("one");
    await flushMicrotasks();
    tab.show("two");
    for (let i = 0; i < 1_000; i += 1) {
      tab.post("one");
    }
    const sequences = tab.sequences("one");
    expect(sequences.length).toBeLessThanOrEqual(100);
    expect(sequences).toEqual(range(sequences[0]!, 1_060));

    const { conversation } = tab.show("one");
    conversation.place = { messageId: "x", sequence: 1_020, offset: 0 };
    tab.show("two");
    for (let i = 0; i < 1_000; i += 1) {
      tab.post("one");
    }
    expect(tab.sequences("one").length).toBeLessThanOrEqual(550);
  });
});

describe("with a Device copy", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setupWithCopy() {
    const saves: SavedConversation[] = [];
    const onDropped = vi.fn();
    const tab = setup({
      currentUser: ada,
      onSave: (conversation) => saves.push(conversation),
      onDropped,
    });
    const saved = (id: string, count = 3): SavedConversation => ({
      id,
      messages: range(1, count).map((sequence) => message(id, sequence)),
      hasOlder: false,
      latestSequence: count,
      members: [ada],
      refreshedAt: Date.now() - 1_000,
      openedAt: Date.now() - 1_000,
    });
    return { ...tab, tab, saves, onDropped, saved };
  }

  it("shows a saved Conversation at once, then what the server says", async () => {
    const { tab, opened, saved, transport } = setupWithCopy();
    tab.post("one", false);
    opened.restore([saved("one")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.requests()).toBe(0);

    const { timeline } = tab.show("one");
    expect(timeline.loading).toBe(false);
    expect(timeline.entries).toHaveLength(3);
    // The saved Messages may be old, so nothing is marked as read for them.
    expect(timeline.newestReadableSequence).toBeNull();

    await vi.advanceTimersByTimeAsync(0);
    expect(transport.calls.fetchMessages).toHaveLength(1);
    expect(tab.sequences("one")).toEqual([1, 2, 3, 4]);
    expect(opened.get("one").timeline(ada).getSnapshot().timeline.newestReadableSequence).toBe(4);
  });

  it("goes on showing it while the server can't be reached", async () => {
    const { tab, opened, saved, failure } = setupWithCopy();
    failure.error = new ApiRequestError(0, "network_error", "Could not reach the server.");
    opened.restore([saved("one")]);
    tab.show("one");
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.sequences("one")).toEqual([1, 2, 3]);
  });

  it("saves a while after a change, once, with the time that the server was asked", async () => {
    const { tab, saves } = setupWithCopy();
    const asked = Date.now();
    tab.show("one");
    await vi.advanceTimersByTimeAsync(0);
    tab.post("one");
    tab.post("one");
    expect(saves).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ id: "one", latestSequence: 5, refreshedAt: asked, members: [ada, bob] });
    expect(saves[0]!.messages.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5]);
  });

  it("saves nothing after the Member signed out or lost access", async () => {
    const { tab, opened, saves, onDropped } = setupWithCopy();
    tab.show("one");
    tab.show("two");
    await vi.advanceTimersByTimeAsync(0);
    tab.post("one");
    opened.keepOnly(new Set(["two"]));
    expect(onDropped.mock.calls).toEqual([["one"]]);
    opened.clear();
    await vi.advanceTimersByTimeAsync(1_000);
    opened.save();
    expect(saves).toEqual([]);
    // Signing out is no loss of access: the whole copy is wiped at once.
    expect(onDropped).toHaveBeenCalledTimes(1);
  });

  const REFUSALS = [
    ["a private Channel or a DM", 404, "channel_not_found"],
    ["a public Channel", 403, "channel_member_required"],
  ] as const;

  it.each(REFUSALS)("forgets %s at once when a request for it is refused", async (_, status, code) => {
    // The list of Conversations can't be loaded again, so nothing else says that access was lost.
    const { tab, opened, onDropped, saves, failure } = setupWithCopy();
    tab.show("two");
    tab.show("one");
    await vi.advanceTimersByTimeAsync(1_000);
    saves.length = 0;
    failure.error = new ApiRequestError(status, code, "Refused.");
    tab.transport.realtime.emitReconnect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened.has("one")).toBe(false);
    expect(opened.has("two")).toBe(true);
    expect(onDropped.mock.calls).toEqual([["one"]]);
    expect(saves).toEqual([]);
  });

  it("forgets it when its Pins or Members are refused, and asks for them only once more", async () => {
    const { tab, opened, onDropped } = setupWithCopy();
    const { conversation } = tab.show("one");
    await vi.advanceTimersByTimeAsync(0);
    tab.fetchPins.mockRejectedValue(new ApiRequestError(404, "channel_not_found", "Channel not found."));
    conversation.pins.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened.has("one")).toBe(false);
    expect(onDropped).toHaveBeenCalledWith("one");

    // The screen that still shows it opens it again, empty. A second refusal must not start this over.
    const again = opened.get("one");
    again.pins.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(again.pins.getSnapshot().value).toBeNull();
    expect(opened.get("one")).toBe(again);
  });

  it("stays when only something in it is refused", async () => {
    const { tab, opened, onDropped } = setupWithCopy();
    const { conversation } = tab.show("one");
    await vi.advanceTimersByTimeAsync(0);
    tab.fetchPins.mockRejectedValue(new ApiRequestError(404, "message_not_found", "Message not found."));
    conversation.pins.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.onAccessLost).toHaveBeenCalled();
    expect(opened.has("one")).toBe(true);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("keeps what was opened here before the rest was read from the device", async () => {
    const { tab, opened, saved } = setupWithCopy();
    tab.show("new");
    await vi.advanceTimersByTimeAsync(0);
    opened.restore([saved("new", 1), ...range(1, 40).map((index) => saved(`c${index}`))]);
    expect(tab.sequences("new")).toEqual([1, 2, 3]);
    expect(range(1, 40).filter((index) => opened.has(`c${index}`))).toEqual(range(1, 29));
  });
});
