import { isBot } from "../shared/bots";
import { isImportedMessage } from "../shared/slack-import";
import { isWebhookAuthor } from "../shared/webhooks";
import { CustomStatusMark } from "./custom-status";

/**
 * What stands beside a name: that a webhook or a bot posted, so that nobody takes
 * it for a person, or a person's Custom status. A Message from a Slack import says
 * so, because an Admin brought it and Confab can't know who wrote it.
 */
export function AuthorBadge({
  authorId,
  messageId,
}: {
  authorId: string;
  messageId?: string;
}): React.JSX.Element | null {
  const label =
    messageId !== undefined && isImportedMessage(messageId)
      ? "From Slack"
      : isWebhookAuthor(authorId)
        ? "Webhook"
        : isBot(authorId)
          ? "Bot"
          : null;
  return label === null ? (
    <CustomStatusMark userId={authorId} />
  ) : (
    <span className="role-badge">{label}</span>
  );
}
