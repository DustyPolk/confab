import { describe, expect, it } from "vitest";

import type {
  Message,
  MessageAuthor,
  ReactionSummary,
  ThreadSummary,
} from "../../src/shared/api";
import {
  applyRootThreadUpdate,
  isNewerSequenceGap,
  mergeFetchedNewestPage,
  newestSentSequence,
  normalizeEntries,
  patchLocal,
  reconcileMessage,
  reconcileMessageSnapshot,
  sentEntry,
  trackObservedSequence,
  type LocalEntry,
  type TimelineEntry,
} from "../../src/web/timeline-state";

const CURRENT_USER_ID = "usr_me";

const ME: MessageAuthor = {
  id: CURRENT_USER_ID,
  handle: "me",
  displayName: "Me",
  avatar: { initials: "ME", color: "#0369a1", imageUrl: null },
};

const OTHER: MessageAuthor = {
  id: "usr_other",
  handle: "other",
  displayName: "Other",
  avatar: { initials: "OT", color: "#0369a1", imageUrl: null },
};

const EMPTY_THREAD: ThreadSummary = {
  replyCount: 0,
  lastReplyAt: null,
  lastReplyAuthor: null,
  version: 0,
};

function threadSummary(
  replyCount: number,
  lastReplyAt: string | null = null,
  lastReplyAuthor: MessageAuthor | null = null,
  version: number = replyCount,
): ThreadSummary {
  return { replyCount, lastReplyAt, lastReplyAuthor, version };
}

function reactionSummary(
  emoji: string,
  reactors: MessageAuthor[],
  reactedByMe = false,
): ReactionSummary {
  return { emoji, count: reactors.length, reactors, reactedByMe };
}

