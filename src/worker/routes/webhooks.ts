/**
 * Incoming webhook routes: managing a Channel's webhooks, and the address that tools post to.
 */
import {
  MAX_WEBHOOKS_PER_CHANNEL,
  MAX_WEBHOOK_BODY_BYTES,
  WEBHOOK_ID_PREFIX,
  validateWebhookInput,
  type DeleteWebhookResponse,
  type Webhook,
  type WebhookAddressResponse,
  type WebhookListResponse,
} from "../../shared/webhooks";
import { resolveClientIpKey, resolveWebhookAddress } from "../config";
import type { CreateWebhookResult, ListWebhooksResult } from "../domain/webhooks";
import type { Env } from "../env";
import {
  activeMembershipRequiredResponse,
  applyBaselineSecurityHeaders,
  channelArchivedResponse,
  channelMemberRequiredResponse,
  channelNotFoundResponse,
  errorResponse,
  getWorkspace,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
  type ApiPublicContext,
} from "../http";
import { pushNewMessage } from "../push";
import { readWebhookMessage } from "../webhook-formats";
import { generateId, generateWebhookToken, hashWebhookToken } from "../security/tokens";

type ChannelParams = ApiAuthContext<{ readonly channelId: string }>;
type WebhookParams = ApiAuthContext<{ readonly webhookId: string }>;

const webhookNotFoundResponse = (): Response =>
  errorResponse(404, "webhook_not_found", "Webhook not found.");

type Failure = Exclude<CreateWebhookResult | ListWebhooksResult, { status: "ok" }>;

function refusal(failure: Failure, notFound: () => Response): Response {
  switch (failure.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "not_found":
      return notFound();
    case "member_required":
      return channelMemberRequiredResponse();
    case "archived":
      return channelArchivedResponse();
    case "limit_reached":
      return errorResponse(
        422,
        "webhook_limit_reached",
        `A Channel can have at most ${MAX_WEBHOOKS_PER_CHANNEL} webhooks.`,
      );
    case "rate_limited":
      return rateLimitedResponse(
        failure.retryAfterSeconds,
        "Too many webhook changes. Try again shortly.",
      );
  }
}

function addressResponse(env: Env, webhook: Webhook, token: string, status: number): Response {
  const address = resolveWebhookAddress(env, token);
  if (address === null) {
    throw new Error("APP_URL is not usable, although the request passed the Origin check.");
  }
  const body: WebhookAddressResponse = { webhook, address };
  return jsonResponse(body, { status });
}

/** GET /api/channels/:channelId/webhooks */
export async function handleWebhooksList({
  auth,
  workspace,
  params,
}: ChannelParams): Promise<Response> {
  const result = await workspace.listWebhooks({
    actingUserId: auth.identity.user.id,
    conversationId: params.channelId,
  });
  if (result.status !== "ok") {
    return refusal(result, channelNotFoundResponse);
  }
  const body: WebhookListResponse = { webhooks: result.webhooks };
  return jsonResponse(body);
}

/** POST /api/channels/:channelId/webhooks */
export async function handleWebhookCreate({
  request,
  env,
  auth,
  workspace,
  params,
}: ChannelParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const name = validateWebhookInput(body.value);
  if (!name.ok) {
    return validationErrorResponse(name.fields);
  }
  const token = generateWebhookToken();
  const result = await workspace.createWebhook({
    actingUserId: auth.identity.user.id,
    conversationId: params.channelId,
    id: generateId(WEBHOOK_ID_PREFIX),
    name: name.value,
    tokenHash: await hashWebhookToken(token),
  });
  return result.status === "ok"
    ? addressResponse(env, result.webhook, token, 201)
    : refusal(result, channelNotFoundResponse);
}

/** POST /api/webhooks/:webhookId/address */
export async function handleWebhookAddressReplace({
  env,
  auth,
  workspace,
  params,
}: WebhookParams): Promise<Response> {
  const token = generateWebhookToken();
  const result = await workspace.replaceWebhookAddress({
    actingUserId: auth.identity.user.id,
    id: params.webhookId,
    tokenHash: await hashWebhookToken(token),
  });
  return result.status === "ok"
    ? addressResponse(env, result.webhook, token, 200)
    : refusal(result, webhookNotFoundResponse);
}

/** DELETE /api/webhooks/:webhookId */
export async function handleWebhookDelete({
  auth,
  workspace,
  params,
}: WebhookParams): Promise<Response> {
  const result = await workspace.deleteWebhook({
    actingUserId: auth.identity.user.id,
    id: params.webhookId,
  });
  if (result.status !== "ok") {
    return refusal(result, webhookNotFoundResponse);
  }
  const body: DeleteWebhookResponse = { webhookId: result.webhook.id };
  return jsonResponse(body);
}

/**
 * POST /api/hooks/:token — what tools send to. The token in the path is the whole permission, so
 * this reads no cookie, and the route table skips the Origin check for it (rules S6 and S8).
 */
export async function handleWebhookPost({
  request,
  env,
  ctx,
  params,
}: ApiPublicContext<{ readonly token: string }>): Promise<Response> {
  const workspace = getWorkspace(ctx);
  const tokenHash = await hashWebhookToken(params.token);
  const admitted = await workspace.admitWebhookPost({
    tokenHash,
    clientIp: resolveClientIpKey(request, env),
  });
  switch (admitted.status) {
    case "ok":
      break;
    case "rate_limited":
      return rateLimitedResponse(
        admitted.retryAfterSeconds,
        "Too many messages. Try again shortly.",
      );
    case "archived":
      return channelArchivedResponse();
    case "not_found":
      return webhookNotFoundResponse();
  }
  const body = await readJsonObject(request, MAX_WEBHOOK_BODY_BYTES, { allowForm: true });
  if (!body.ok) {
    return body.response;
  }
  const message = readWebhookMessage(request.headers, body.value);
  if (message.kind === "ignored") {
    return okResponse();
  }
  if (message.kind === "invalid") {
    return validationErrorResponse(
      { text: "Send the message as text." },
      'Send JSON with the message in "text".',
    );
  }
  const result = await workspace.postWebhookMessage({
    tokenHash,
    messageId: generateId("msg"),
    body: message.text,
    deliveryId: message.deliveryId,
  });
  switch (result.status) {
    case "archived":
      return channelArchivedResponse();
    case "not_found":
      return webhookNotFoundResponse();
    case "created":
      pushNewMessage({ env, ctx, workspace }, result.message.id);
      return okResponse();
    case "duplicate":
      return okResponse();
  }
}

/** The plain "ok" is what Alertmanager and Grafana take as success. */
function okResponse(): Response {
  const headers = new Headers({
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  applyBaselineSecurityHeaders(headers);
  return new Response("ok", { headers });
}
