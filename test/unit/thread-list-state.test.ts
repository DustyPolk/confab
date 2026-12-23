import { describe, expect, it } from "vitest";

import type { Message, ThreadListItem } from "../../src/shared/api";
import type { RealtimeEvent } from "../../src/shared/realtime";
import { mergeThreads, threadListRules, type ThreadPage } from "../../src/web/thread-list-state";

const ME = "usr_me";
const at = (second: number) => `2026-12-23T12:00:${String(second).padStart(2, "0")}.000Z`;

function message(id: string, sequence: number, over: Partial<Message> = {}): Message {
  return {
    id,
    sequence,
    body: `Body of ${id}`,
    author: { id: "usr_other" },
    createdAt: at(sequence),
    deletedAt: null,
    threadParticipant: false,
    unreadReplyCount: 0,
    ...over,
  } as Message;
}
function thread(id: string, second: number, unread = 0, conversationId = "cnv_a"): ThreadListItem {
  return {
    conversation: { id: conversationId, kind: "channel", channel: null, dm: null },
    root: message(id, 1, {
      threadParticipant: true,
      unreadReplyCount: unread,
      thread: { replyCount: 2, version: 2 } as Message["thread"],
    }),
    newestReply: message(`${id}_new`, second),
    firstUnreadReplyId: unread > 0 ? `${id}_unread` : null,
  };
}
const event = (type: string, payload: object) => ({ type, payload }) as RealtimeEvent;
const created = (rootMessageId: string | null, reply: Message) =>
  event("message.created", { rootMessageId, message: reply, rootThread: { replyCount: 3 } });
const readState = (rootMessageId: string, unreadReplyCount: number, participant = true) =>
  event("read-state.updated", {
    conversationReadState: null,
    threadReadState: { rootMessageId, unreadReplyCount, participant },
  });
const deleted = (id: string, rootMessageId: string | null, replyCount = 1) =>
  event("message.deleted", {
    rootMessageId,
    message: message(id, 9, { body: "", deletedAt: at(50) }),
    rootThread: rootMessageId === null ? null : { replyCount },
  });
const order = (page: ThreadPage) => page.threads.map(({ root }) => root.id);

const page: ThreadPage = {
  threads: [thread("c", 30), thread("b", 20, 2, "cnv_b"), thread("a", 10)],
  nextCursor: "next",
};
const all = threadListRules(ME, false);
const unread = threadListRules(ME, true);

describe("the Threads view in the app", () => {
  it("sorts like the server, and prefers the first list's", () => {
    const merged = mergeThreads([thread("a", 40), thread("y", 20)], page.threads);
    expect(merged.map(({ root }) => root.id)).toEqual(["a", "c", "y", "b"]);
  });

  it("moves a Thread up with a new Reply, and keeps its first unread one", () => {
    const next = all.applyEvent(page, created("a", message("r1", 40)));
    expect(order(next)).toEqual(["a", "c", "b"]);
    expect(next.threads[0]).toMatchObject({
      root: { thread: { replyCount: 3 } },
      newestReply: { id: "r1" },
      firstUnreadReplyId: "r1",
    });
    const later = all.applyEvent(next, created("a", message("r2", 41)));
    expect(later.threads[0]).toMatchObject({ newestReply: { id: "r2" }, firstUnreadReplyId: "r1" });
  });

  it("counts none of the Member's own Replies as unread", () => {
    const mine = message("r1", 40, { author: { id: ME } as Message["author"] });
    expect(all.applyEvent(page, created("a", mine)).threads[0]!.firstUnreadReplyId).toBeNull();
  });

  it("ignores a Reply that the page already has, and Messages elsewhere", () => {
    for (const other of [
      created("a", message("a_new", 10)),
      created("x", message("r1", 40)),
      created(null, message("r1", 40)),
      readState("x", 1),
      event("conversation.updated", { conversationId: "cnv_a", removed: false }),
    ]) {
      expect(all.applyEvent(page, other)).toBe(page);
    }
  });

  it("follows what was read elsewhere, and drops it from the unread ones", () => {
    const read = all.applyEvent(page, readState("b", 0));
    expect(read.threads[1]).toMatchObject({ root: { id: "b", unreadReplyCount: 0 }, firstUnreadReplyId: null });
    expect(order(unread.applyEvent(page, readState("b", 0)))).toEqual(["c", "a"]);
    expect(order(all.applyEvent(page, readState("b", 0, false)))).toEqual(["c", "a"]);
  });

  it("shows edits, and keeps what the edit doesn't say about the Member", () => {
    const root = all.applyEvent(page, event("message.updated", { message: message("b", 1, { body: "New" }) }));
    expect(root.threads[1]!.root).toMatchObject({ body: "New", unreadReplyCount: 2, threadParticipant: true });
    const reply = all.applyEvent(page, event("message.updated", { message: message("b_new", 20, { body: "New" }) }));
    expect(reply.threads[1]!.newestReply.body).toBe("New");
  });

  it("keeps a Thread whose root was deleted, and drops one without Replies or out of reach", () => {
    expect(all.applyEvent(page, deleted("a", null)).threads[2]!.root.deletedAt).not.toBeNull();
    expect(order(all.applyEvent(page, deleted("a_new", "a", 0)))).toEqual(["c", "b"]);
    expect(all.applyEvent(page, deleted("a_old", "a", 1)).threads[2]!.root.thread!.replyCount).toBe(1);
    const lost = event("conversation.updated", { conversationId: "cnv_b", removed: true });
    expect(order(all.applyEvent(page, lost))).toEqual(["c", "a"]);
  });

  it("asks the server when an event leaves something open", () => {
    const mine = message("r1", 40, { author: { id: ME } as Message["author"] });
    // The Member's first Reply in a Thread, and one that is not loaded.
    expect(all.needsRefresh(created("x", mine), page)).toBe(true);
    expect(unread.needsRefresh(created("x", mine), page)).toBe(false);
    expect(all.needsRefresh(created("a", mine), page)).toBe(false);
    expect(all.needsRefresh(created("x", message("r1", 40)), page)).toBe(false);
    expect(all.needsRefresh(readState("x", 1), page)).toBe(true);
    expect(all.needsRefresh(readState("x", 1), null)).toBe(true);
    expect(all.needsRefresh(readState("x", 0), page)).toBe(false);
    // Which Reply is the first unread one, or the newest one, now.
    expect(all.needsRefresh(readState("b", 1), page)).toBe(true);
    expect(all.needsRefresh(readState("b", 3), page)).toBe(false);
    expect(all.needsRefresh(deleted("a_new", "a"), page)).toBe(true);
    expect(all.needsRefresh(deleted("a_new", "a", 0), page)).toBe(false);
    expect(all.needsRefresh(deleted("a_old", "a"), page)).toBe(false);
  });
});
