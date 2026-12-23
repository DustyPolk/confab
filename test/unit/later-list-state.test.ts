import { describe, expect, it } from "vitest";

import type { LaterEntry, Message } from "../../src/shared/api";
import type { RealtimeEvent } from "../../src/shared/realtime";
import {
  announcesEntry,
  applyEventToLaterIds,
  applyEventToLaterPage,
  mergeEntries,
  type LaterPage,
} from "../../src/web/later-list-state";

function entry(id: string, second: number, over: { conversationId?: string; rootId?: string } = {}): LaterEntry {
  return {
    savedAt: `2026-12-23T12:00:${String(second).padStart(2, "0")}.000Z`,
    conversation: { id: over.conversationId ?? "cnv_a", kind: "channel", channel: null, dm: null },
    thread:
      over.rootId === undefined
        ? null
        : ({ rootMessageId: over.rootId, rootExcerpt: "Old", rootDeleted: false } as LaterEntry["thread"]),
    message: { id, body: `Body of ${id}`, deletedAt: null } as Message,
  };
}
const event = (type: string, payload: object) => ({ type, payload }) as RealtimeEvent;
const order = (page: LaterPage) => page.entries.map(({ message }) => message.id);

const page: LaterPage = {
  entries: [entry("c", 3, { rootId: "root" }), entry("b", 2, { conversationId: "cnv_b" }), entry("a", 1)],
  nextCursor: "next",
};

describe("the Later list in the app", () => {
  it("sorts merged entries like the server, and prefers the first list's", () => {
    const newer = { ...entry("a", 1), message: { id: "a", body: "New" } as Message };
    const merged = mergeEntries([newer, entry("y", 2)], [entry("a", 1), entry("z", 2), entry("n", 9)]);
    expect(merged.map(({ message }) => message.id)).toEqual(["n", "z", "y", "a"]);
    expect(merged[3]!.message.body).toBe("New");
  });

  it("drops what was taken off, deleted, or is out of reach", () => {
    expect(order(applyEventToLaterPage(page, event("later.updated", { messageId: "b", saved: false })))).toEqual(["c", "a"]);
    expect(order(applyEventToLaterPage(page, event("message.deleted", { message: { id: "a" } })))).toEqual(["c", "b"]);
    expect(
      order(applyEventToLaterPage(page, event("conversation.updated", { conversationId: "cnv_b", removed: true }))),
    ).toEqual(["c", "a"]);
  });

  it("shows an edit of a Message and of the root of its Thread", () => {
    const edited = applyEventToLaterPage(page, event("message.updated", { message: { id: "a", body: "Edited", deletedAt: null } }));
    expect(edited.entries[2]!.message.body).toBe("Edited");
    const root = applyEventToLaterPage(page, event("message.updated", { message: { id: "root", body: "New root", deletedAt: null } }));
    expect(root.entries[0]!.thread).toMatchObject({ rootExcerpt: "New root", rootDeleted: false });
    const gone = applyEventToLaterPage(page, event("message.deleted", { message: { id: "root", body: "", deletedAt: "x" } }));
    expect(gone.entries[0]!.thread).toMatchObject({ rootExcerpt: "", rootDeleted: true });
  });

  it("keeps the same page for events about something else, and asks for an entry that is new", () => {
    const added = event("later.updated", { messageId: "n", saved: true });
    for (const other of [
      added,
      event("message.updated", { message: { id: "x", body: "" } }),
      event("conversation.updated", { conversationId: "cnv_a", removed: false }),
    ]) {
      expect(applyEventToLaterPage(page, other)).toBe(page);
    }
    expect(announcesEntry(added)).toBe(true);
    expect(announcesEntry(event("later.updated", { messageId: "n", saved: false }))).toBe(false);
  });

  it("follows the IDs, and keeps the same set when nothing changes", () => {
    const ids: ReadonlySet<string> = new Set(["a"]);
    expect([...applyEventToLaterIds(ids, event("later.updated", { messageId: "b", saved: true }))]).toEqual(["a", "b"]);
    expect([...applyEventToLaterIds(ids, event("message.deleted", { message: { id: "a" } }))]).toEqual([]);
    expect(applyEventToLaterIds(ids, event("later.updated", { messageId: "a", saved: true }))).toBe(ids);
  });
});
