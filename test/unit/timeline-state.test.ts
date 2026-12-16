import { describe, expect, it } from "vitest";

import type { Message } from "../../src/shared/api";
import {
  isNewerSequenceGap,
  mergeFetchedNewestPage,
  newestSentSequence,
  normalizeEntries,
  patchLocal,
  reconcileMessage,
  sentEntry,
  type LocalEntry,
  type TimelineEntry,
} from "../../src/web/timeline-state";

const CURRENT_USER_ID = "usr_me";

function message(
  id: string,
  sequence: number,
  overrides: Partial<Message> = {},
): Message {
  return {
    id,
    conversationId: "cnv_room",
    sequence,
    author: {
      id: CURRENT_USER_ID,
      handle: "me",
      displayName: "Me",
      avatar: { initials: "ME", color: "#0369a1" },
    },
    body: `Message ${sequence}`,
    clientMessageId: `client-${id}`,
    rootMessageId: null,
    createdAt: `2026-12-16T12:00:${String(sequence).padStart(2, "0")}.000Z`,
    editedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function local(clientMessageId: string, overrides: Partial<LocalEntry> = {}): LocalEntry {
  return {
    kind: "local",
    clientMessageId,
    body: "Local pending",
    author: {
      id: CURRENT_USER_ID,
      handle: "me",
      displayName: "Me",
      avatar: { initials: "ME", color: "#0369a1" },
    },
    createdAt: "2026-12-16T12:01:00.000Z",
    state: "pending",
    error: null,
    ...overrides,
  };
}

function sentIds(entries: readonly TimelineEntry[]): string[] {
  return entries.flatMap((entry) => (entry.kind === "sent" ? [entry.message.id] : []));
}

function sequences(entries: readonly TimelineEntry[]): number[] {
  return entries.flatMap((entry) => (entry.kind === "sent" ? [entry.message.sequence] : []));
}

function localKeys(entries: readonly TimelineEntry[]): string[] {
  return entries.flatMap((entry) => (entry.kind === "local" ? [entry.clientMessageId] : []));
}

describe("normalizeEntries", () => {
  it("orders sent Messages by sequence, deduplicates by Message ID, and appends local entries", () => {
    const entries: TimelineEntry[] = [
      sentEntry(message("msg_c", 3)),
      local("key-b"),
      sentEntry(message("msg_a", 1)),
      local("key-a"),
      sentEntry(message("msg_b", 2)),
      sentEntry(message("msg_b", 2, { body: "Canonical update" })),
      local("key-b"),
    ];

    const normalized = normalizeEntries(entries);
    expect(sentIds(normalized)).toEqual(["msg_a", "msg_b", "msg_c"]);
    expect(normalized[1]).toMatchObject({ kind: "sent", message: { body: "Canonical update" } });
    expect(localKeys(normalized)).toEqual(["key-b", "key-a"]);
  });
});

describe("patchLocal", () => {
  it("updates the matching local entry's state and error while preserving order and sent Messages", () => {
    const entries: TimelineEntry[] = [
      sentEntry(message("msg_1", 1)),
      local("key-a", { state: "pending" }),
      local("key-b", { state: "pending" }),
    ];

    const patched = patchLocal(entries, "key-a", { state: "failed", error: "Boom" });
    expect(patched.find((entry) => entry.kind === "local" && entry.clientMessageId === "key-a")).toEqual(
      local("key-a", { state: "failed", error: "Boom" }),
    );
    expect(patched.find((entry) => entry.kind === "local" && entry.clientMessageId === "key-b")).toMatchObject(
      { state: "pending" },
    );
    expect(sentIds(patched)).toEqual(["msg_1"]);
  });
});

describe("reconcileMessage", () => {
  it("replaces an optimistic entry with the canonical Message using the client idempotency key", () => {
    const entries: TimelineEntry[] = [local("key-sent"), local("key-other")];
    const canonical = message("msg_1", 1, {
      clientMessageId: "key-sent",
      body: "Hello",
      author: {
        id: CURRENT_USER_ID,
        handle: "me",
        displayName: "Me",
        avatar: { initials: "ME", color: "#0369a1" },
      },
    });

    const reconciled = reconcileMessage(entries, canonical, CURRENT_USER_ID);
    expect(sentIds(reconciled)).toEqual(["msg_1"]);
    expect(localKeys(reconciled)).toEqual(["key-other"]);
    expect(reconciled[0]).toEqual(sentEntry(canonical));
  });

  it("deduplicates by Message ID when an HTTP response and a WebSocket event both arrive", () => {
    const canonical = message("msg_1", 1);
    const fromEvent = reconcileMessage([], canonical, CURRENT_USER_ID);
    const fromResponse = reconcileMessage(fromEvent, canonical, CURRENT_USER_ID);
    expect(fromResponse).toEqual([sentEntry(canonical)]);
    expect(sentIds(fromResponse)).toEqual(["msg_1"]);
  });

  it("updates an existing sent Message in place without duplicating it", () => {
    const original = message("msg_1", 1, { body: "First canonical" });
    const updated = message("msg_1", 1, { body: "Updated canonical" });
    const reconciled = reconcileMessage([sentEntry(original)], updated, CURRENT_USER_ID);
    expect(reconciled).toEqual([sentEntry(updated)]);
  });

  it("does not remove another author's local entry that shares a clientMessageId", () => {
    const otherAuthorMessage = message("msg_2", 2, {
      clientMessageId: "key-mine",
      author: {
        id: "usr_other",
        handle: "other",
        displayName: "Other",
        avatar: { initials: "OT", color: "#0369a1" },
      },
    });
    const entries: TimelineEntry[] = [local("key-mine", { state: "failed", error: "Keep me" })];

    const reconciled = reconcileMessage(entries, otherAuthorMessage, CURRENT_USER_ID);
    expect(localKeys(reconciled)).toEqual(["key-mine"]);
    expect(sentIds(reconciled)).toEqual(["msg_2"]);
  });

  it("inserts a Message from another author in sequence order without touching pending entries", () => {
    const entries: TimelineEntry[] = [
      sentEntry(message("msg_1", 1)),
      sentEntry(message("msg_3", 3)),
      local("key-pending"),
    ];
    const incoming = message("msg_2", 2, {
      author: {
        id: "usr_other",
        handle: "other",
        displayName: "Other",
        avatar: { initials: "OT", color: "#0369a1" },
      },
    });

    const reconciled = reconcileMessage(entries, incoming, CURRENT_USER_ID);
    expect(sentIds(reconciled)).toEqual(["msg_1", "msg_2", "msg_3"]);
    expect(localKeys(reconciled)).toEqual(["key-pending"]);
  });
});

describe("newestSentSequence and isNewerSequenceGap", () => {
  it("tracks the newest sent sequence and ignores local entries", () => {
    expect(newestSentSequence([])).toBeNull();
    expect(newestSentSequence([local("key")])).toBeNull();
    expect(
      newestSentSequence([sentEntry(message("msg_1", 1)), sentEntry(message("msg_4", 4)), local("key")]),
    ).toBe(4);
  });

  it("detects a gap only when a root Message skips beyond the next sequence", () => {
    const entries: TimelineEntry[] = [sentEntry(message("msg_1", 1)), sentEntry(message("msg_2", 2))];
    expect(isNewerSequenceGap([], 5)).toBe(false);
    expect(isNewerSequenceGap([local("key")], 5)).toBe(false);
    expect(isNewerSequenceGap(entries, 2)).toBe(false);
    expect(isNewerSequenceGap(entries, 3)).toBe(false);
    expect(isNewerSequenceGap(entries, 4)).toBe(true);
    expect(isNewerSequenceGap(entries, 10)).toBe(true);
  });
});

describe("mergeFetchedNewestPage", () => {
  it("builds the initial timeline from the first page, newest-first input becoming sequence-ordered display", () => {
    const page = {
      messages: [message("msg_3", 3), message("msg_2", 2), message("msg_1", 1)],
      nextCursor: null,
    };

    const merged = mergeFetchedNewestPage([], null, page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([1, 2, 3]);
    expect(merged.nextCursor).toBeNull();
    expect(merged.replaced).toBe(false);
  });

  it("merges a contiguous newest page into loaded history and preserves the older cursor", () => {
    const existing: TimelineEntry[] = [
      sentEntry(message("msg_8", 8)),
      sentEntry(message("msg_9", 9)),
      sentEntry(message("msg_10", 10)),
    ];
    const page = {
      messages: [message("msg_12", 12), message("msg_11", 11)],
      nextCursor: "11",
    };

    const merged = mergeFetchedNewestPage(existing, "8", page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([8, 9, 10, 11, 12]);
    expect(merged.nextCursor).toBe("8");
    expect(merged.replaced).toBe(false);
  });

  it("replaces the loaded window when a reconnect leaves a gap larger than the fetched page", () => {
    const existing: TimelineEntry[] = [
      sentEntry(message("msg_1", 1)),
      sentEntry(message("msg_2", 2)),
      local("key-pending"),
      local("key-failed", { state: "failed", error: "Retry" }),
    ];
    const page = {
      messages: [message("msg_30", 30), message("msg_29", 29), message("msg_21", 21)],
      nextCursor: "21",
    };

    const merged = mergeFetchedNewestPage(existing, null, page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([21, 29, 30]);
    expect(localKeys(merged.entries)).toEqual(["key-pending", "key-failed"]);
    expect(merged.nextCursor).toBe("21");
    expect(merged.replaced).toBe(true);
  });

  it("reconciles a failed send whose response was lost when the re-fetched page contains it", () => {
    const failed = local("key-lost-response", { state: "failed", error: "Network error", body: "Lost" });
    const canonical = message("msg_7", 7, {
      clientMessageId: "key-lost-response",
      body: "Lost",
    });
    const page = {
      messages: [canonical, message("msg_6", 6)],
      nextCursor: null,
    };

    const merged = mergeFetchedNewestPage([failed, local("key-still-pending")], null, page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([6, 7]);
    expect(localKeys(merged.entries)).toEqual(["key-still-pending"]);
    expect(merged.entries.find((entry) => entry.kind === "sent" && entry.message.id === "msg_7")).toEqual(
      sentEntry(canonical),
    );
  });

  it("keeps the existing window when the fetched page is empty", () => {
    const existing: TimelineEntry[] = [sentEntry(message("msg_4", 4))];
    const merged = mergeFetchedNewestPage(existing, "4", { messages: [], nextCursor: null }, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([4]);
    expect(merged.nextCursor).toBe("4");
    expect(merged.replaced).toBe(false);
  });

  it("merges a fetched page that arrived before a live event while keeping the page's older cursor", () => {
    // Initial load race: a live Message (51) arrived before the first page (50..1)
    // resolved. The union is complete and the page's cursor is authoritative.
    const existing: TimelineEntry[] = [sentEntry(message("msg_51", 51))];
    const page = {
      messages: Array.from({ length: 50 }, (_, index) => message(`msg_${50 - index}`, 50 - index)),
      nextCursor: null,
    };
    const merged = mergeFetchedNewestPage(existing, null, page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toHaveLength(51);
    expect(merged.entries[0]).toMatchObject({ kind: "sent", message: { sequence: 1 } });
    expect(merged.entries[50]).toMatchObject({ kind: "sent", message: { sequence: 51 } });
    expect(merged.nextCursor).toBeNull();
    expect(merged.replaced).toBe(false);

    // A long history page reports that older Messages exist; adopt its cursor.
    const existingLong: TimelineEntry[] = [sentEntry(message("msg_61", 61))];
    const pageLong = {
      messages: Array.from({ length: 50 }, (_, index) => message(`msg_${60 - index}`, 60 - index)),
      nextCursor: "11",
    };
    const mergedLong = mergeFetchedNewestPage(existingLong, null, pageLong, CURRENT_USER_ID);
    expect(sequences(mergedLong.entries)).toHaveLength(51);
    expect(mergedLong.nextCursor).toBe("11");
  });

  it("keeps the existing older cursor when the existing window already reaches older than the fetched page", () => {
    // Fully loaded history 1..60 re-fetches newest page 60..11 on reconnect:
    // the union is complete, so no spurious Load older affordance reappears.
    const existing: TimelineEntry[] = Array.from({ length: 60 }, (_, index) =>
      sentEntry(message(`msg_${index + 1}`, index + 1)),
    );
    const page = {
      messages: Array.from({ length: 50 }, (_, index) => message(`msg_${60 - index}`, 60 - index)),
      nextCursor: "11",
    };
    const merged = mergeFetchedNewestPage(existing, null, page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toHaveLength(60);
    expect(merged.nextCursor).toBeNull();
    expect(merged.replaced).toBe(false);
  });

  it("treats a fetched page that overlaps the existing window as contiguous even if it does not reach the previous newest", () => {
    const existing: TimelineEntry[] = [
      sentEntry(message("msg_4", 4)),
      sentEntry(message("msg_5", 5)),
      sentEntry(message("msg_6", 6)),
    ];
    // Newest page starts at 8 and reaches back to 5, overlapping the loaded window.
    const page = {
      messages: [message("msg_8", 8), message("msg_7", 7), message("msg_5", 5)],
      nextCursor: "5",
    };

    const merged = mergeFetchedNewestPage(existing, "4", page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([4, 5, 6, 7, 8]);
    expect(merged.nextCursor).toBe("4");
    expect(merged.replaced).toBe(false);
  });
});
