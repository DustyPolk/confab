/** Turns what a tool sent to a webhook's address into the text of one Message. */
import { asText, type Json } from "./markdown";
import { readGitHubEvent } from "./github";
import { readSlackPayload } from "./slack";

export type WebhookMessage =
  /** `deliveryId` is the same when the tool sends the same thing again. */
  | { kind: "message"; text: string; deliveryId: string | null }
  /** Nothing to show, and no mistake of the tool's. */
  | { kind: "ignored" }
  | { kind: "invalid" };

export function readWebhookMessage(headers: Headers, payload: Json): WebhookMessage {
  const event = headers.get("x-github-event");
  if (event !== null) {
    const text = readGitHubEvent(event, payload);
    const delivery = asText(headers.get("x-github-delivery"));
    return text === null
      ? { kind: "ignored" }
      : {
          kind: "message",
          text,
          deliveryId: /^[\w-]{1,100}$/.test(delivery) ? `github:${delivery}` : null,
        };
  }
  const text = readSlackPayload(payload);
  return text === null ? { kind: "invalid" } : { kind: "message", text, deliveryId: null };
}
