/** HTTP client for managing a Channel's incoming webhooks. */
import type {
  DeleteWebhookResponse,
  WebhookAddressResponse,
  WebhookListResponse,
} from "../shared/webhooks";
import { requestJson } from "./api";

const webhooksPath = (channelId: string): string =>
  `/api/channels/${encodeURIComponent(channelId)}/webhooks`;
const webhookPath = (webhookId: string): string =>
  `/api/webhooks/${encodeURIComponent(webhookId)}`;

export function fetchWebhooks(channelId: string): Promise<WebhookListResponse> {
  return requestJson(webhooksPath(channelId), { method: "GET" });
}

export function createWebhook(channelId: string, name: string): Promise<WebhookAddressResponse> {
  return requestJson(webhooksPath(channelId), { method: "POST", body: JSON.stringify({ name }) });
}

export function replaceWebhookAddress(webhookId: string): Promise<WebhookAddressResponse> {
  return requestJson(`${webhookPath(webhookId)}/address`, { method: "POST" });
}

export function deleteWebhook(webhookId: string): Promise<DeleteWebhookResponse> {
  return requestJson(webhookPath(webhookId), { method: "DELETE" });
}
