import { describe, expect, it } from "vitest";

import type { ChannelSummary } from "../../src/shared/api";
import { findChannelBySlug } from "../../src/shared/channels";
import { withChannelSlug } from "../../src/shared/routes";
import { nextOpenChannel } from "../../src/web/open-channel";

function channel(id: string, slug: string, before: Record<string, string> = {}): ChannelSummary {
  return {
    id,
    slug,
    visibility: "public",
    isGeneral: false,
    joined: true,
    topic: null,
    archivedAt: null,
    previousSlugs: Object.entries(before).map(([previous, until]) => ({ slug: previous, until })),
  };
}

const EARLIER = "2026-01-01T00:00:00.000Z";
const LATER = "2026-02-01T00:00:00.000Z";

describe("findChannelBySlug", () => {
  it("prefers the Channel that has the name now, then the last one that had it", () => {
    const old = channel("a", "a", { plans: EARLIER });
    const newer = channel("b", "b", { plans: LATER, other: EARLIER });
    const now = channel("c", "plans");
    expect(findChannelBySlug([old, newer, now], "plans")).toBe(now);
    expect(findChannelBySlug([old, newer], "plans")).toBe(newer);
    expect(findChannelBySlug([newer, old], "plans")).toBe(newer);
    expect(findChannelBySlug([old, newer, now], "nothing")).toBeNull();
  });
});

describe("withChannelSlug", () => {
  it("changes only the name, on every page of a Channel", () => {
    expect(withChannelSlug("/channels/old", "new")).toBe("/channels/new");
    expect(withChannelSlug("/channels/old/projects/prj_1/board", "new")).toBe(
      "/channels/new/projects/prj_1/board",
    );
    expect(withChannelSlug("/channels/notes/notes/not_1", "new")).toBe("/channels/new/notes/not_1");
  });
});

describe("nextOpenChannel", () => {
  it("stays with the open Channel while it is renamed, even when another takes the name", () => {
    const open = nextOpenChannel(null, "plans", [channel("a", "plans")], true);
    expect(open).toEqual({ slug: "plans", id: "a", confirmed: true });
    const renamed = [channel("a", "ideas"), channel("b", "plans")];
    expect(nextOpenChannel(open, "plans", renamed, true)).toEqual(open);
    // The address follows, and later leads to the other one.
    const followed = nextOpenChannel(open, "ideas", renamed, true);
    expect(followed).toEqual({ slug: "ideas", id: "a", confirmed: true });
    expect(nextOpenChannel(followed, "plans", renamed, true)).toEqual({ slug: "plans", id: "b", confirmed: true });
  });

  it("follows an old name only once the list is up to date", () => {
    const saved = [channel("a", "ideas", { plans: EARLIER })];
    expect(nextOpenChannel(null, "plans", saved, false)).toBeNull();
    expect(nextOpenChannel(null, "ideas", saved, false)).toEqual({ slug: "ideas", id: "a", confirmed: false });
    expect(nextOpenChannel(null, "plans", saved, true)).toEqual({ slug: "plans", id: "a", confirmed: true });
  });

  it("looks a name from a saved list up again once the server answers", () => {
    const open = nextOpenChannel(null, "plans", [channel("a", "plans")], false);
    expect(open).toEqual({ slug: "plans", id: "a", confirmed: false });
    expect(nextOpenChannel(open, "plans", [channel("a", "plans")], false)).toBe(open);
    const renamed = channel("a", "ideas", { plans: EARLIER });
    expect(nextOpenChannel(open, "plans", [renamed], true)?.id).toBe("a");
    expect(nextOpenChannel(open, "plans", [renamed, channel("b", "plans")], true)?.id).toBe("b");
  });

  it("shows nothing for a Channel that the Member left, or for another page", () => {
    const open = { slug: "plans", id: "a", confirmed: true };
    expect(nextOpenChannel(open, "plans", [], true)).toBeNull();
    expect(nextOpenChannel(open, null, [channel("a", "plans")], true)).toBeNull();
  });
});
