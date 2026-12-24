import { describe, expect, it } from "vitest";

import type { ConversationSummary } from "../../src/shared/api";
import { sidebarSections } from "../../src/web/sidebar-sections";

const conversation = (
  id: string,
  kind: "channel" | "dm",
  favoritedAt: string | null = null,
  archivedAt: string | null = null,
) => ({ id, kind, favoritedAt, channel: kind === "channel" ? { archivedAt } : null }) as ConversationSummary;

describe("sidebarSections", () => {
  it("shows each Conversation once: Favorites as they were added, the others in their order", () => {
    const { favorites, channels, directMessages } = sidebarSections([
      conversation("general", "channel"),
      conversation("late", "channel", "2026-12-24T12:00:00.000Z"),
      conversation("closed", "channel", "2026-12-24T09:00:00.000Z", "2026-12-24T13:00:00.000Z"),
      conversation("plans", "channel"),
      conversation("bob", "dm"),
      conversation("early", "dm", "2026-12-24T10:00:00.000Z"),
    ]);
    const ids = (list: ConversationSummary[]) => list.map(({ id }) => id);
    expect(ids(favorites)).toEqual(["early", "late"]);
    expect(ids(channels)).toEqual(["general", "plans"]);
    expect(ids(directMessages)).toEqual(["bob"]);
  });
});