function message(
  id: string,
  sequence: number,
  overrides: Partial<Message> = {},
): Message {
  return {
    id,
    conversationId: "cnv_room",
    sequence,
    author: ME,
    body: `Message ${sequence}`,
    attachments: [],
    mentions: [],
    channelMention: null,
    clientMessageId: `client-${id}`,
    rootMessageId: null,
    thread: EMPTY_THREAD,
    reactions: [],
    reactionsVersion: 0,
    linkPreview: null,
    linkPreviewVersion: 0,
    threadParticipant: true,
    unreadReplyCount: 0,
    createdAt: `2026-12-16T12:00:${String(sequence).padStart(2, "0")}.000Z`,
    editedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function reply(
  id: string,
  sequence: number,
  rootMessageId: string,
  overrides: Partial<Message> = {},
): Message {
  return message(id, sequence, { rootMessageId, thread: null, ...overrides });
}

function local(clientMessageId: string, overrides: Partial<LocalEntry> = {}): LocalEntry {
  return {
    kind: "local",
    clientMessageId,
    body: "Local pending",
    attachments: [],
    author: ME,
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

  it("reconciles optimistic Replies to their canonical Reply without duplicating them", () => {
    const optimistic = local("reply-key", { body: "Optimistic reply" });
    const canonical = reply("msg_reply", 7, "msg_root", {
      clientMessageId: "reply-key",
      body: "Optimistic reply",
    });
    expect(reconcileMessage([optimistic], canonical, CURRENT_USER_ID)).toEqual([
      sentEntry(canonical),
    ]);
  });

  it("updates an existing sent Message in place without duplicating it", () => {
    const original = message("msg_1", 1, { body: "First canonical" });
    const updated = message("msg_1", 1, { body: "Updated canonical" });
    const reconciled = reconcileMessage([sentEntry(original)], updated, CURRENT_USER_ID);
    expect(reconciled).toEqual([sentEntry(updated)]);
  });

  it("reconciles an edited Message and a Tombstone in place without changing order or identity", () => {
    const root = message("msg_root", 1, { body: "Original root" });
    const replyBefore = reply("msg_reply", 2, "msg_root", { body: "Original reply" });
    const entries: TimelineEntry[] = [sentEntry(root), sentEntry(replyBefore)];

    const edited = message("msg_root", 1, {
      body: "Edited root",
      editedAt: "2026-12-16T12:03:00.000Z",
    });
    const afterEdit = reconcileMessage(entries, edited, CURRENT_USER_ID);
    expect(sentIds(afterEdit)).toEqual(["msg_root", "msg_reply"]);
    expect(afterEdit[0]).toEqual(sentEntry(edited));
    expect(afterEdit[1]).toEqual(sentEntry(replyBefore));

    const tombstone = reply("msg_reply", 2, "msg_root", {
      body: "",
      editedAt: "2026-12-16T12:03:00.000Z",
      deletedAt: "2026-12-16T12:05:00.000Z",
    });
    const afterDelete = reconcileMessage(afterEdit, tombstone, CURRENT_USER_ID);
    expect(sentIds(afterDelete)).toEqual(["msg_root", "msg_reply"]);
    expect(afterDelete[1]).toEqual(sentEntry(tombstone));
  });

  it("merges root Thread metadata by version so a stale fetch never regresses live state", () => {
    const ada: MessageAuthor = { ...ME, id: "usr_ada", handle: "ada", displayName: "Ada" };
    const bob: MessageAuthor = { ...OTHER, id: "usr_bob", handle: "bob", displayName: "Bob" };
    const live = message("msg_root", 1, {
      thread: threadSummary(2, "2026-12-16T12:00:02.000Z", bob, 2),
    });
    const staleFetch = message("msg_root", 1, {
      thread: threadSummary(1, "2026-12-16T12:00:01.000Z", ada, 1),
    });
    const staleMerged = reconcileMessage([sentEntry(live)], staleFetch, CURRENT_USER_ID);
    expect(staleMerged).toEqual([sentEntry(live)]);

    const newerFetch = message("msg_root", 1, {
      thread: threadSummary(3, "2026-12-16T12:00:03.000Z", ada, 3),
    });
    expect(reconcileMessage([sentEntry(live)], newerFetch, CURRENT_USER_ID)).toEqual([
      sentEntry(newerFetch),
    ]);

    // Deleting a Reply lowers the count but advances the version, so the
    // deletion snapshot beats the stale higher-count fetch.
    const afterDelete = message("msg_root", 1, {
      thread: threadSummary(1, "2026-12-16T12:00:01.000Z", ada, 3),
    });
    expect(reconcileMessage([sentEntry(live)], afterDelete, CURRENT_USER_ID)).toEqual([
      sentEntry(afterDelete),
    ]);
    expect(reconcileMessage([sentEntry(afterDelete)], live, CURRENT_USER_ID)).toEqual([
      sentEntry(afterDelete),
    ]);
  });

  it("keeps the freshest edit and never lets a stale snapshot resurrect a Tombstone", () => {
    const editedAt = "2026-12-16T12:03:00.000Z";
    const laterEditedAt = "2026-12-16T12:04:00.000Z";
    const newerEdit = message("msg_root", 1, { body: "Newer edit", editedAt: laterEditedAt });
    const olderEdit = message("msg_root", 1, { body: "Older edit", editedAt });
    const unedited = message("msg_root", 1, { body: "Original body" });

    // A stale fetch (older editedAt, or unedited) never overwrites a newer edit.
    expect(reconcileMessage([sentEntry(newerEdit)], olderEdit, CURRENT_USER_ID)).toEqual([
      sentEntry(newerEdit),
    ]);
    expect(reconcileMessage([sentEntry(newerEdit)], unedited, CURRENT_USER_ID)).toEqual([
      sentEntry(newerEdit),
    ]);
    // A later edit replaces an earlier one.
    expect(reconcileMessage([sentEntry(olderEdit)], newerEdit, CURRENT_USER_ID)).toEqual([
      sentEntry(newerEdit),
    ]);

    // A Tombstone is terminal: a stale live snapshot cannot resurrect the Message.
    const tombstone = message("msg_root", 1, {
      body: "",
      editedAt,
      deletedAt: "2026-12-16T12:05:00.000Z",
    });
    expect(reconcileMessage([sentEntry(tombstone)], newerEdit, CURRENT_USER_ID)).toEqual([
      sentEntry(tombstone),
    ]);
    expect(reconcileMessage([sentEntry(tombstone)], unedited, CURRENT_USER_ID)).toEqual([
      sentEntry(tombstone),
    ]);
    // A Tombstone beats a live edit (deletion is terminal), and re-applying it is idempotent.
    expect(reconcileMessage([sentEntry(newerEdit)], tombstone, CURRENT_USER_ID)).toEqual([
      sentEntry(tombstone),
    ]);
    expect(reconcileMessage([sentEntry(tombstone)], tombstone, CURRENT_USER_ID)).toEqual([
      sentEntry(tombstone),
    ]);

    // Content freshness and Thread metadata versioning compose: a stale body snapshot
    // still contributes newer Thread metadata when its version is higher.
    const liveWithOldThread = message("msg_root", 1, {
      body: "Newer edit",
      editedAt: laterEditedAt,
      thread: threadSummary(1, "2026-12-16T12:00:01.000Z", ME, 1),
    });
    const staleBodyNewerThread = message("msg_root", 1, {
      body: "Older edit",
      editedAt,
      thread: threadSummary(2, "2026-12-16T12:00:02.000Z", OTHER, 2),
    });
    const merged = reconcileMessage(
      [sentEntry(liveWithOldThread)],
      staleBodyNewerThread,
      CURRENT_USER_ID,
    );
    expect(merged).toEqual([
      sentEntry({
        ...liveWithOldThread,
        thread: staleBodyNewerThread.thread,
      }),
    ]);
  });

  it("reconciles one root snapshot for the Thread panel without regressing content or Thread metadata", () => {
    const live = message("msg_root", 1, {
      body: "Live edit",
      editedAt: "2026-12-16T12:04:00.000Z",
      thread: threadSummary(1, "2026-12-16T12:00:01.000Z", ME, 1),
    });
    const stale = message("msg_root", 1, {
      body: "Old body",
      thread: threadSummary(2, "2026-12-16T12:00:02.000Z", OTHER, 2),
    });
    expect(reconcileMessageSnapshot(null, live, CURRENT_USER_ID)).toEqual(live);
    expect(reconcileMessageSnapshot(live, stale, CURRENT_USER_ID)).toEqual({
      ...live,
      thread: stale.thread,
    });
    const tombstone = message("msg_root", 1, {
      body: "",
      deletedAt: "2026-12-16T12:05:00.000Z",
      thread: threadSummary(2, "2026-12-16T12:00:02.000Z", OTHER, 2),
    });
    expect(reconcileMessageSnapshot(live, tombstone, CURRENT_USER_ID)).toEqual(tombstone);
    expect(reconcileMessageSnapshot(tombstone, live, CURRENT_USER_ID)).toEqual(tombstone);
  });

  it("does not remove another author's local entry that shares a clientMessageId", () => {
    const otherAuthorMessage = message("msg_2", 2, {
      clientMessageId: "key-mine",
      author: OTHER,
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
    const incoming = message("msg_2", 2, { author: OTHER });

    const reconciled = reconcileMessage(entries, incoming, CURRENT_USER_ID);
    expect(sentIds(reconciled)).toEqual(["msg_1", "msg_2", "msg_3"]);
    expect(localKeys(reconciled)).toEqual(["key-pending"]);
  });
});

describe("Reaction summary reconciliation", () => {
  it("applies a newer reactionsVersion in place and never regresses to an older one", () => {
    const base = message("msg_1", 1);
    const v1 = message("msg_1", 1, {
      reactions: [reactionSummary("😀", [OTHER])],
      reactionsVersion: 1,
    });
    const v2 = message("msg_1", 1, {
      reactions: [reactionSummary("😀", [OTHER, ME], true)],
      reactionsVersion: 2,
    });
    expect(reconcileMessage([sentEntry(base)], v1, CURRENT_USER_ID)).toEqual([sentEntry(v1)]);
    expect(reconcileMessage([sentEntry(v1)], v2, CURRENT_USER_ID)).toEqual([sentEntry(v2)]);
    // A late/duplicate v1 event or a stale fetch cannot remove the v2 summary.
    expect(reconcileMessage([sentEntry(v2)], v1, CURRENT_USER_ID)).toEqual([sentEntry(v2)]);
    expect(reconcileMessage([sentEntry(v2)], base, CURRENT_USER_ID)).toEqual([sentEntry(v2)]);
    // Equal revisions: the incoming snapshot wins idempotently.
    const v2Replay = message("msg_1", 1, {
      reactions: [reactionSummary("😀", [OTHER, ME], true)],
      reactionsVersion: 2,
    });
    expect(reconcileMessage([sentEntry(v2)], v2Replay, CURRENT_USER_ID)).toEqual([
      sentEntry(v2Replay),
    ]);
  });

  it("keeps the later votes of a Poll, whatever order the snapshots come in", () => {
    const poll = (version: number, voters: MessageAuthor[] = []) =>
      message("msg_1", 1, {
        poll: { options: [{ text: "Yes", voters }, { text: "No", voters: [] }], multiple: false, closedAt: null, version },
      });
    const [before, after] = [poll(1), poll(2, [OTHER])];
    expect(reconcileMessage([sentEntry(before)], after, CURRENT_USER_ID)).toEqual([sentEntry(after)]);
    expect(reconcileMessage([sentEntry(after)], before, CURRENT_USER_ID)).toEqual([sentEntry(after)]);
    const deleted = message("msg_1", 1, { body: "", deletedAt: "2026-12-16T12:05:00.000Z" });
    expect(reconcileMessage([sentEntry(after)], deleted, CURRENT_USER_ID)).toEqual([sentEntry(deleted)]);
  });

  it("clears Reactions when the last one is removed without letting a stale snapshot resurrect them", () => {
    const v2 = message("msg_1", 1, {
      reactions: [reactionSummary("😀", [OTHER])],
      reactionsVersion: 2,
    });
    const v3Empty = message("msg_1", 1, { reactions: [], reactionsVersion: 3 });
    expect(reconcileMessage([sentEntry(v2)], v3Empty, CURRENT_USER_ID)).toEqual([sentEntry(v3Empty)]);
    expect(reconcileMessage([sentEntry(v3Empty)], v2, CURRENT_USER_ID)).toEqual([sentEntry(v3Empty)]);
  });

  it("composes content freshness and Reaction freshness from different snapshots", () => {
    const editedAt = "2026-12-16T12:03:00.000Z";
    const editedOldReactions = message("msg_1", 1, {
      body: "Edited body",
      editedAt,
      reactions: [reactionSummary("😀", [OTHER])],
      reactionsVersion: 1,
    });
    const staleBodyNewReactions = message("msg_1", 1, {
      body: "Old body",
      reactions: [reactionSummary("🔥", [OTHER, ME], true)],
      reactionsVersion: 2,
    });
    const expected = {
      ...editedOldReactions,
      reactions: staleBodyNewReactions.reactions,
      reactionsVersion: 2,
    };
    // The newer edit keeps its body while newer Reactions win from the other snapshot.
    expect(
      reconcileMessage([sentEntry(editedOldReactions)], staleBodyNewReactions, CURRENT_USER_ID),
    ).toEqual([sentEntry(expected)]);
    // The reverse order produces the same composed snapshot.
    expect(
      reconcileMessage([sentEntry(staleBodyNewReactions)], editedOldReactions, CURRENT_USER_ID),
    ).toEqual([sentEntry(expected)]);
  });

  it("keeps a Tombstone terminal and clears Reactions on deletion and resurrection attempts", () => {
    const live = message("msg_1", 1, {
      reactions: [reactionSummary("😀", [OTHER, ME], true)],
      reactionsVersion: 2,
    });
    const tombstone = message("msg_1", 1, {
      body: "",
      deletedAt: "2026-12-16T12:05:00.000Z",
      reactions: [],
      reactionsVersion: 2,
    });
    expect(reconcileMessage([sentEntry(live)], tombstone, CURRENT_USER_ID)).toEqual([
      sentEntry(tombstone),
    ]);
    // Even a live snapshot with a higher Reaction revision cannot resurrect a Tombstone.
    const resurrectionAttempt = message("msg_1", 1, {
      reactions: [reactionSummary("🔥", [OTHER])],
      reactionsVersion: 9,
    });
    expect(reconcileMessage([sentEntry(tombstone)], resurrectionAttempt, CURRENT_USER_ID)).toEqual([
      sentEntry(tombstone),
    ]);
    // A Tombstone snapshot that erroneously carries Reactions is normalized to [].
    const dirtyTombstone = message("msg_1", 1, {
      body: "",
      deletedAt: "2026-12-16T12:05:00.000Z",
      reactions: [reactionSummary("😀", [OTHER])],
      reactionsVersion: 2,
    });
    expect(reconcileMessage([sentEntry(live)], dirtyTombstone, CURRENT_USER_ID)).toEqual([
      sentEntry({ ...dirtyTombstone, reactions: [] }),
    ]);
  });

  it("reconciles Reaction summaries through the Thread-panel root snapshot helper", () => {
    const v1 = message("msg_root", 1, {
      reactions: [reactionSummary("😀", [OTHER])],
      reactionsVersion: 1,
    });
    const v2 = message("msg_root", 1, {
      reactions: [reactionSummary("😀", [OTHER, ME], true)],
      reactionsVersion: 2,
    });
    expect(reconcileMessageSnapshot(v1, v2, CURRENT_USER_ID)).toEqual(v2);
    expect(reconcileMessageSnapshot(v2, v1, CURRENT_USER_ID)).toEqual(v2);
  });

  it("does not let a stale fetched newest page regress live Reactions", () => {
    const live = message("msg_1", 1, {
      reactions: [reactionSummary("😀", [OTHER, ME], true)],
      reactionsVersion: 2,
    });
    const stalePage = {
      messages: [
        message("msg_1", 1, {
          reactions: [reactionSummary("😀", [OTHER])],
          reactionsVersion: 1,
        }),
      ],
      nextCursor: null,
    };
    expect(mergeFetchedNewestPage([sentEntry(live)], null, stalePage, CURRENT_USER_ID).entries).toEqual(
      [sentEntry(live)],
    );
    const freshPage = {
      messages: [message("msg_1", 1, { reactions: [], reactionsVersion: 3 })],
      nextCursor: null,
    };
    expect(
      mergeFetchedNewestPage([sentEntry(live)], null, freshPage, CURRENT_USER_ID).entries,
    ).toEqual([sentEntry(message("msg_1", 1, { reactions: [], reactionsVersion: 3 }))]);
  });

  it("preserves Reaction summaries when applying root Thread metadata", () => {
    const root = message("msg_root", 1, {
      reactions: [reactionSummary("😀", [OTHER, ME], true)],
      reactionsVersion: 2,
    });
    const thread = threadSummary(1, "2026-12-16T12:00:02.000Z", OTHER, 1);
    const updated = applyRootThreadUpdate([sentEntry(root)], "msg_root", thread);
    expect(updated.matched).toBe(true);
    expect(updated.entries).toEqual([sentEntry({ ...root, thread })]);
  });
});

describe("Mention reconciliation", () => {
  it("replaces structured Mentions with the fresher edited snapshot and never regresses them", () => {
    const base = message("msg_1", 1, { body: "Hi @other", mentions: [OTHER] });
    const removed = message("msg_1", 1, {
      body: "No mentions",
      editedAt: "2026-12-16T12:03:00.000Z",
      mentions: [],
      channelMention: null,
    });
    const added = message("msg_1", 1, {
      body: "Hi @me and @other",
      editedAt: "2026-12-16T12:04:00.000Z",
      mentions: [ME, OTHER],
    });
    expect(reconcileMessage([sentEntry(base)], removed, CURRENT_USER_ID)).toEqual([sentEntry(removed)]);
    expect(reconcileMessage([sentEntry(base)], added, CURRENT_USER_ID)).toEqual([sentEntry(added)]);
    // Older edits and unedited snapshots cannot regress the newer Mention list.
    expect(reconcileMessage([sentEntry(added)], removed, CURRENT_USER_ID)).toEqual([sentEntry(added)]);
    expect(reconcileMessage([sentEntry(added)], base, CURRENT_USER_ID)).toEqual([sentEntry(added)]);
  });

  it("keeps Mentions from the newer content snapshot when newer Reactions come from a stale-body snapshot", () => {
    const editedAt = "2026-12-16T12:03:00.000Z";
    const editedOldReactions = message("msg_1", 1, {
      body: "Edited @other",
      editedAt,
      mentions: [OTHER],
      reactions: [],
      reactionsVersion: 1,
    });
    const staleBodyNewReactions = message("msg_1", 1, {
      body: "Old body @me",
      mentions: [ME],
      reactions: [reactionSummary("🔥", [ME], true)],
      reactionsVersion: 2,
    });
    const expected = {
      ...editedOldReactions,
      reactions: staleBodyNewReactions.reactions,
      reactionsVersion: 2,
    };
    expect(
      reconcileMessage([sentEntry(editedOldReactions)], staleBodyNewReactions, CURRENT_USER_ID),
    ).toEqual([sentEntry(expected)]);
    expect(
      reconcileMessage([sentEntry(staleBodyNewReactions)], editedOldReactions, CURRENT_USER_ID),
    ).toEqual([sentEntry(expected)]);
  });

  it("clears Mentions on a Tombstone and never resurrects them from a live snapshot", () => {
    const live = message("msg_1", 1, { body: "Hi @other", mentions: [OTHER] });
    const tombstone = message("msg_1", 1, {
      body: "",
      deletedAt: "2026-12-16T12:05:00.000Z",
      mentions: [],
      channelMention: null,
    });
    expect(reconcileMessage([sentEntry(live)], tombstone, CURRENT_USER_ID)).toEqual([
      sentEntry(tombstone),
    ]);
    expect(reconcileMessage([sentEntry(tombstone)], live, CURRENT_USER_ID)).toEqual([
      sentEntry(tombstone),
    ]);
    // A Tombstone snapshot that erroneously carries Mentions is normalized to [].
    const dirtyTombstone = message("msg_1", 1, {
      body: "",
      deletedAt: "2026-12-16T12:05:00.000Z",
      mentions: [OTHER],
    });
    expect(reconcileMessage([sentEntry(live)], dirtyTombstone, CURRENT_USER_ID)).toEqual([
      sentEntry({ ...dirtyTombstone, mentions: [] }),
    ]);
  });

  it("reconciles Mentions through the Thread-panel root snapshot helper and replaces optimistic entries", () => {
    const root = message("msg_root", 1, { body: "Hi @other", mentions: [OTHER] });
    const edited = message("msg_root", 1, {
      body: "Hi @me",
      mentions: [ME],
      editedAt: "2026-12-16T12:03:00.000Z",
    });
    expect(reconcileMessageSnapshot(root, edited, CURRENT_USER_ID)).toEqual(edited);
    expect(reconcileMessageSnapshot(edited, root, CURRENT_USER_ID)).toEqual(edited);
    const optimistic = local("key-1", { body: "Hi @other" });
    const canonical = message("msg_1", 1, {
      clientMessageId: "key-1",
      body: "Hi @other",
      mentions: [OTHER],
      author: ME,
    });
    const reconciled = reconcileMessage([optimistic], canonical, CURRENT_USER_ID);
    expect(localKeys(reconciled)).toEqual([]);
    expect(reconciled).toEqual([sentEntry(canonical)]);
  });
});

describe("applyRootThreadUpdate", () => {
  it("updates the matching loaded root by version and reports whether it was found", () => {
    const root = message("msg_root", 1, {
      thread: threadSummary(1, "2026-12-16T12:00:01.000Z", ME, 1),
    });
    const otherRoot = message("msg_other_root", 5);
    const entries: TimelineEntry[] = [sentEntry(root), sentEntry(otherRoot), local("pending")];
    const summary = threadSummary(2, "2026-12-16T12:00:02.000Z", OTHER, 2);

    const updated = applyRootThreadUpdate(entries, "msg_root", summary);
    expect(updated.matched).toBe(true);
    expect(updated.entries[0]).toEqual(sentEntry({ ...root, thread: summary }));
    expect(updated.entries[1]).toEqual(sentEntry(otherRoot));
    expect(localKeys(updated.entries)).toEqual(["pending"]);

    // Stale metadata with an older version never overwrites the newer summary.
    const stale = applyRootThreadUpdate(updated.entries, "msg_root", threadSummary(1));
    expect(stale.matched).toBe(true);
    expect(stale.entries).toEqual(updated.entries);

    // A Reply deletion lowers the count while advancing the version, so it wins.
    const deletedSummary = threadSummary(0, null, null, 3);
    const deleted = applyRootThreadUpdate(updated.entries, "msg_root", deletedSummary);
    expect(deleted.matched).toBe(true);
    expect(deleted.entries[0]).toEqual(sentEntry({ ...root, thread: deletedSummary }));
    const staleAfterDelete = applyRootThreadUpdate(deleted.entries, "msg_root", summary);
    expect(staleAfterDelete.entries).toEqual(deleted.entries);

    // An unrelated ID (including a Reply) matches nothing.
    const missing = applyRootThreadUpdate(entries, "msg_missing", summary);
    expect(missing.matched).toBe(false);
    expect(missing.entries).toEqual(entries);
    const replyEntries: TimelineEntry[] = [sentEntry(reply("msg_reply", 2, "msg_root"))];
    expect(applyRootThreadUpdate(replyEntries, "msg_reply", summary).matched).toBe(false);
  });
});

describe("observed sequence frontier and gap detection", () => {
  it("tracks the highest observed Conversation sequence monotonically", () => {
    expect(newestSentSequence([])).toBeNull();
    expect(newestSentSequence([local("key")])).toBeNull();
    expect(
      newestSentSequence([sentEntry(message("msg_1", 1)), sentEntry(message("msg_4", 4)), local("key")]),
    ).toBe(4);
    expect(trackObservedSequence(null, 5)).toBe(5);
    expect(trackObservedSequence(5, 3)).toBe(5);
    expect(trackObservedSequence(5, 8)).toBe(8);
    expect(trackObservedSequence(null, 0)).toBe(0);
    expect(trackObservedSequence(0, 1)).toBe(1);
  });

  it("detects a gap only against the Conversation sequence frontier, which includes Replies", () => {
    // Without any loaded sequence there is nothing to compare against.
    expect(isNewerSequenceGap(null, 5)).toBe(false);
    expect(isNewerSequenceGap(5, 5)).toBe(false);
    expect(isNewerSequenceGap(5, 6)).toBe(false);
    expect(isNewerSequenceGap(5, 7)).toBe(true);
    expect(isNewerSequenceGap(5, 10)).toBe(true);

    // Roots at sequences 1 and 5 with Replies at 2-4: the frontier is 5, and the next
    // Reply (6) or root after Replies 6-7 (8) is never a false gap.
    let frontier: number | null = 5;
    expect(isNewerSequenceGap(frontier, 6)).toBe(false);
    frontier = trackObservedSequence(frontier, 6);
    frontier = trackObservedSequence(frontier, 7);
    expect(isNewerSequenceGap(frontier, 8)).toBe(false);

    // A trailing Reply the client did not observe is caught as a gap from the frontier from
    // the newest-page snapshot: latestSequence 7 means sequences 6-7 already exist.
    expect(isNewerSequenceGap(7, 8)).toBe(false);
    expect(isNewerSequenceGap(7, 9)).toBe(true);

    // If a Reply event was missed while connected, the next root reveals the gap and triggers a refetch.
    expect(isNewerSequenceGap(5, 8)).toBe(true);
  });
});

describe("mergeFetchedNewestPage", () => {
  it("builds the initial timeline from the first page with non-contiguous root sequences", () => {
    const page = {
      messages: [message("msg_9", 9), message("msg_5", 5), message("msg_2", 2)],
      nextCursor: null,
    };

    const merged = mergeFetchedNewestPage([], null, page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([2, 5, 9]);
    expect(merged.nextCursor).toBeNull();
    expect(merged.replaced).toBe(false);
    expect(merged.needsRefetch).toBe(false);
  });

  it("merges a newest page that overlaps loaded history and preserves the existing older cursor", () => {
    const existing: TimelineEntry[] = [
      sentEntry(message("msg_10", 10)),
      sentEntry(message("msg_15", 15)),
    ];
    // Root sequences skip 11-14 because Replies consume those Conversation sequences.
    const page = {
      messages: [message("msg_20", 20), message("msg_17", 17), message("msg_15", 15)],
      nextCursor: "15",
    };

    const merged = mergeFetchedNewestPage(existing, "10", page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([10, 15, 17, 20]);
    expect(merged.nextCursor).toBe("10");
    expect(merged.replaced).toBe(false);
    expect(merged.needsRefetch).toBe(false);

    // When the loaded window already reaches older than the fetched page, its cursor stays authoritative.
    const fullyLoaded: TimelineEntry[] = Array.from({ length: 30 }, (_value, index) =>
      sentEntry(message(`msg_${index + 1}`, index + 1)),
    );
    const newestPage = {
      messages: Array.from({ length: 10 }, (_value, index) =>
        message(`msg_${30 - index}`, 30 - index),
      ),
      nextCursor: "21",
    };
    const mergedLoaded = mergeFetchedNewestPage(fullyLoaded, null, newestPage, CURRENT_USER_ID);
    expect(sequences(mergedLoaded.entries)).toHaveLength(30);
    expect(mergedLoaded.nextCursor).toBeNull();
    expect(mergedLoaded.replaced).toBe(false);
  });

  it("replaces the loaded window when a partial fetched page starts beyond it with a possible gap", () => {
    const existing: TimelineEntry[] = [
      sentEntry(message("msg_1", 1)),
      sentEntry(message("msg_2", 2)),
      local("key-pending"),
      local("key-failed", { state: "failed", error: "Retry" }),
    ];
    // Fetched root sequences 21, 29, 30: roots or Replies may sit between 2 and 21.
    const page = {
      messages: [message("msg_30", 30), message("msg_29", 29), message("msg_21", 21)],
      nextCursor: "21",
    };

    const merged = mergeFetchedNewestPage(existing, null, page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([21, 29, 30]);
    expect(localKeys(merged.entries)).toEqual(["key-pending", "key-failed"]);
    expect(merged.nextCursor).toBe("21");
    expect(merged.replaced).toBe(true);
    expect(merged.needsRefetch).toBe(false);

    // A complete page (nextCursor null) contains every item, so a sequence jump alone never drops loaded history.
    const complete = mergeFetchedNewestPage(
      [sentEntry(message("msg_1", 1))],
      null,
      { messages: [message("msg_30", 30), message("msg_21", 21), message("msg_1", 1)], nextCursor: null },
      CURRENT_USER_ID,
    );
    expect(sequences(complete.entries)).toEqual([1, 21, 30]);
    expect(complete.nextCursor).toBeNull();
    expect(complete.replaced).toBe(false);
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
    expect(merged.needsRefetch).toBe(false);
  });

  it("merges a fetched page that arrived before a newer live Message", () => {
    // Initial load race: a live root (51) arrived before the first page resolved.
    const existing: TimelineEntry[] = [sentEntry(message("msg_51", 51))];
    const page = {
      messages: [message("msg_50", 50), message("msg_48", 48), message("msg_45", 45)],
      nextCursor: null,
    };
    const merged = mergeFetchedNewestPage(existing, null, page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([45, 48, 50, 51]);
    expect(merged.nextCursor).toBeNull();
    expect(merged.replaced).toBe(false);
    expect(merged.needsRefetch).toBe(false);

    // A partial stale page adjacent to the live root cannot hide a root in between: merging is complete.
    const stalePage = {
      messages: [message("msg_50", 50), message("msg_48", 48), message("msg_45", 45)],
      nextCursor: "45",
    };
    const stale = mergeFetchedNewestPage(existing, null, stalePage, CURRENT_USER_ID);
    expect(sequences(stale.entries)).toEqual([45, 48, 50, 51]);
    expect(stale.nextCursor).toBe("45");
    expect(stale.replaced).toBe(false);
    expect(stale.needsRefetch).toBe(false);

    // A stale partial page that is disconnected from a newer live root asks for a follow-up newest-page fetch.
    const disconnectedLive: TimelineEntry[] = [sentEntry(message("msg_55", 55))];
    const staleDisconnected = mergeFetchedNewestPage(
      disconnectedLive,
      null,
      stalePage,
      CURRENT_USER_ID,
    );
    expect(sequences(staleDisconnected.entries)).toEqual([45, 48, 50, 55]);
    expect(staleDisconnected.nextCursor).toBe("45");
    expect(staleDisconnected.replaced).toBe(false);
    expect(staleDisconnected.needsRefetch).toBe(true);
  });

  it("resyncs a suspected gap by replacing stale loaded roots while keeping newer live entries", () => {
    const existing: TimelineEntry[] = [
      sentEntry(message("msg_1", 1)),
      sentEntry(message("msg_5", 5)),
      sentEntry(message("msg_10", 10)),
      local("key-pending"),
    ];
    const page = {
      messages: [message("msg_100", 100), message("msg_90", 90), message("msg_85", 85)],
      nextCursor: "85",
    };
    const merged = mergeFetchedNewestPage(existing, "1", page, CURRENT_USER_ID, { resync: true });
    expect(sequences(merged.entries)).toEqual([85, 90, 100]);
    expect(localKeys(merged.entries)).toEqual(["key-pending"]);
    expect(merged.nextCursor).toBe("85");
    expect(merged.replaced).toBe(true);
    expect(merged.needsRefetch).toBe(false);

    // A newer live root received while the resync fetch was in flight is retained and asks for one follow-up fetch.
    const withLive: TimelineEntry[] = [
      ...existing,
      sentEntry(message("msg_105", 105)),
    ];
    const mergedLive = mergeFetchedNewestPage(withLive, "1", page, CURRENT_USER_ID, { resync: true });
    expect(sequences(mergedLive.entries)).toEqual([85, 90, 100, 105]);
    expect(localKeys(mergedLive.entries)).toEqual(["key-pending"]);
    expect(mergedLive.nextCursor).toBe("85");
    expect(mergedLive.replaced).toBe(true);
    expect(mergedLive.needsRefetch).toBe(true);

    // A complete resync page needs no replacement: every item is present.
    const complete = mergeFetchedNewestPage(
      [sentEntry(message("msg_1", 1)), sentEntry(message("msg_5", 5))],
      null,
      { messages: [message("msg_10", 10), message("msg_6", 6), message("msg_1", 1)], nextCursor: null },
      CURRENT_USER_ID,
      { resync: true },
    );
    expect(sequences(complete.entries)).toEqual([1, 5, 6, 10]);
    expect(complete.nextCursor).toBeNull();
    expect(complete.replaced).toBe(false);
    expect(complete.needsRefetch).toBe(false);
  });

  it("merges non-contiguous Reply pages from a Thread with the same cursor semantics", () => {
    // Reply sequences skip because roots and Replies in other Threads consume them.
    const existing: TimelineEntry[] = [
      sentEntry(reply("msg_r2", 2, "msg_root")),
      sentEntry(reply("msg_r6", 6, "msg_root")),
    ];
    const page = {
      messages: [
        reply("msg_r12", 12, "msg_root"),
        reply("msg_r9", 9, "msg_root"),
        reply("msg_r6", 6, "msg_root"),
      ],
      nextCursor: "6",
    };
    const merged = mergeFetchedNewestPage(existing, "2", page, CURRENT_USER_ID);
    expect(sequences(merged.entries)).toEqual([2, 6, 9, 12]);
    expect(merged.nextCursor).toBe("2");
    expect(merged.replaced).toBe(false);
    expect(merged.needsRefetch).toBe(false);
  });
});
