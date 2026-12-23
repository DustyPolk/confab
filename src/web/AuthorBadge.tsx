import { isBot } from "../shared/bots";
import { isWebhookAuthor } from "../shared/webhooks";
import { CustomStatusMark } from "./custom-status";

/**
 * What stands beside a name: that a webhook or a bot posted, so that nobody takes
 * it for a person, or a person's Custom status.
 */
export function AuthorBadge({ authorId }: { authorId: string }): React.JSX.Element | null {
  const label = isWebhookAuthor(authorId) ? "Webhook" : isBot(authorId) ? "Bot" : null;
  return label === null ? (
    <CustomStatusMark userId={authorId} />
  ) : (
    <span className="role-badge">{label}</span>
  );
}
