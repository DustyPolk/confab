import { describe, expect, it, vi } from "vitest";

import { itemIds } from "../../src/web/context-menu/items";
import { buildAttachmentMenu } from "../../src/web/context-menu/menus/attachment";
import { buildLinkMenu } from "../../src/web/context-menu/menus/link";
import {
  buildMessageMenu,
  type MessageMenuContext,
} from "../../src/web/context-menu/menus/message";
import {
  resolveMessageCapabilities,
  type MessageCapabilityInput,
} from "../../src/web/message-capabilities";

const choices = [{ id: "remind-1h", label: "In 1 hour", at: new Date(0) }];
const wired = { openThread: true, edit: true, delete: true, react: true, pin: true, createTask: true, markUnread: true };

function capabilityInput(overrides: Partial<MessageCapabilityInput> = {}): MessageCapabilityInput {
  return {
    authorId: "usr_author",
    deleted: false,
    isPoll: false,
    isRoot: true,
    takesPartInThread: false,
    viewerId: "usr_author",
    canModeratePublicChannel: false,
    wired,
    ...overrides,
  };
}

function messageContext(
  input: Partial<MessageCapabilityInput> = {},
  overrides: Partial<Omit<MessageMenuContext, "capabilities">> = {},
): MessageMenuContext {
  const noop = vi.fn();
  return {
    deleted: input.deleted ?? false,
    hasText: true,
    capabilities: resolveMessageCapabilities(capabilityInput(input)),
    isPinned: false,
    savedForLater: false,
    reminders: { reminder: null, choices, actions: { remind: noop, pickTime: noop, removeReminder: noop } },
    reactedEmoji: new Set(),
    canCopyLink: true,
    actions: {
      replyInThread: noop,
      react: noop,
      moreReactions: noop,
      copyText: noop,
      copyLink: noop,
      togglePin: noop,
      toggleLater: noop,
      createTask: noop,
      markUnread: noop,
      edit: noop,
      remove: noop,
    },
    ...overrides,
  };
}

const AUTHOR_FULL_MENU = [
  "reply-in-thread",
  "add-reaction",
  "add-reaction>react-👍",
  "add-reaction>react-👀",
  "add-reaction>react-✅",
  "add-reaction>react-more",
  "copy-text",
  "copy-link",
  "later",
  "remind",
  "remind>remind-1h",
  "remind>remind-custom",
  "pin",
  "create-task",
  "edit",
  "delete",
];

describe("resolveMessageCapabilities", () => {
  it("lets authors edit and delete, and Admins delete (never edit) others' Messages in public Channels", () => {
    const author = resolveMessageCapabilities(capabilityInput());
    expect(author).toMatchObject({ isAuthor: true, canEdit: true, canDelete: true });

    const moderator = resolveMessageCapabilities(
      capabilityInput({ viewerId: "usr_admin", canModeratePublicChannel: true }),
    );
    expect(moderator).toMatchObject({ isAuthor: false, canEdit: false, canDelete: true });

    const other = resolveMessageCapabilities(capabilityInput({ viewerId: "usr_other" }));
    expect(other).toMatchObject({ canEdit: false, canDelete: false, canReact: true });
  });

  it("lets anyone delete, but not edit, what a bot posted", () => {
    const bot = capabilityInput({ authorId: "bot_deploys", viewerId: "usr_other" });
    expect(resolveMessageCapabilities(bot)).toMatchObject({ canEdit: false, canDelete: true });
    expect(resolveMessageCapabilities({ ...bot, deleted: true }).canDelete).toBe(false);
  });

  it("lets anyone delete, but not edit, what a webhook posted", () => {
    const webhook = capabilityInput({ authorId: "whk_backups", viewerId: "usr_other" });
    expect(resolveMessageCapabilities(webhook)).toMatchObject({ canEdit: false, canDelete: true });
    expect(resolveMessageCapabilities({ ...webhook, deleted: true }).canDelete).toBe(false);
  });

  it("grants nothing on a Tombstone or an unsent local entry", () => {
    const none = {
      isAuthor: false,
      canReact: false,
      canReplyInThread: false,
      canPin: false,
      canCreateTask: false,
      canMarkUnread: false,
      canEdit: false,
      canDelete: false,
    };
    expect(resolveMessageCapabilities(capabilityInput({ deleted: true }))).toMatchObject({
      canReact: false,
      canPin: false,
      canEdit: false,
      canDelete: false,
      canReplyInThread: false,
    });
    expect(resolveMessageCapabilities(capabilityInput({ authorId: null }))).toEqual(none);
  });

  it("offers Reply in thread only for root Messages in a view that opens Threads", () => {
    expect(resolveMessageCapabilities(capabilityInput({ isRoot: false })).canReplyInThread).toBe(false);
    expect(
      resolveMessageCapabilities(capabilityInput({ wired: { ...wired, openThread: false } }))
        .canReplyInThread,
    ).toBe(false);
  });

  it("offers a Task from any live Message, Replies and bots included, where the view can make one", () => {
    const reply = capabilityInput({ isRoot: false, authorId: "bot_deploys", viewerId: "usr_other" });
    expect(resolveMessageCapabilities(reply).canCreateTask).toBe(true);
    expect(resolveMessageCapabilities({ ...reply, deleted: true }).canCreateTask).toBe(false);
    expect(
      resolveMessageCapabilities({ ...reply, wired: { ...wired, createTask: false } }).canCreateTask,
    ).toBe(false);
  });

  it("offers Mark unread where the server allows it: what others wrote, and Replies only to participants", () => {
    const can = (overrides: Partial<MessageCapabilityInput>) =>
      resolveMessageCapabilities(capabilityInput({ viewerId: "usr_other", ...overrides })).canMarkUnread;
    expect(can({})).toBe(true);
    expect(can({ authorId: "whk_backups" })).toBe(true);
    expect(can({ authorId: "bot_deploys" })).toBe(true);
    expect(can({ viewerId: "usr_author" })).toBe(false);
    expect(can({ deleted: true })).toBe(false);
    expect(can({ isRoot: false })).toBe(false);
    expect(can({ isRoot: false, takesPartInThread: true })).toBe(true);
    expect(can({ wired: { ...wired, markUnread: false } })).toBe(false);
  });
});

