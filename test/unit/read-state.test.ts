import { describe, expect, it } from "vitest";

import {
  formatUnreadBadgeCount,
  formatUnreadMessageCount,
  formatUnreadReplyCount,
  isNewerReadState,
  isStaleRead,
  mentionParticipantReadSequence,
  resolveReadAdvance,
  UNREAD_COUNT_CAP,
} from "../../src/shared/read-state";

describe("resolveReadAdvance", () => {
  it("advances to the requested sequence and reports the change", () => {
    expect(resolveReadAdvance({ current: 0, requested: 4, latest: 10 })).toEqual({
      sequence: 4,
      changed: true,
    });
  });

  it("advances to the newest sequence when no sequence is requested", () => {
    expect(resolveReadAdvance({ current: 2, requested: null, latest: 10 })).toEqual({
      sequence: 10,
      changed: true,
    });
    expect(resolveReadAdvance({ current: 2, requested: undefined, latest: 10 })).toEqual({
      sequence: 10,
      changed: true,
    });
  });

  it("is monotonic: an older or equal submission is a safe no-op", () => {
    expect(resolveReadAdvance({ current: 8, requested: 3, latest: 10 })).toEqual({
      sequence: 8,
      changed: false,
    });
    expect(resolveReadAdvance({ current: 8, requested: 8, latest: 10 })).toEqual({
      sequence: 8,
      changed: false,
    });
  });

  it("caps the result at the newest Message, including the omitted-sequence form", () => {
    expect(resolveReadAdvance({ current: 2, requested: 99, latest: 10 })).toEqual({
      sequence: 10,
      changed: true,
    });
    expect(resolveReadAdvance({ current: 10, requested: 99, latest: 10 })).toEqual({
      sequence: 10,
      changed: false,
    });
    expect(resolveReadAdvance({ current: 0, requested: null, latest: 0 })).toEqual({
      sequence: 0,
      changed: false,
    });
  });

  it("treats a missing position as zero and normalizes malformed inputs defensively", () => {
    expect(resolveReadAdvance({ current: null, requested: 1, latest: 5 })).toEqual({
      sequence: 1,
      changed: true,
    });
    expect(resolveReadAdvance({ current: undefined, requested: 0, latest: 5 })).toEqual({
      sequence: 0,
      changed: false,
    });
    expect(resolveReadAdvance({ current: -3, requested: -1, latest: 5 })).toEqual({
      sequence: 0,
      changed: false,
    });
    expect(resolveReadAdvance({ current: 3, requested: 2.9, latest: 5 })).toEqual({
      sequence: 3,
      changed: false,
    });
    expect(resolveReadAdvance({ current: 3, requested: 2, latest: -4 })).toEqual({
      sequence: 0,
      changed: false,
    });
  });
});

describe("mentionParticipantReadSequence", () => {
  it("starts a mention-created participant immediately before the mentioning Message", () => {
    expect(mentionParticipantReadSequence(1)).toBe(0);
    expect(mentionParticipantReadSequence(6)).toBe(5);
    // Never below zero for defensive callers.
    expect(mentionParticipantReadSequence(0)).toBe(0);
  });
});

describe("isStaleRead", () => {
  it("refuses only who has not seen the newest marking", () => {
    expect(isStaleRead({ seenRevision: 4, unreadRevision: 5 })).toBe(true);
    expect(isStaleRead({ seenRevision: null, unreadRevision: 1 })).toBe(true);
    expect(isStaleRead({ seenRevision: 5, unreadRevision: 5 })).toBe(false);
    expect(isStaleRead({ seenRevision: null, unreadRevision: 0 })).toBe(false);
  });
});

describe("isNewerReadState", () => {
  it("goes by the revision first, so a position that moved back is newer", () => {
    const read = { readRevision: 3, readSequence: 9, latestSequence: 9 };
    const markedUnread = { readRevision: 4, readSequence: 2, latestSequence: 9 };
    expect(isNewerReadState(read, markedUnread)).toBe(true);
    expect(isNewerReadState(markedUnread, read)).toBe(false);
  });

  it("accepts the first state and orders by latest sequence then read sequence", () => {
    expect(isNewerReadState(null, { readRevision: 0, readSequence: 0, latestSequence: 1 })).toBe(true);
    expect(
      isNewerReadState(
        { readRevision: 0, readSequence: 2, latestSequence: 5 },
        { readRevision: 0, readSequence: 2, latestSequence: 5 },
      ),
    ).toBe(true);
    expect(
      isNewerReadState(
        { readRevision: 0, readSequence: 2, latestSequence: 5 },
        { readRevision: 0, readSequence: 1, latestSequence: 5 },
      ),
    ).toBe(false);
    expect(
      isNewerReadState(
        { readRevision: 0, readSequence: 2, latestSequence: 5 },
        { readRevision: 0, readSequence: 3, latestSequence: 5 },
      ),
    ).toBe(true);
    expect(
      isNewerReadState(
        { readRevision: 0, readSequence: 5, latestSequence: 6 },
        { readRevision: 0, readSequence: 0, latestSequence: 5 },
      ),
    ).toBe(false);
    expect(
      isNewerReadState(
        { readRevision: 0, readSequence: 5, latestSequence: 6 },
        { readRevision: 0, readSequence: 0, latestSequence: 7 },
      ),
    ).toBe(true);
  });

  it("treats a non-participant null read sequence as less read than any read sequence", () => {
    expect(
      isNewerReadState(
        { readRevision: 0, readSequence: 0, latestSequence: 4 },
        { readRevision: 0, readSequence: null, latestSequence: 4 },
      ),
    ).toBe(false);
    expect(
      isNewerReadState(
        { readRevision: 0, readSequence: null, latestSequence: 4 },
        { readRevision: 0, readSequence: 0, latestSequence: 4 },
      ),
    ).toBe(true);
  });
});

describe("unread label formatting", () => {
  it("formats Thread unread Reply indicators with singular and plural labels", () => {
    expect(formatUnreadReplyCount(0)).toBe("0 unread replies");
    expect(formatUnreadReplyCount(1)).toBe("1 unread reply");
    expect(formatUnreadReplyCount(7)).toBe("7 unread replies");
    expect(formatUnreadReplyCount(-2)).toBe("0 unread replies");
    expect(formatUnreadReplyCount(Number.NaN)).toBe("0 unread replies");
  });

  it("formats sidebar unread message counts and accessible labels", () => {
    expect(formatUnreadMessageCount(1)).toBe("1 unread message");
    expect(formatUnreadMessageCount(4)).toBe("4 unread messages");
    expect(formatUnreadMessageCount(0)).toBe("0 unread messages");
    expect(formatUnreadMessageCount(UNREAD_COUNT_CAP - 1)).toBe("99 unread messages");
    expect(formatUnreadMessageCount(UNREAD_COUNT_CAP)).toBe("99+ unread messages");
    expect(formatUnreadBadgeCount(1)).toBe("1");
    expect(formatUnreadBadgeCount(42)).toBe("42");
    expect(formatUnreadBadgeCount(99)).toBe("99");
    expect(formatUnreadBadgeCount(UNREAD_COUNT_CAP)).toBe("99+");
    expect(formatUnreadBadgeCount(1500)).toBe("99+");
    expect(formatUnreadBadgeCount(-1)).toBe("0");
  });
});
