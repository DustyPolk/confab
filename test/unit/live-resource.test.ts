import { describe, expect, it, vi } from "vitest";

import type { ConversationPin, ConversationPinsResponse, Message } from "../../src/shared/api";
import type { RealtimeEvent } from "../../src/shared/realtime";
import { createLiveResource } from "../../src/web/live-resource";
import { applyPinEvent } from "../../src/web/pin-state";
import { ApiRequestError } from "../../src/web/transport";
import {
  createDeferred,
  createInMemoryWebTransport,
  flushMicrotasks,
  type Deferred,
} from "./in-memory-transport";

const CONVERSATION = "cnv_general";
const ADA = {
  id: "usr_ada",
  handle: "ada",
  displayName: "Ada",
  avatar: { initials: "AD", color: "#0369a1", imageUrl: null },
};

function message(id: string, body: string, conversationId = CONVERSATION): Message {
  return {
    id,
    conversationId,
    sequence: 1,
    author: ADA,
    body,
    attachments: [],
    mentions: [],
    channelMention: null,
    clientMessageId: `cid_${id}`,
    rootMessageId: null,
    thread: { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 },
    reactions: [],
    reactionsVersion: 0,
    linkPreview: null,
    linkPreviewVersion: 0,
    threadParticipant: false,
    unreadReplyCount: 0,
    createdAt: "2026-12-16T12:00:00.000Z",
    editedAt: null,
    deletedAt: null,
  };
}

function pin(id: string, body: string): ConversationPin {
  return {
    message: message(id, body),
    pinnedBy: ADA,
    pinnedAt: "2026-12-16T12:01:00.000Z",
    rootSequence: null,
  };
}

function messageEvent(
  type: "message.updated" | "message.deleted",
  changed: Message,
): RealtimeEvent {
  return {
    type,
    payload: {
      conversationId: changed.conversationId,
      sequence: changed.sequence,
      rootMessageId: null,
      message: changed,
      rootThread: null,
    },
  };
}

function pinEvent(action: "pinned" | "unpinned", messageId: string): RealtimeEvent {
  return {
    type: "pin.updated",
    payload: { conversationId: CONVERSATION, action, messageId, pinCount: 1 },
  };
}

/** Pins of one Conversation, with every request held until the test answers it. */
function openPins(options: { keepContent?: boolean } = {}) {
  const { realtime } = createInMemoryWebTransport();
  const requests: Array<Deferred<ConversationPinsResponse>> = [];
  const onSignedOut = vi.fn();
  const onAccessLost = vi.fn(async () => {});
  const resource = createLiveResource({
    realtime,
    load: async () => {
      const request = createDeferred<ConversationPinsResponse>();
      requests.push(request);
      return (await request.promise).pins;
    },
    applyEvent: (pins: readonly ConversationPin[], event) =>
      applyPinEvent(pins, CONVERSATION, event),
    onSignedOut,
    onAccessLost,
    ...options,
  });
  resource.connect();
  return {
    realtime,
    resource,
    requests,
    onSignedOut,
    onAccessLost,
    async answer(index: number, ...pins: ConversationPin[]) {
      requests[index]!.resolve({ pins });
      await flushMicrotasks();
    },
    async refuse(index: number, status: number, text = "refused") {
      requests[index]!.reject(new ApiRequestError(status, "refused", text));
      await flushMicrotasks();
    },
    bodies: () => resource.getSnapshot().value?.map((entry) => entry.message.body) ?? null,
  };
}

