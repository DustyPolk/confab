/** Incoming webhooks: secret addresses that let something outside Confab post into one Channel. */
import type { MessageAuthor } from "./api";

export const WEBHOOK_NAME_MAX_LENGTH = 80;
export const MAX_WEBHOOKS_PER_CHANNEL = 10;
/** Largest request a webhook takes. Tools send much more than Confab shows. */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/** IDs of webhooks start with this, and IDs of people never do. */
export const WEBHOOK_ID_PREFIX = "whk";

/** Whether a Message was posted by a webhook, also one that was deleted since. */
export function isWebhookAuthor(authorId: string): boolean {
  return authorId.startsWith(`${WEBHOOK_ID_PREFIX}_`);
}

export interface Webhook {
  /** Also the author ID of its Messages. */
  id: string;
  conversationId: string;
  name: string;
  /** Who made its current address. */
  createdBy: MessageAuthor;
  createdAt: string;
  /** Its address does nothing, because whoever made it is no longer in the Channel. */
  stopped: boolean;
}

export interface WebhookListResponse {
  webhooks: Webhook[];
}

/** The only answer that holds the address. Confab stores no more than its hash. */
export interface WebhookAddressResponse {
  webhook: Webhook;
  address: string;
}

export interface DeleteWebhookResponse {
  webhookId: string;
}

export type WebhookInputResult =
  | { ok: true; value: string }
  | { ok: false; fields: Record<string, string> };

/** Validates `{ name }` for a new webhook. */
export function validateWebhookInput(raw: Record<string, unknown>): WebhookInputResult {
  const fields: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (key !== "name") {
      fields[key] = "Unsupported field.";
    }
  }
  const name = typeof raw.name === "string" ? raw.name.replace(/\s+/gu, " ").trim() : "";
  const length = Array.from(name).length;
  if (length === 0) {
    fields.name = "Enter a name.";
  } else if (length > WEBHOOK_NAME_MAX_LENGTH) {
    fields.name = `Use at most ${WEBHOOK_NAME_MAX_LENGTH} characters.`;
  } else if (/\p{Cc}/u.test(name)) {
    fields.name = "The name must not contain control characters.";
  }
  return Object.keys(fields).length > 0 ? { ok: false, fields } : { ok: true, value: name };
}
