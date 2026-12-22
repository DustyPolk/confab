import { describe, expect, it } from "vitest";

import { withoutNewRevisions } from "../../src/web/whiteboard-revisions";

describe("withoutNewRevisions", () => {
  it("keeps the repaired order but not the revision that came with it", () => {
    const first = { id: "a", index: "a0", version: 3, versionNonce: 7, updated: 10 };
    const second = { id: "b", index: "a0", version: 4, versionNonce: 8, updated: 11 };

    const result = withoutNewRevisions([first, second], () => {
      Object.assign(second, { index: "a1", version: 5, versionNonce: 99, updated: 12 });
      return [first, second];
    });

    expect(result).toEqual([
      { id: "a", index: "a0", version: 3, versionNonce: 7, updated: 10 },
      { id: "b", index: "a1", version: 4, versionNonce: 8, updated: 11 },
    ]);
    expect(result[1]).toBe(second);
  });
});
