import { isImportedPerson } from "../shared/slack-import";
import { isWebhookAuthor } from "../shared/webhooks";

/** Whether an author has a handle and a menu. Webhooks and people who are only in a Slack export don't. */
export const hasProfile = (authorId: string): boolean =>
  !isWebhookAuthor(authorId) && !isImportedPerson(authorId);
