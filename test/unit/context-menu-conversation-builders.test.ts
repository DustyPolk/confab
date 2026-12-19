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
    hasUnread: true,
    notificationPreference: "mentions",
    actions: {
      open: noop,
      markRead: noop,
      setNotificationPreference: noop,
      copyLink: noop,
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
      "leave",
    ]);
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