describe("live resource", () => {
  it("shows the new text of a pinned Message edited while the Pins load", async () => {
    const pins = openPins();
    pins.realtime.emit(messageEvent("message.updated", message("msg_1", "new")));
    await pins.answer(0, pin("msg_1", "old"));
    expect(pins.bodies()).toEqual(["new"]);
  });

  it("keeps a pinned Message deleted while the Pins load gone", async () => {
    const pins = openPins();
    pins.realtime.emit(messageEvent("message.deleted", message("msg_1", "")));
    await pins.answer(0, pin("msg_1", "old"), pin("msg_2", "kept"));
    expect(pins.bodies()).toEqual(["kept"]);
  });

  it("keeps a Message unpinned while the Pins load gone", async () => {
    const pins = openPins();
    pins.realtime.emit(pinEvent("unpinned", "msg_1"));
    await pins.answer(0, pin("msg_1", "old"), pin("msg_2", "kept"));
    expect(pins.bodies()).toEqual(["kept"]);
  });

  it("follows edits, deletions, and unpinning once loaded, in this Conversation only", async () => {
    const pins = openPins();
    await pins.answer(0, pin("msg_1", "one"), pin("msg_2", "two"), pin("msg_3", "three"));
    pins.realtime.emit(messageEvent("message.updated", message("msg_1", "edited")));
    pins.realtime.emit(messageEvent("message.updated", message("msg_2", "elsewhere", "cnv_other")));
    pins.realtime.emit(messageEvent("message.deleted", message("msg_2", "", "cnv_other")));
    pins.realtime.emit(messageEvent("message.deleted", message("msg_3", "")));
    expect(pins.bodies()).toEqual(["edited", "two"]);
    pins.realtime.emit(pinEvent("unpinned", "msg_1"));
    expect(pins.bodies()).toEqual(["two"]);
  });

  it("shows why the first load failed, and loads after a retry", async () => {
    const pins = openPins();
    await pins.refuse(0, 500, "Server trouble");
    expect(pins.resource.getSnapshot()).toEqual({
      value: null,
      error: "Server trouble",
      gone: false,
    });
    pins.resource.retry();
    expect(pins.resource.getSnapshot().error).toBeNull();
    await pins.answer(1, pin("msg_1", "one"));
    expect(pins.bodies()).toEqual(["one"]);
  });

  it("keeps what is on screen when a retry fails, and says why", async () => {
    const pins = openPins();
    await pins.answer(0, pin("msg_1", "one"));
    pins.resource.retry();
    expect(pins.bodies()).toEqual(["one"]);
    await pins.refuse(1, 0, "Offline");
    expect(pins.bodies()).toEqual(["one"]);
    expect(pins.resource.getSnapshot().error).toBe("Offline");
  });

  it("ignores an older answer that arrives after a newer one", async () => {
    const pins = openPins();
    pins.resource.retry();
    await pins.answer(1, pin("msg_1", "newer"));
    await pins.answer(0, pin("msg_1", "older"));
    expect(pins.bodies()).toEqual(["newer"]);
  });

  it("signs out on 401", async () => {
    const pins = openPins();
    await pins.refuse(0, 401);
    expect(pins.onSignedOut).toHaveBeenCalledOnce();
    expect(pins.onAccessLost).not.toHaveBeenCalled();
  });

  it.each([403, 404])("is gone, and reports lost access, on %i", async (status) => {
    const pins = openPins();
    await pins.answer(0, pin("msg_1", "one"));
    pins.resource.retry();
    await pins.refuse(1, status);
    expect(pins.resource.getSnapshot()).toEqual({ value: null, error: null, gone: true });
    expect(pins.onAccessLost).toHaveBeenCalledOnce();
  });

  it("applies a local change only to what is loaded", async () => {
    const pins = openPins();
    pins.resource.change(() => [pin("msg_9", "too early")]);
    expect(pins.bodies()).toBeNull();
    await pins.answer(0, pin("msg_1", "one"));
    pins.resource.change((current) => [pin("msg_2", "two"), ...current]);
    expect(pins.bodies()).toEqual(["two", "one"]);
  });

  it("stops following once disposed, and loads again when connected again", async () => {
    const pins = openPins();
    pins.resource.dispose();
    expect(pins.realtime.eventListenerCount()).toBe(0);
    expect(pins.realtime.reconnectListenerCount()).toBe(0);
    await pins.answer(0, pin("msg_1", "late"));
    expect(pins.bodies()).toBeNull();
    pins.resource.connect();
    await pins.answer(1, pin("msg_1", "one"));
    expect(pins.bodies()).toEqual(["one"]);
  });

  it("after a reconnect, shows a failure beside the content by default", async () => {
    const pins = openPins();
    await pins.answer(0, pin("msg_1", "one"));
    pins.realtime.emitReconnect();
    await pins.refuse(1, 500, "Server trouble");
    expect(pins.bodies()).toEqual(["one"]);
    expect(pins.resource.getSnapshot().error).toBe("Server trouble");
  });

  describe("refresh", () => {
    it("keeps content on screen and brings the new", async () => {
      const pins = openPins();
      await pins.answer(0, pin("msg_1", "one"));
      pins.resource.refresh();
      expect(pins.bodies()).toEqual(["one"]);
      await pins.answer(1, pin("msg_2", "two"), pin("msg_1", "one"));
      expect(pins.bodies()).toEqual(["two", "one"]);
    });

    it("hides a failure while something is loaded", async () => {
      const pins = openPins();
      await pins.answer(0, pin("msg_1", "one"));
      pins.resource.refresh();
      await pins.refuse(1, 500, "Server trouble");
      expect(pins.bodies()).toEqual(["one"]);
      expect(pins.resource.getSnapshot().error).toBeNull();
    });

    it("shows a failure when nothing is loaded, so the first load never hangs", async () => {
      const pins = openPins();
      pins.resource.refresh();
      await pins.answer(0, pin("msg_1", "superseded"));
      await pins.refuse(1, 500, "Server trouble");
      expect(pins.bodies()).toBeNull();
      expect(pins.resource.getSnapshot().error).toBe("Server trouble");
    });

    it("keeps an earlier error on screen until it succeeds", async () => {
      const pins = openPins();
      await pins.refuse(0, 500, "Server trouble");
      pins.resource.refresh();
      expect(pins.resource.getSnapshot().error).toBe("Server trouble");
      await pins.answer(1, pin("msg_1", "one"));
      expect(pins.resource.getSnapshot()).toMatchObject({ error: null, gone: false });
      expect(pins.bodies()).toEqual(["one"]);
    });

    it("still signs out and reports lost access", async () => {
      const pins = openPins();
      await pins.answer(0, pin("msg_1", "one"));
      pins.resource.refresh();
      await pins.refuse(1, 401);
      expect(pins.onSignedOut).toHaveBeenCalledOnce();
      pins.resource.refresh();
      await pins.refuse(2, 404);
      expect(pins.onAccessLost).toHaveBeenCalledOnce();
      expect(pins.resource.getSnapshot().gone).toBe(true);
    });

    it("is what a reconnect does when asked to keep its content", async () => {
      const pins = openPins({ keepContent: true });
      await pins.answer(0, pin("msg_1", "one"));
      pins.realtime.emitReconnect();
      await pins.refuse(1, 500, "Server trouble");
      expect(pins.resource.getSnapshot().error).toBeNull();
      pins.realtime.emitReconnect();
      await pins.answer(2, pin("msg_1", "missed edit"));
      expect(pins.bodies()).toEqual(["missed edit"]);
    });
  });

  describe("asked to keep its content, when access is lost", () => {
    it.each([403, 404])("shows the server's message when a load ends in %i", async (status) => {
      const pins = openPins({ keepContent: true });
      await pins.refuse(0, status, "You cannot see these Pins.");
      expect(pins.resource.getSnapshot()).toEqual({
        value: null,
        error: "You cannot see these Pins.",
        gone: false,
      });
      expect(pins.onAccessLost).toHaveBeenCalledOnce();
    });

    it.each([403, 404])("changes nothing on screen when a refresh ends in %i", async (status) => {
      const pins = openPins({ keepContent: true });
      await pins.answer(0, pin("msg_1", "one"));
      pins.resource.refresh();
      await pins.refuse(1, status);
      expect(pins.bodies()).toEqual(["one"]);
      expect(pins.resource.getSnapshot()).toMatchObject({ error: null, gone: false });
      expect(pins.onAccessLost).toHaveBeenCalledOnce();
    });
  });

  describe("a local change before anything is loaded", () => {
    const pinOne = (pins: readonly ConversationPin[]) => [pin("msg_1", "mine"), ...pins];

    it("shows at once when given what to start from", async () => {
      const pins = openPins();
      pins.resource.change(pinOne, []);
      expect(pins.bodies()).toEqual(["mine"]);
      await pins.answer(0, pin("msg_1", "mine"), pin("msg_2", "two"));
      expect(pins.bodies()).toEqual(["mine", "two"]);
    });

    it("does not hide that the rest could not be loaded", async () => {
      const pins = openPins();
      pins.resource.change(pinOne, []);
      pins.resource.refresh();
      await pins.refuse(1, 500, "Server trouble");
      expect(pins.resource.getSnapshot().error).toBe("Server trouble");
    });
  });
});
