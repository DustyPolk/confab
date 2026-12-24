import type { Attachment, Message } from "../../shared/api";
import type { LaterList } from "../later-list";
import type { TimelineEntry } from "../timeline-state";
import { reminderChoices } from "../reminder-times";
import { attachmentDownloadPath } from "../../shared/attachments";
import {
  resolveMessageCapabilities,
  type MessageCapabilityInput,
} from "../message-capabilities";
import { copyToClipboard } from "./menu-clipboard";
import { dispatchMessageCommand } from "./message-commands";
import { buildAttachmentMenu } from "./menus/attachment";
import { buildLinkMenu } from "./menus/link";
import { buildMemberMenu } from "./menus/member";
import { buildMessageMenu } from "./menus/message";
import type { ReminderMenuContext } from "./menus/reminder";
import type { ContextMenuItem } from "./types";

/** What a region of Message rows (timeline, Thread panel, Pins, Search, Mentions) knows about its rows. */
export interface MessageRegionDeps {
  viewerId: string;
  canModeratePublicChannel: boolean;
  /** Which row operations this region wires up; mirrors the props its rows receive. */
  wired: MessageCapabilityInput["wired"];
  /** Finds a loaded Message by ID; null for unknown or optimistic rows. */
  findMessage: (messageId: string) => Message | null;
  isPinned: (messageId: string) => boolean;
  /** SPA deep-link path to the Message, or null when the region cannot build one. */
  linkPath: (message: Message) => string | null;
  openThread?: (rootMessageId: string) => void;
  /** Opens a DM with a Member; absent outside the shell. */
  openDirectMessage?: (userId: string) => void;
  /** Makes a Task from a Message; only a Channel has them. */
  createTask?: (message: Message) => void;
  /** Makes a Message, and everything after it, unread again. */
  markUnread?: (message: Message) => void;
  /** Whether the viewer takes part in the Thread whose Replies this region shows. */
  takesPartInThread?: boolean;
  /** The viewer's Later list; absent outside the shell. */
  later?: Pick<LaterList, "isSaved" | "toggle" | "reminderOf" | "remind" | "pickReminder"> | null;
  /** Replaces the pin toggle where the row has no local state (the Pins panel). */
  togglePin?: (message: Message) => void;
  /** Navigates the SPA; adds "Jump to message" in lists that are not the timeline. */
  navigate?: (path: string) => void;
}

function absoluteUrl(path: string): string {
  return new URL(path, window.location.origin).toString();
}

