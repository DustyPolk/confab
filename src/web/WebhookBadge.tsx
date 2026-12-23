import { isWebhookAuthor } from "../shared/webhooks";

/** Tells a webhook's Message from a person's, since a webhook can have any name. */
export function WebhookBadge({ authorId }: { authorId: string }): React.JSX.Element | null {
  return isWebhookAuthor(authorId) ? <span className="role-badge">Webhook</span> : null;
}
