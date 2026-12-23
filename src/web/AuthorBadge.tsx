import { isBot } from "../shared/bots";
import { isWebhookAuthor } from "../shared/webhooks";

/** Tells what a webhook or a bot posted apart from what a person wrote. */
export function AuthorBadge({ authorId }: { authorId: string }): React.JSX.Element | null {
  const label = isWebhookAuthor(authorId) ? "Webhook" : isBot(authorId) ? "Bot" : null;
  return label === null ? null : <span className="role-badge">{label}</span>;
}
