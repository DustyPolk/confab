import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChannelMemberListResponse, MemberDirectoryEntry } from "../../src/shared/api";
import {
  buildChannelMembersUpdatedEvent,
  buildPresenceSnapshotEvent,
} from "../../src/shared/realtime";
import { createChannelMembersStore } from "../../src/web/channel-members";
import { ApiRequestError } from "../../src/web/transport";
import { createDeferred, createInMemoryWebTransport, flushMicrotasks } from "./in-memory-transport";

const CHANNEL = "cnv_room";

function member(handle: string): MemberDirectoryEntry {
  return {
    id: `usr_${handle}`,
    handle,
    displayName: handle.charAt(0).toUpperCase() + handle.slice(1),
    avatar: { initials: handle.slice(0, 2).toUpperCase(), color: "#0369a1", imageUrl: null },
  };
}

const [ada, bob, cy] = [member("ada"), member("bob"), member("cy")];

/** A store whose every list request waits for the test to answer it. */
function setup() {
  const requests: Array<ReturnType<typeof createDeferred<ChannelMemberListResponse>>> = [];
  const transport = createInMemoryWebTransport({
    fetchChannelMembers: () => {
      const request = createDeferred<ChannelMemberListResponse>();
      requests.push(request);
      return request.promise;
    },
  });
  const onSignedOut = vi.fn();
  const onAccessLost = vi.fn(async () => undefined);
  const store = createChannelMembersStore({ transport, channelId: CHANNEL });
  store.setHandlers({ onSignedOut, onAccessLost });
  store.connect();
  return {
    transport,
    store,
    requests,
    onSignedOut,
    onAccessLost,
    handles: () => store.getSnapshot().members?.map((entry) => entry.handle) ?? null,
    async answer(index: number, ...members: MemberDirectoryEntry[]) {
      requests[index]!.resolve({ members });
      await flushMicrotasks();
    },
    async fail(index: number, error: unknown) {
      requests[index]!.reject(error);
      await flushMicrotasks();
    },
  };
}

const serverError = new ApiRequestError(500, "internal_error", "The server had a problem.");
const signedOut = new ApiRequestError(401, "unauthenticated", "Sign in.");
const notFound = new ApiRequestError(404, "not_found", "Channel not found.");

describe("the first load", () => {
  it("is unknown until the server answers, then holds the Channel's members", async () => {
    const t = setup();
    const changed = vi.fn();
    t.store.subscribe(changed);
    expect(t.store.getSnapshot()).toEqual({ members: null, error: null });
    await t.answer(0, ada, bob);
    expect(t.store.getSnapshot()).toEqual({ members: [ada, bob], error: null });
    expect(changed).toHaveBeenCalledOnce();
    expect(t.transport.calls.fetchChannelMembers[0]!.channelId).toBe(CHANNEL);
  });

  it("shows why it failed and recovers on retry", async () => {
    const t = setup();
    await t.fail(0, serverError);
    expect(t.store.getSnapshot()).toEqual({ members: null, error: "The server had a problem." });
    t.store.refresh();
    expect(t.store.getSnapshot()).toEqual({ members: null, error: null });
    await t.fail(1, new TypeError("network"));
    expect(t.store.getSnapshot().error).toBe("Could not load Members. Please try again.");
    t.store.refresh();
    await t.answer(2, ada);
    expect(t.store.getSnapshot()).toEqual({ members: [ada], error: null });
  });

  it("signs out when the session has ended", async () => {
    const t = setup();
    await t.fail(0, signedOut);
    expect(t.onSignedOut).toHaveBeenCalledOnce();
    expect(t.store.getSnapshot().error).toBeNull();
  });

  it.each([403, 404])("reports lost access on %i", async (status) => {
    const t = setup();
    await t.fail(0, new ApiRequestError(status, "denied", "No access."));
    expect(t.onAccessLost).toHaveBeenCalledOnce();
    expect(t.store.getSnapshot()).toEqual({ members: null, error: "No access." });
  });

  it("is dropped when the Channel closes, and starts again if it reopens", async () => {
    const t = setup();
    t.store.dispose();
    await t.fail(0, signedOut);
    expect(t.onSignedOut).not.toHaveBeenCalled();
    t.store.connect();
    await t.answer(1, ada);
    expect(t.handles()).toEqual(["ada"]);
    t.store.dispose();
    expect(t.transport.realtime.reconnectListenerCount()).toBe(0);
  });
});

