import { describe, expect, it } from "vitest";

import type { Message, ThreadReadState } from "../../src/shared/api";
import {
  applyThreadReadStateToViewerStates,
  seedRootThreadViewerStates,
  viewerThreadStateForRoot,
  type RootThreadViewerStates,
} from "../../src/web/thread-viewer-state";

function rootMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_root",
    conversationId: "cnv_room",
    sequence: 1,
    author: {
      id: "usr_ada",
      handle: "ada",
      displayName: "Ada",
      avatar: { initials: "AD", color: "#0369a1", imageUrl: null },
    },
    body: "Root",
    attachments: [],
    mentions: [],
    channelMention: null,
    clientMessageId: "key-root",
    rootMessageId: null,
    thread: { replyCount: 2, lastReplyAt: null, lastReplyAuthor: null, version: 2 },
    reactions: [],
    reactionsVersion: 0,
    linkPreview: null,
    linkPreviewVersion: 0,
    threadParticipant: true,
    unreadReplyCount: 2,
    createdAt: "2026-12-16T12:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function replyMessage(overrides: Partial<Message> = {}): Message {
  return rootMessage({
    id: "msg_reply",
    sequence: 2,
    rootMessageId: "msg_root",
    thread: null,
    threadParticipant: false,
    unreadReplyCount: 0,
    ...overrides,
  });
}

function threadState(overrides: Partial<ThreadReadState> = {}): ThreadReadState {
  return {
    conversationId: "cnv_room",
    rootMessageId: "msg_root",
    participant: true,
    readSequence: 1,
    readRevision: 0,
    markedUnread: false,
    latestSequence: 2,
    unreadReplyCount: 2,
    unreadMentionCount: 0,
    ...overrides,
  };
}

