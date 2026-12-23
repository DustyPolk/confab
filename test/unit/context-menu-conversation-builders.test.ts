import { describe, expect, it, vi } from "vitest";

import { itemIds } from "../../src/web/context-menu/items";
import {
  buildChannelMenu,
  type ChannelMenuContext,
} from "../../src/web/context-menu/menus/channel";
import { buildDirectMessageMenu } from "../../src/web/context-menu/menus/dm";

function channelContext(overrides: Partial<ChannelMenuContext> = {}): ChannelMenuContext {
  const noop = vi.fn();
  return {
    isMember: true,
    isGeneral: false,
    isArchived: false,
    hasUnread: true,
    notificationPreference: "mentions",
    actions: {
      open: noop,
      markRead: noop,
      setNotificationPreference: noop,
      copyLink: noop,
      rename: noop,
      webhooks: noop,
      archive: noop,
      restore: noop,
      leave: noop,
    },
    ...overrides,
  };
}

describe("buildChannelMenu", () => {
  it("offers open, read, notifications, link, and leave for a joined Channel", () => {
    expect(itemIds(buildChannelMenu(channelContext()))).toEqual([
      "open",
      "mark-read",
      "notifications",
      "notifications>notify-all",
      "notifications>notify-mentions",
      "notifications>notify-muted",
      "copy-link",
      "rename",
      "webhooks",
      "archive",
      "leave",
    ]);
  });

  it("offers only Restore in place of Rename, Webhooks, and Archive once archived", () => {
    const ids = itemIds(buildChannelMenu(channelContext({ isArchived: true })));
    expect(ids).toContain("restore");
    expect(ids).toContain("leave");
    expect(ids).not.toContain("rename");
    expect(ids).not.toContain("webhooks");
    expect(ids).not.toContain("archive");
  });

  it("offers only Webhooks for #general, and nothing to someone who is not a member", () => {
    const settings = (context: Partial<ChannelMenuContext>) =>
      itemIds(buildChannelMenu(channelContext(context))).filter((id) =>
        ["rename", "webhooks", "archive", "restore"].includes(id),
      );
    expect(settings({ isGeneral: true })).toEqual(["webhooks"]);
    expect(settings({ isMember: false })).toEqual([]);
    expect(settings({ isMember: false, isArchived: true })).toEqual([]);
  });

  it("never offers Leave for #general", () => {
    const ids = itemIds(buildChannelMenu(channelContext({ isGeneral: true })));
    expect(ids).not.toContain("leave");
    expect(ids).toContain("open");
  });

  it("gives non-members nothing destructive", () => {
    expect(itemIds(buildChannelMenu(channelContext({ isMember: false })))).not.toContain("leave");
  });

  it("disables Mark as read when nothing is unread", () => {
    const read = buildChannelMenu(channelContext({ hasUnread: false })).find(
      (item) => item.kind === "action" && item.id === "mark-read",
    );
    expect(read).toMatchObject({ disabled: true });
  });

  it("checks the current Notification preference and styles Leave as danger", () => {
    const items = buildChannelMenu(channelContext({ notificationPreference: "muted" }));
    const submenu = items.find((item) => item.kind === "submenu");
    expect(submenu?.kind === "submenu" ? submenu.items : []).toMatchObject([
      { id: "notify-all", checked: false },
      { id: "notify-mentions", checked: false },
      { id: "notify-muted", checked: true },
    ]);
    expect(items.find((item) => item.kind === "action" && item.id === "leave")).toMatchObject({
      danger: true,
    });
  });

  it("calls through with the chosen Notification preference", () => {
    const setNotificationPreference = vi.fn();
    const context = channelContext();
    const items = buildChannelMenu({
      ...context,
      actions: { ...context.actions, setNotificationPreference },
    });
    const submenu = items.find((item) => item.kind === "submenu");
    const muted = submenu?.kind === "submenu" ? submenu.items.at(-1) : undefined;
    if (muted?.kind === "action") {
      muted.onSelect();
    }
    expect(setNotificationPreference).toHaveBeenCalledWith("muted");
  });
});

describe("buildDirectMessageMenu", () => {
  it("offers no leave or other destructive item for a DM", () => {
    const noop = vi.fn();
    const ids = itemIds(
      buildDirectMessageMenu({
        hasUnread: false,
        notificationPreference: "all",
        actions: {
          open: noop,
          markRead: noop,
          setNotificationPreference: noop,
          copyLink: noop,
        },
      }),
    );
    expect(ids).toEqual([
      "open",
      "mark-read",
      "notifications",
      "notifications>notify-all",
      "notifications>notify-mentions",
      "notifications>notify-muted",
      "copy-link",
    ]);
  });
});
