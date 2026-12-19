import { buildConversationMessagePath } from "../shared/routes";

export interface MessageLinkTarget {
  id: string;
  sequence: number;
  /** Root Message ID when this Message is a Reply. */
  rootMessageId: string | null;
  /** Root Message sequence for a Reply when known (anchors the timeline behind the Thread). */
  rootSequence?: number | null;
}

/**
 * Deep-link path to a Message inside its Conversation: `?message=<seq>` for a
 * root Message, or the root's sequence plus `?thread=` and `?reply=` for a Reply.
 */
export function messageJumpPath(conversationPath: string, message: MessageLinkTarget): string {
  if (message.rootMessageId !== null) {
    return buildConversationMessagePath(conversationPath, {
      sequence: message.rootSequence ?? message.sequence,
      threadRootId: message.rootMessageId,
      replyId: message.id,
    });
  }
  return buildConversationMessagePath(conversationPath, { sequence: message.sequence });
}