describe("thread viewer state helpers", () => {
  it("seeds root Message viewer fields from a fetched page and ignores Replies and already-known roots", () => {
    const seeded = seedRootThreadViewerStates({}, [
      rootMessage(),
      replyMessage(),
    ]);
    expect(seeded).toEqual({
      msg_root: { threadParticipant: true, unreadReplyCount: 2, order: null },
    });

    // Existing (possibly live-updated) entries are never overwritten by a stale snapshot.
    const existing: RootThreadViewerStates = {
      msg_root: {
        threadParticipant: true,
        unreadReplyCount: 0,
        order: { readRevision: 0, readSequence: 2, latestSequence: 2 },
      },
    };
    expect(seedRootThreadViewerStates(existing, [rootMessage({ unreadReplyCount: 2 })])).toBe(
      existing,
    );
  });

  it("seeds a newly created root and falls back to Message fields for unknown roots", () => {
    const seeded = seedRootThreadViewerStates({}, [
      rootMessage({ id: "msg_new", threadParticipant: false, unreadReplyCount: 0 }),
    ]);
    expect(seeded).toEqual({
      msg_new: { threadParticipant: false, unreadReplyCount: 0, order: null },
    });
    const fallback = { threadParticipant: true, unreadReplyCount: 3 };
    expect(
      viewerThreadStateForRoot({}, rootMessage({ threadParticipant: true, unreadReplyCount: 3 })),
    ).toEqual(fallback);
    expect(viewerThreadStateForRoot(seeded, rootMessage({ id: "msg_new", threadParticipant: true }))).toEqual({
      threadParticipant: false,
      unreadReplyCount: 0,
    });
  });

  it("applies ordered Thread read states monotonically and never regresses to a stale state", () => {
    const initial = applyThreadReadStateToViewerStates({}, threadState({ readSequence: 1, unreadReplyCount: 2 }));
    expect(initial.msg_root).toEqual({
      threadParticipant: true,
      unreadReplyCount: 2,
      order: { readRevision: 0, readSequence: 1, latestSequence: 2 },
    });

    // A newer read position on the same frontier clears unread.
    const advanced = applyThreadReadStateToViewerStates(
      initial,
      threadState({ readSequence: 2, unreadReplyCount: 0 }),
    );
    expect(advanced.msg_root).toEqual({
      threadParticipant: true,
      unreadReplyCount: 0,
      order: { readRevision: 0, readSequence: 2, latestSequence: 2 },
    });

    // A stale event (older frontier or older read position) is ignored.
    expect(
      applyThreadReadStateToViewerStates(
        advanced,
        threadState({ readSequence: 1, unreadReplyCount: 2 }),
      ),
    ).toBe(advanced);
    expect(
      applyThreadReadStateToViewerStates(
        advanced,
        threadState({ readSequence: 2, latestSequence: 1, unreadReplyCount: 1 }),
      ),
    ).toBe(advanced);

    // A new Reply advances the frontier and updates the unread count.
    const afterReply = applyThreadReadStateToViewerStates(
      advanced,
      threadState({ readSequence: 2, latestSequence: 3, unreadReplyCount: 1 }),
    );
    expect(afterReply.msg_root?.unreadReplyCount).toBe(1);
    expect(afterReply.msg_root?.order).toEqual({ readRevision: 0, readSequence: 2, latestSequence: 3 });
  });

  it("replaces a Message-snapshot seed with an ordered read state and supports non-participant states", () => {
    const seeded = seedRootThreadViewerStates({}, [
      rootMessage({ threadParticipant: false, unreadReplyCount: 0 }),
    ]);
    const updated = applyThreadReadStateToViewerStates(
      seeded,
      threadState({ participant: false, readSequence: null, unreadReplyCount: 0, latestSequence: 2 }),
    );
    expect(updated.msg_root).toEqual({
      threadParticipant: false,
      unreadReplyCount: 0,
      order: { readRevision: 0, readSequence: null, latestSequence: 2 },
    });
    expect(viewerThreadStateForRoot(updated, rootMessage({ threadParticipant: false }))).toEqual({
      threadParticipant: false,
      unreadReplyCount: 0,
    });

    // Removing an entry (for example on reconnect) leaves other roots untouched.
    expect(
      seedRootThreadViewerStates({}, [
        rootMessage({ id: "msg_a", unreadReplyCount: 4 }),
        rootMessage({ id: "msg_b", unreadReplyCount: 0 }),
      ]),
    ).toEqual({
      msg_a: { threadParticipant: true, unreadReplyCount: 4, order: null },
      msg_b: { threadParticipant: true, unreadReplyCount: 0, order: null },
    });
  });

  it("clears participation when a targeted non-participant state releases a mention-created participant", () => {
    const participant = applyThreadReadStateToViewerStates(
      {},
      threadState({ readSequence: 2, latestSequence: 3, unreadReplyCount: 1, unreadMentionCount: 1 }),
    );
    // A stale non-participant snapshot from an older frontier never clears a
    // newer participant state.
    expect(
      applyThreadReadStateToViewerStates(
        participant,
        threadState({ participant: false, readSequence: null, latestSequence: 2, unreadReplyCount: 0 }),
      ),
    ).toBe(participant);

    // A non-participant state at the same or newer frontier is the authoritative
    // removal emitted when an edit removes the last Mention.
    const released = applyThreadReadStateToViewerStates(
      participant,
      threadState({
        participant: false,
        readSequence: null,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 3,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      }),
    );
    expect(released.msg_root).toEqual({
      threadParticipant: false,
      unreadReplyCount: 0,
      order: { readRevision: 0, readSequence: null, latestSequence: 3 },
    });
    expect(viewerThreadStateForRoot(released, rootMessage({ threadParticipant: false }))).toEqual({
      threadParticipant: false,
      unreadReplyCount: 0,
    });

    // Re-mentioning later at the same frontier restores participation, even
    // with an initial read position of 0.
    const rementioned = applyThreadReadStateToViewerStates(
      released,
      threadState({
        participant: true,
        readSequence: 0,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 3,
        unreadReplyCount: 1,
        unreadMentionCount: 0,
      }),
    );
    expect(rementioned.msg_root).toEqual({
      threadParticipant: true,
      unreadReplyCount: 1,
      order: { readRevision: 0, readSequence: 0, latestSequence: 3 },
    });

    // A non-participant state clears a snapshot-seeded participant entry too.
    const seeded = seedRootThreadViewerStates({}, [
      rootMessage({ threadParticipant: true, unreadReplyCount: 2 }),
    ]);
    const clearedSeed = applyThreadReadStateToViewerStates(
      seeded,
      threadState({
        participant: false,
        readSequence: null,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 5,
        unreadReplyCount: 0,
        unreadMentionCount: 0,
      }),
    );
    expect(clearedSeed.msg_root?.threadParticipant).toBe(false);
  });
});