describe("buildMessageMenu", () => {
  it("offers the full set to the author of a root Message", () => {
    expect(itemIds(buildMessageMenu(messageContext()))).toEqual(AUTHOR_FULL_MENU);
  });

  it("gives non-authors no Edit or Delete", () => {
    const ids = itemIds(buildMessageMenu(messageContext({ viewerId: "usr_other" })));
    expect(ids).not.toContain("edit");
    expect(ids).not.toContain("delete");
    expect(ids).toContain("reply-in-thread");
  });

  it("gives a public-Channel Admin Delete but not Edit on someone else's Message", () => {
    const ids = itemIds(
      buildMessageMenu(messageContext({ viewerId: "usr_admin", canModeratePublicChannel: true })),
    );
    expect(ids).toContain("delete");
    expect(ids).not.toContain("edit");
  });

  it("offers nothing on a Tombstone", () => {
    expect(buildMessageMenu(messageContext({ deleted: true }))).toEqual([]);
  });

  it("switches Pin to Unpin for a pinned Message", () => {
    const ids = itemIds(buildMessageMenu(messageContext({}, { isPinned: true })));
    expect(ids).toContain("unpin");
    expect(ids).not.toContain("pin");
  });

  it("marks the Delete item as danger and labels an already-used Reaction as a removal", () => {
    const items = buildMessageMenu(messageContext({}, { reactedEmoji: new Set(["👍"]) }));
    const remove = items.find((item) => item.kind === "action" && item.id === "delete");
    expect(remove).toMatchObject({ danger: true });
    const reactions = items.find((item) => item.kind === "submenu");
    expect(reactions?.kind === "submenu" ? reactions.items[0] : null).toMatchObject({
      label: "Remove 👍 Thumbs up",
    });
  });

  it("omits Reply in thread for Replies and Copy link when no path is known", () => {
    const ids = itemIds(buildMessageMenu(messageContext({ isRoot: false }, { canCopyLink: false })));
    expect(ids).not.toContain("reply-in-thread");
    expect(ids).not.toContain("copy-link");
  });

  it("offers only Unpin, copy, and jump actions on a pinned-list row", () => {
    const ids = itemIds(
      buildMessageMenu(
        messageContext(
          {
            viewerId: "usr_other",
            wired: { openThread: false, edit: false, delete: false, react: false, pin: true, createTask: false, markUnread: false },
          },
          {
            isPinned: true,
            actions: { ...messageContext().actions, open: vi.fn() },
          },
        ),
      ),
    );
    expect(ids).toEqual(["open-message", "copy-text", "copy-link", "later", "remind", "remind>remind-1h", "remind>remind-custom", "unpin"]);
  });

  it("offers to change or remove a Reminder that is set, and none without a Later list", () => {
    const { reminders } = messageContext();
    const reminder = { at: "2026-12-24T09:00:00.000Z", due: false };
    const items = buildMessageMenu(
      messageContext({}, { savedForLater: true, reminders: { ...reminders!, reminder } }),
    );
    expect(items.find((item) => item.kind === "submenu" && item.id === "remind")).toMatchObject({ label: "Change reminder" });
    expect(itemIds(items)).toContain("remind>remind-never");
    expect(itemIds(buildMessageMenu(messageContext({}, { savedForLater: null, reminders: null }))).join()).not.toMatch(/later|remind/);
  });

  it("starts with no separators and never doubles them", () => {
    const items = buildMessageMenu(messageContext({ viewerId: "usr_other" }));
    expect(items[0]?.kind).not.toBe("separator");
    expect(items[items.length - 1]?.kind).not.toBe("separator");
    items.forEach((item, index) => {
      if (item.kind === "separator") {
        expect(items[index - 1]?.kind).not.toBe("separator");
      }
    });
  });
});

describe("buildLinkMenu and buildAttachmentMenu", () => {
  const noop = vi.fn();

  it("gives links open and copy only", () => {
    expect(
      itemIds(
        buildLinkMenu({ href: "https://example.test", actions: { openInNewTab: noop, copyAddress: noop } }),
      ),
    ).toEqual(["open-link", "copy-link-address"]);
  });

  it("offers Open only for a loaded inline image", () => {
    const actions = { openLightbox: noop, download: noop, copyLink: noop };
    expect(itemIds(buildAttachmentMenu({ canOpenLightbox: true, actions }))).toEqual([
      "open-attachment",
      "download-attachment",
      "copy-attachment-link",
    ]);
    expect(itemIds(buildAttachmentMenu({ canOpenLightbox: false, actions }))).toEqual([
      "download-attachment",
      "copy-attachment-link",
    ]);
  });
});