describe("a refresh in the background", () => {
  it("follows a reconnect and keeps the last list on screen meanwhile", async () => {
    const t = setup();
    await t.answer(0, ada);
    t.transport.realtime.emitReconnect();
    expect(t.handles()).toEqual(["ada"]);
    await t.answer(1, ada, bob);
    expect(t.handles()).toEqual(["ada", "bob"]);
  });

  it("keeps the last list, without an error, when it fails", async () => {
    const t = setup();
    await t.answer(0, ada);
    t.transport.realtime.emitReconnect();
    await t.fail(1, serverError);
    expect(t.store.getSnapshot()).toEqual({ members: [ada], error: null });
  });

  it("replaces a load that was still in flight, whose answer is ignored", async () => {
    const t = setup();
    t.transport.realtime.emitReconnect();
    await t.answer(1, ada, bob);
    await t.answer(0, ada);
    expect(t.handles()).toEqual(["ada", "bob"]);
  });

  it("notices an ended session and lost access", async () => {
    const t = setup();
    await t.answer(0, ada);
    t.transport.realtime.emitReconnect();
    await t.fail(1, signedOut);
    expect(t.onSignedOut).toHaveBeenCalledOnce();
    t.transport.realtime.emitReconnect();
    await t.fail(2, notFound);
    expect(t.onAccessLost).toHaveBeenCalledOnce();
  });
});

describe("adding and removing a Member", () => {
  it("shows a new Channel member at once, in the server's order", async () => {
    const t = setup();
    await t.answer(0, ada, cy);
    t.transport.handlers.addChannelMember = async () => ({ member: bob });
    await t.store.add(bob.id);
    expect(t.handles()).toEqual(["ada", "bob", "cy"]);
    await t.store.add(bob.id);
    expect(t.handles()).toEqual(["ada", "bob", "cy"]);
    expect(t.transport.calls.addChannelMember[0]).toEqual({ channelId: CHANNEL, userId: bob.id });
    expect(t.requests).toHaveLength(1);
  });

  it("drops a removed Channel member at once", async () => {
    const t = setup();
    await t.answer(0, ada, bob);
    t.transport.handlers.removeChannelMember = async () => ({ removed: true });
    await t.store.remove(bob.id);
    expect(t.handles()).toEqual(["ada"]);
    expect(t.transport.calls.removeChannelMember).toEqual([
      { channelId: CHANNEL, userId: bob.id },
    ]);
  });

  it("is not undone by an answer to a request from before the change", async () => {
    const t = setup();
    await t.answer(0, ada, bob);
    t.transport.handlers.addChannelMember = async () => ({ member: cy });
    t.transport.handlers.removeChannelMember = async () => ({ removed: true });

    t.transport.realtime.emitReconnect();
    await t.store.add(cy.id);
    await t.answer(1, ada, bob);
    expect(t.handles()).toEqual(["ada", "bob", "cy"]);

    await t.store.remove(bob.id);
    await t.answer(2, ada, bob, cy);
    expect(t.handles()).toEqual(["ada", "cy"]);
    await t.answer(3, ada, cy);
    expect(t.handles()).toEqual(["ada", "cy"]);
  });

  it("never passes off one new Member as the whole list", async () => {
    const t = setup();
    await t.fail(0, serverError);
    t.transport.handlers.addChannelMember = async () => ({ member: bob });
    await t.store.add(bob.id);
    expect(t.handles()).toBeNull();
    await t.answer(1, ada, bob);
    expect(t.handles()).toEqual(["ada", "bob"]);
  });

  it("leaves the list alone and says why when the server refuses", async () => {
    const t = setup();
    await t.answer(0, ada, bob);
    const refused = new ApiRequestError(409, "member_inactive", "That Member is not active.");
    t.transport.handlers.addChannelMember = () => Promise.reject(refused);
    t.transport.handlers.removeChannelMember = () => Promise.reject(refused);
    await expect(t.store.add(cy.id)).rejects.toBe(refused);
    await expect(t.store.remove(bob.id)).rejects.toBe(refused);
    expect(t.handles()).toEqual(["ada", "bob"]);
    expect(t.onSignedOut).not.toHaveBeenCalled();
    expect(t.onAccessLost).not.toHaveBeenCalled();
  });

  it("notices an ended session and lost access", async () => {
    const t = setup();
    await t.answer(0, ada, bob);
    t.transport.handlers.addChannelMember = () => Promise.reject(signedOut);
    t.transport.handlers.removeChannelMember = () => Promise.reject(notFound);
    await expect(t.store.add(cy.id)).rejects.toBe(signedOut);
    expect(t.onSignedOut).toHaveBeenCalledOnce();
    await expect(t.store.remove(bob.id)).rejects.toBe(notFound);
    expect(t.onAccessLost).toHaveBeenCalledOnce();
  });

  it("starts no request once the Channel is closed", async () => {
    const t = setup();
    const added = createDeferred<{ member: MemberDirectoryEntry }>();
    t.transport.handlers.addChannelMember = () => added.promise;
    const adding = t.store.add(bob.id);
    t.store.dispose();
    added.resolve({ member: bob });
    await adding;
    expect(t.requests).toHaveLength(1);
  });
});