function triggerDownload(attachment: Attachment): void {
  const anchor = document.createElement("a");
  anchor.href = attachmentDownloadPath(attachment.id);
  anchor.download = attachment.filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function menuForAttachment(target: Element, message: Message): ContextMenuItem[] | null {
  const element = target.closest<HTMLElement>("[data-attachment-id]");
  const attachment = message.attachments.find(
    (candidate) => candidate.id === element?.dataset.attachmentId,
  );
  if (element === null || attachment === undefined) {
    return null;
  }
  return buildAttachmentMenu({
    canOpenLightbox: element.querySelector('[data-preview-state="loaded"]') !== null,
    actions: {
      openLightbox: () => {
        dispatchMessageCommand(element, { type: "open-lightbox", attachmentId: attachment.id });
      },
      download: () => triggerDownload(attachment),
      copyLink: () => {
        void copyToClipboard(absoluteUrl(attachmentDownloadPath(attachment.id)));
      },
    },
  });
}

function menuForLink(link: HTMLAnchorElement): ContextMenuItem[] {
  const href = link.href;
  return buildLinkMenu({
    href,
    actions: {
      openInNewTab: () => {
        window.open(href, "_blank", "noopener,noreferrer");
      },
      copyAddress: () => {
        void copyToClipboard(href);
      },
    },
  });
}

function menuForMember(
  deps: MessageRegionDeps,
  member: { id: string; handle: string },
): ContextMenuItem[] {
  return buildMemberMenu({
    memberId: member.id,
    isSelf: member.id === deps.viewerId,
    canMessage: deps.openDirectMessage !== undefined,
    actions: {
      message: () => deps.openDirectMessage?.(member.id),
      copyHandle: () => {
        void copyToClipboard(`@${member.handle}`);
      },
    },
  });
}

/** What "Remind me" offers for one Message, counted from now. */
export function reminderMenuContext(
  later: Pick<LaterList, "reminderOf" | "remind" | "pickReminder">,
  messageId: string,
): ReminderMenuContext {
  return {
    reminder: later.reminderOf(messageId),
    choices: reminderChoices(new Date()),
    actions: {
      remind: (at) => later.remind(messageId, at),
      pickTime: () => later.pickReminder(messageId),
      removeReminder: () => later.remind(messageId, null),
    },
  };
}

function menuForMessage(
  deps: MessageRegionDeps,
  message: Message,
  row: HTMLElement,
): ContextMenuItem[] {
  const capabilities = resolveMessageCapabilities({
    authorId: message.author.id,
    deleted: message.deletedAt !== null,
    isPoll: message.poll !== undefined,
    isRoot: message.rootMessageId === null,
    takesPartInThread: deps.takesPartInThread ?? false,
    viewerId: deps.viewerId,
    canModeratePublicChannel: deps.canModeratePublicChannel,
    wired: deps.wired,
  });
  const linkPath = deps.linkPath(message);
  const navigate = deps.navigate;
  return buildMessageMenu({
    deleted: message.deletedAt !== null,
    hasText: message.body.length > 0,
    capabilities,
    isPinned: deps.isPinned(message.id),
    savedForLater: deps.later?.isSaved(message.id) ?? null,
    reminders: deps.later ? reminderMenuContext(deps.later, message.id) : null,
    reactedEmoji: new Set(
      message.reactions.filter((summary) => summary.reactedByMe).map((summary) => summary.emoji),
    ),
    canCopyLink: linkPath !== null,
    actions: {
      open:
        navigate !== undefined && linkPath !== null ? () => navigate(linkPath) : undefined,
      replyInThread: () => deps.openThread?.(message.id),
      react: (emoji) => dispatchMessageCommand(row, { type: "react", emoji }),
      moreReactions: () => dispatchMessageCommand(row, { type: "open-reaction-picker" }),
      copyText: () => {
        void copyToClipboard(message.body);
      },
      copyLink: () => {
        if (linkPath !== null) {
          void copyToClipboard(absoluteUrl(linkPath));
        }
      },
      togglePin: () => {
        if (deps.togglePin !== undefined) {
          deps.togglePin(message);
        } else {
          dispatchMessageCommand(row, { type: "toggle-pin" });
        }
      },
      toggleLater: () => deps.later?.toggle(message.id),
      createTask: () => deps.createTask?.(message),
      markUnread: () => deps.markUnread?.(message),
      edit: () => dispatchMessageCommand(row, { type: "edit" }),
      remove: () => dispatchMessageCommand(row, { type: "delete" }),
    },
  });
}

/**
 * Resolves the menu for whatever a gesture landed on inside a Message region.
 * The most specific target wins: Attachment, then link, then mention chip,
 * then author, then the Message itself. Tombstones and optimistic rows have no
 * menu, so the browser's own menu shows there.
 */
export function resolveMessageRegionMenu(
  target: Element,
  deps: MessageRegionDeps,
): ContextMenuItem[] | null {
  const row = target.closest<HTMLElement>("[data-message-id]");
  const messageId = row?.dataset.messageId;
  if (row === null || messageId === undefined || row.dataset.tombstone === "true") {
    return null;
  }
  const message = deps.findMessage(messageId);
  if (message === null || message.deletedAt !== null) {
    return null;
  }

  const attachmentItems = menuForAttachment(target, message);
  if (attachmentItems !== null) {
    return attachmentItems;
  }
  const link = target.closest<HTMLAnchorElement>("a.markdown-link");
  if (link !== null) {
    return menuForLink(link);
  }
  const chip = target.closest<HTMLElement>("[data-mention-user-id]");
  if (chip !== null) {
    const id = chip.dataset.mentionUserId;
    const handle = chip.dataset.mentionHandle;
    if (id !== undefined && handle !== undefined) {
      return menuForMember(deps, { id, handle });
    }
  }
  if (target.closest("[data-context-user-id]") !== null) {
    return menuForMember(deps, message.author);
  }
  const items = menuForMessage(deps, message, row);
  return items.length > 0 ? items : null;
}

/** Finds a sent (non-optimistic) Message by ID among timeline entries. */
export function findSentMessage(
  entries: readonly TimelineEntry[],
  messageId: string,
): Message | null {
  for (const entry of entries) {
    if (entry.kind === "sent" && entry.message.id === messageId) {
      return entry.message;
    }
  }
  return null;
}
