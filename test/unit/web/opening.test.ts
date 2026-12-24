import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MemberDirectoryEntry, Message, OpenedConfab } from "../../../src/shared/api";
import { buildConversationRemovedEvent } from "../../../src/shared/realtime";
import { createBrowserWebTransport, fetchConversationPins, fetchMembers } from "../../../src/web/api";
import { createOpenedConversations } from "../../../src/web/opened-conversations";
import { applyOpening } from "../../../src/web/opening";
import { dropOpeningAnswers } from "../../../src/web/opening-answers";
import { createInMemoryWebTransport, flushMicrotasks } from "../in-memory-transport";

// The answer that opens Confab, together with the Conversations that a tab keeps in memory.

const ROOM = "cnv_room";
const ada: MemberDirectoryEntry = {
  id: "usr_ada",
  handle: "ada",
  displayName: "Ada",
  avatar: { initials: "A", color: "#0369a1", imageUrl: null },
};
const plan: Message = {
  id: "msg_1",
  conversationId: ROOM,
  sequence: 1,
  author: ada,
  body: "the plan",
  attachments: [],
  mentions: [],
  channelMention: null,
  clientMessageId: "client_1",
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
};
const answer = {
  mark: "mark",
  session: {},
  conversations: { conversations: [] },
  laterIds: { messageIds: [], reminders: [] },
  scheduledMessageCounts: { waiting: 0, failed: 0 },
  customStatuses: { customStatuses: [] },
  channels: null,
  conversation: {
    id: ROOM,
    messages: {
      messages: [plan],
      nextCursor: null,
      hasOlder: false,
      hasNewer: false,
      nextBeforeCursor: null,
      nextAfterCursor: null,
      latestSequence: 1,
    },
    members: { members: [ada] },
    pins: { pins: [] },
    thread: null,
  },
} as unknown as OpenedConfab;

/** Every request that reaches the network. The server refuses them all. */
const requests: string[] = [];

/** A tab's memory of opened Conversations, loading through the web app's real requests. */
function openTab() {
  const { realtime } = createInMemoryWebTransport();
  const opened = createOpenedConversations({
    transport: createBrowserWebTransport(realtime),
    fetchPins: async (id, signal) => (await fetchConversationPins(id, signal)).pins,
    fetchMembers: async (signal) => (await fetchMembers(signal)).members,
    onSignedOut: () => undefined,
    onAccessLost: async () => undefined,
  });
  return {
    opened,
    realtime,
    async show() {
      const conversation = opened.get(ROOM);
      const engine = conversation.timeline(ada);
      conversation.showTimeline(null);
      conversation.members.resume();
      conversation.pins.resume();
      await flushMicrotasks(20);
      return {
        bodies: engine
          .getSnapshot()
          .timeline.entries.map((entry) => (entry.kind === "sent" ? entry.message.body : "")),
        members: conversation.members.getSnapshot().members,
        pins: conversation.pins.getSnapshot().value,
      };
    },
    leave() {
      const conversation = opened.get(ROOM);
      conversation.leaveTimeline();
      conversation.members.pause();
      conversation.pins.pause();
    },
  };
}

const NOTHING = { bodies: [], members: null, pins: null };

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      requests.push(path);
      return new Response(JSON.stringify({ error: { code: "not_found", message: "No." } }), {
        status: 404,
      });
    }),
  );
  applyOpening({ pathname: "/channels/room", search: "" }, answer);
});

afterEach(() => {
  dropOpeningAnswers();
  vi.unstubAllGlobals();
});

describe("the opening answer and the Conversations kept in memory", () => {
  it("fills the opened Conversation, which is then kept, without any other request", async () => {
    const tab = openTab();
    const filled = { bodies: ["the plan"], members: [ada], pins: [] };
    expect(await tab.show()).toEqual(filled);
    tab.leave();
    expect(await tab.show()).toEqual(filled);
    expect(requests).toEqual([]);
  });

  it("does not fill a Conversation again after access to it is lost", async () => {
    const tab = openTab();
    await tab.show();
    tab.leave();
    tab.realtime.emit(buildConversationRemovedEvent(ROOM));
    expect(tab.opened.has(ROOM)).toBe(false);
    expect(await tab.show()).toEqual(NOTHING);
    expect(requests).toHaveLength(3);
  });

  it("leaves nothing for the next Member of the tab", async () => {
    const first = openTab();
    await first.show();
    first.opened.clear();
    expect(await openTab().show()).toEqual(NOTHING);

    // Signed out before the screens took their part of the answer.
    applyOpening({ pathname: "/channels/room", search: "" }, answer);
    dropOpeningAnswers();
    expect(await openTab().show()).toEqual(NOTHING);
  });
});
