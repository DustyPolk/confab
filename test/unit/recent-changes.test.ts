import { describe, expect, it } from "vitest";

import { createRecentChanges } from "../../src/worker/realtime/recent-changes";

/** Whether a first WebSocket may have missed something since the answer that opened Confab. */

const nowhere = (): boolean => false;

function setup(maxRemembered?: number) {
  let time = 1_000;
  const changes = createRecentChanges({ now: () => time, maxRemembered });
  return { changes, at: (next: number) => void (time = next) };
}

describe("recent changes", () => {
  it("reports what was announced to the Member, to the Workspace, and in their Conversations", () => {
    const { changes, at } = setup();
    const mark = changes.mark();
    const alice = (): boolean => changes.mayHaveChanged(mark, "alice", (id) => id === "hers");
    at(1_001);
    expect(alice()).toBe(false);
    changes.record({ kind: "users", userIds: ["bob"] });
    changes.record({ kind: "conversation", conversationId: "private" });
    expect(alice()).toBe(false);
    changes.record({ kind: "conversation", conversationId: "hers" });
    expect(alice()).toBe(true);
    expect(changes.mayHaveChanged(mark, "bob", nowhere)).toBe(true);
    expect(changes.mayHaveChanged(mark, "carol", nowhere)).toBe(false);
    changes.record({ kind: "workspace" });
    expect(changes.mayHaveChanged(mark, "carol", nowhere)).toBe(true);
  });

  it("forgets nothing that happened at the time of the mark, and ignores what came before", () => {
    const { changes, at } = setup();
    changes.record({ kind: "users", userIds: ["alice"] });
    at(1_001);
    const mark = changes.mark();
    expect(changes.mayHaveChanged(mark, "alice", nowhere)).toBe(false);
    changes.record({ kind: "users", userIds: ["alice"] });
    expect(changes.mayHaveChanged(mark, "alice", nowhere)).toBe(true);
  });

  it("still sees a change when the system clock goes back", () => {
    const { changes, at } = setup();
    const mark = changes.mark();
    at(10);
    changes.record({ kind: "users", userIds: ["alice"] });
    expect(changes.mayHaveChanged(mark, "alice", nowhere)).toBe(true);
  });

  it("assumes a change for a mark it can't judge", () => {
    const { changes, at } = setup(2);
    const mark = changes.mark();
    for (const unknown of ["", "x", mark.split(".")[0]!, `${mark}x`, setup().changes.mark()]) {
      expect(changes.mayHaveChanged(unknown, "alice", nowhere)).toBe(true);
    }
    at(1_001);
    changes.record({ kind: "users", userIds: ["b", "c"] });
    expect(changes.mayHaveChanged(mark, "alice", nowhere)).toBe(false);
    at(1_002);
    const later = changes.mark();
    changes.record({ kind: "users", userIds: ["d"] });
    expect(changes.mayHaveChanged(mark, "alice", nowhere)).toBe(true);
    expect(changes.mayHaveChanged(later, "alice", nowhere)).toBe(false);
  });
});
