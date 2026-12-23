/**
 * What a Message alert says and which page it opens. The page's own alerts
 * (`src/web/browser-alerts.ts`) and Web Push (`src/worker/domain/push.ts`)
 * share it, so an alert reads the same whichever way it arrived.
 */
import type { ConversationKind, Message } from "./api";
import { markdownToText } from "./markdown";
import {
  HOME_PATH,
  buildConversationThreadPath,
  channelPath,
  dmConversationPath,
} from "./routes";
import { isBot } from "./bots";
import { isWebhookAuthor } from "./webhooks";

const MAX_ALERT_BODY_LENGTH = 140;

/** The parts of a Conversation an alert needs; a `ConversationSummary` fits. */
export interface AlertConversation {
  readonly id: string;
  readonly kind: ConversationKind;
  readonly channel: { readonly slug: string; readonly isGeneral: boolean } | null;
  /** In a group DM `counterpart` is null. */
  readonly dm: { readonly counterpart: unknown } | null;
}

/** Same tag for one Message everywhere, so a second alert for it replaces the first. */
export function messageAlertTag(messageId: string): string {
  return `confab:${messageId}`;
}

function truncateExcerpt(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_ALERT_BODY_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_ALERT_BODY_LENGTH - 1)}…`;
}

export function buildMessageTargetPath(conversation: AlertConversation, message: Message): string {
  const basePath =
    conversation.kind === "channel" && conversation.channel !== null
      ? conversation.channel.isGeneral
        ? HOME_PATH
        : channelPath(conversation.channel.slug)
      : dmConversationPath(conversation.id);
  if (message.rootMessageId !== null) {
    return buildConversationThreadPath(basePath, message.rootMessageId);
  }
  return basePath;
}

export function formatMessageAlert(
  conversation: AlertConversation,
  message: Message,
): { title: string; body: string } {
  const webhook = isWebhookAuthor(message.author.id);
  const fromProgram = webhook || isBot(message.author.id);
  const bodyText =
    message.body.trim().length > 0
      ? // Tools send many links, and their addresses would fill the alert.
        truncateExcerpt(fromProgram ? markdownToText(message.body) : message.body)
      : message.attachments.length === 1
        ? `Sent ${message.attachments[0]!.filename}`
        : message.attachments.length > 1
          ? `Sent ${message.attachments.length} attachments`
          : "New message";

  if (conversation.kind === "channel" && conversation.channel !== null) {
    const title =
      message.rootMessageId !== null
        ? `Reply in #${conversation.channel.slug}`
        : `#${conversation.channel.slug}`;
    const label = webhook ? " (webhook)" : fromProgram ? " (bot)" : "";
    return {
      title,
      body: `${message.author.displayName}${label}: ${bodyText}`,
    };
  }

  const isGroup = conversation.dm !== null && conversation.dm.counterpart === null;
  const senderName = `${message.author.displayName}${isGroup ? " (group)" : ""}`;
  const title = message.rootMessageId !== null ? `Reply from ${senderName}` : senderName;
  return {
    title,
    body: bodyText,
  };
}
