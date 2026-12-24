import { isBot } from "../shared/bots";
import { isWebhookAuthor } from "../shared/webhooks";

/**
 * What the viewing Member may do with one Message row. The hover action bar
 * and the context menu both read this, so a permission is decided in one
 * place. It never adds a rule: the server remains the authority (authors edit
 * and delete their own Messages; an Admin may also delete in public Channels;
 * only what others wrote can be unread, and a Reply only for who takes part;
 * anyone in the Channel may delete what a webhook or a bot posted).
 */
export interface MessageCapabilityInput {
  /** Author's User ID, or null for an optimistic local entry that is not sent yet. */
  authorId: string | null;
  deleted: boolean;
  /** A Poll can't be edited, because its votes would then mean something else. */
  isPoll: boolean;
  /** True for a root Message, which can host a Thread. */
  isRoot: boolean;
  /** The viewer takes part in the Thread of this Reply. */
  takesPartInThread: boolean;
  viewerId: string;
  /** Active Admin viewing a public Channel (may delete, never edit, others' Messages). */
  canModeratePublicChannel: boolean;
  /** Which operations the surrounding view wires up. */
  wired: {
    openThread: boolean;
    edit: boolean;
    delete: boolean;
    react: boolean;
    pin: boolean;
    createTask: boolean;
    markUnread: boolean;
  };
}

export interface MessageCapabilities {
  isAuthor: boolean;
  canReact: boolean;
  canReplyInThread: boolean;
  canPin: boolean;
  canCreateTask: boolean;
  canMarkUnread: boolean;
  canEdit: boolean;
  canDelete: boolean;
}

export function resolveMessageCapabilities(input: MessageCapabilityInput): MessageCapabilities {
  const sent = input.authorId !== null;
  const live = sent && !input.deleted;
  const isAuthor = sent && input.authorId === input.viewerId;
  const fromProgram = isWebhookAuthor(input.authorId ?? "") || isBot(input.authorId ?? "");
  return {
    isAuthor,
    canReact: live && input.wired.react,
    canReplyInThread: live && input.isRoot && input.wired.openThread,
    canPin: live && input.wired.pin,
    canCreateTask: live && input.wired.createTask,
    canMarkUnread:
      live && !isAuthor && (input.isRoot || input.takesPartInThread) && input.wired.markUnread,
    canEdit: live && isAuthor && !input.isPoll && input.wired.edit,
    canDelete:
      live &&
      (isAuthor || input.canModeratePublicChannel || fromProgram) &&
      input.wired.delete,
  };
}