describe("when the server says the Channel's members changed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = () => vi.advanceTimersByTimeAsync(1_000);

  function setupLive() {
    const t = setup();
    return {
      ...t,
      change: (channelId = CHANNEL) =>
        t.transport.realtime.emit(buildChannelMembersUpdatedEvent(channelId)),
    };
  }

  it("fetches the list once for changes close together, keeping the last one meanwhile", async () => {
    const t = setupLive();
    await t.answer(0, ada);
    t.change();
    t.change();
    t.change();
    await settle();
    expect(t.requests).toHaveLength(2);
    expect(t.handles()).toEqual(["ada"]);
    await t.answer(1, ada, bob);
    expect(t.handles()).toEqual(["ada", "bob"]);
    await settle();
    expect(t.requests).toHaveLength(2);
  });

  it("ignores changes to other Channels", async () => {
    const t = setupLive();
    await t.answer(0, ada);
    t.change("cnv_other");
    await settle();
    expect(t.requests).toHaveLength(1);
  });

  it("fetches once more after a fetch that changes arrived during", async () => {
    const t = setupLive();
    await t.answer(0, ada);
    t.change();
    await settle();
    t.change();
    await settle();
    t.change();
    await settle();
    expect(t.requests).toHaveLength(2);
    await t.answer(1, ada);
    await settle();
    expect(t.requests).toHaveLength(3);
    await t.answer(2, ada, bob);
    expect(t.handles()).toEqual(["ada", "bob"]);
    await settle();
    expect(t.requests).toHaveLength(3);
  });

  it("fetches again even if the change arrived just before the answer", async () => {
    const t = setupLive();
    t.change();
    await t.answer(0, ada);
    await settle();
    await t.answer(1, ada, bob);
    expect(t.handles()).toEqual(["ada", "bob"]);
  });

  it("fetches again when the fetch that a change arrived during fails", async () => {
    const t = setupLive();
    t.change();
    await settle();
    await t.fail(0, serverError);
    await settle();
    await t.answer(1, ada, bob);
    expect(t.store.getSnapshot()).toEqual({ members: [ada, bob], error: null });
  });

  it("needs no extra fetch when a reconnect already started one", async () => {
    const t = setupLive();
    await t.answer(0, ada);
    t.change();
    t.transport.realtime.emitReconnect();
    await t.answer(1, ada, bob);
    await settle();
    expect(t.requests).toHaveLength(2);
  });

  it("keeps the last list when the fetch fails, and notices lost access", async () => {
    const t = setupLive();
    await t.answer(0, ada);
    t.change();
    await settle();
    await t.fail(1, serverError);
    expect(t.store.getSnapshot()).toEqual({ members: [ada], error: null });
    t.change();
    await settle();
    await t.fail(2, notFound);
    expect(t.onAccessLost).toHaveBeenCalledOnce();
  });

  it("does not redraw a list that is the same, as after this tab's own change", async () => {
    const t = setupLive();
    await t.answer(0, ada);
    t.transport.handlers.addChannelMember = async () => ({ member: bob });
    await t.store.add(bob.id);
    const changed = vi.fn();
    t.store.subscribe(changed);
    t.change();
    await settle();
    await t.answer(1, member("ada"), member("bob"));
    expect(changed).not.toHaveBeenCalled();
    expect(t.handles()).toEqual(["ada", "bob"]);
  });

  it("lets a later removal win over the late response to this tab's own add", async () => {
    const t = setupLive();
    await t.answer(0, ada);
    const added = createDeferred<{ member: MemberDirectoryEntry }>();
    t.transport.handlers.addChannelMember = () => added.promise;
    const adding = t.store.add(bob.id);
    // Someone else removes Bob again before the response to the add arrives.
    t.change();
    await settle();
    await t.answer(1, ada);
    added.resolve({ member: bob });
    await adding;
    await t.answer(2, ada);
    expect(t.handles()).toEqual(["ada"]);
  });

  it.each(["before", "after"])(
    "catches up on what it missed when the list loads %s the tab's first connection opens",
    async (order) => {
      const t = setupLive();
      // The server greets each new connection with who is online. The first
      // one is no reconnect, and a change just before it was never announced.
      const connectionOpens = () =>
        t.transport.realtime.emit(buildPresenceSnapshotEvent([ada.id]));
      if (order === "before") {
        await t.answer(0, ada);
        connectionOpens();
        await settle();
      } else {
        connectionOpens();
        await settle();
        await t.answer(0, ada);
      }
      expect(t.requests).toHaveLength(2);
      expect(t.handles()).toEqual(["ada"]);
      await t.answer(1, ada, bob);
      expect(t.handles()).toEqual(["ada", "bob"]);
    },
  );

  it("starts nothing once the Channel is closed", async () => {
    const t = setupLive();
    await t.answer(0, ada);
    t.change();
    t.store.dispose();
    await settle();
    expect(t.requests).toHaveLength(1);
    expect(t.transport.realtime.eventListenerCount()).toBe(0);
  });
});
