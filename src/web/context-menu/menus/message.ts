import type { MessageCapabilities } from "../../message-capabilities";
import { QUICK_REACTIONS } from "../../quick-reactions";
import { action, composeItems, SEPARATOR } from "../items";
import type { ContextMenuItem } from "../types";
import { buildReminderMenu, type ReminderMenuContext } from "./reminder";

export interface MessageMenuContext {
  /** Tombstones offer no Message actions at all. */
  deleted: boolean;
  hasText: boolean;
  /** What the viewer may do, from the same function the hover action bar uses. */
  capabilities: MessageCapabilities;
  isPinned: boolean;
  /** Whether the Message is on the viewer's Later list, or null where there is none. */
  savedForLater: boolean | null;
  /** What "Remind me" offers, or null where there is no Later list. */
  reminders: ReminderMenuContext | null;
  /** Emoji the viewer already reacted with; picking one again removes it. */
  reactedEmoji: ReadonlySet<string>;
  canCopyLink: boolean;
  actions: {
    /** Jump to the Message in its Conversation (search results, Mentions, Pins). */
    open?: () => void;
    replyInThread: () => void;
    react: (emoji: string) => void;
    moreReactions: () => void;
    copyText: () => void;
    copyLink: () => void;
    togglePin: () => void;
    toggleLater: () => void;
    createTask: () => void;
    markUnread: () => void;
    edit: () => void;
    remove: () => void;
  };
}

/** Context menu for one live Message row. */
export function buildMessageMenu(context: MessageMenuContext): ContextMenuItem[] {
  if (context.deleted) {
    return [];
  }
  const { capabilities, actions } = context;
  return composeItems([
    actions.open !== undefined && action("open-message", "Jump to message", actions.open, { icon: "expand" }),
    capabilities.canReplyInThread &&
      action("reply-in-thread", "Reply in thread", actions.replyInThread, { icon: "reply" }),
    capabilities.canReact && {
      kind: "submenu",
      id: "add-reaction",
      label: "Add reaction",
      icon: "smile-plus",
      items: composeItems([
        ...QUICK_REACTIONS.map(({ emoji, name }) =>
          action(
            `react-${emoji}`,
            context.reactedEmoji.has(emoji) ? `Remove ${emoji} ${name}` : `${emoji} ${name}`,
            () => actions.react(emoji),
          ),
        ),
        SEPARATOR,
        action("react-more", "More…", actions.moreReactions),
      ]),
    },
    SEPARATOR,
    context.hasText && action("copy-text", "Copy text", actions.copyText, { icon: "copy" }),
    context.canCopyLink && action("copy-link", "Copy link to message", actions.copyLink, { icon: "link" }),
    SEPARATOR,
    capabilities.canMarkUnread &&
      action("mark-unread", "Mark unread", actions.markUnread, { icon: "message" }),
    context.savedForLater !== null &&
      action(
        "later",
        context.savedForLater ? "Remove from Later" : "Save for later",
        actions.toggleLater,
        { icon: "bookmark" },
      ),
    context.reminders !== null && {
      kind: "submenu",
      id: "remind",
      label: context.reminders.reminder === null ? "Remind me" : "Change reminder",
      icon: "bell",
      items: buildReminderMenu(context.reminders),
    },
    capabilities.canPin &&
      action(
        context.isPinned ? "unpin" : "pin",
        context.isPinned ? "Unpin message" : "Pin message",
        actions.togglePin,
        { icon: "pin" },
      ),
    capabilities.canCreateTask &&
      action("create-task", "Create task", actions.createTask, { icon: "project" }),
    SEPARATOR,
    capabilities.canEdit && action("edit", "Edit message", actions.edit, { icon: "pencil" }),
    capabilities.canDelete &&
      action("delete", "Delete message", actions.remove, { icon: "trash", danger: true }),
  ]);
}
