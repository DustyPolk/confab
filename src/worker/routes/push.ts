/**
 * Web Push routes: the server's public key, this device's subscription, and a
 * test notification.
 */
import {
  validatePushSubscriptionInput,
  type PushConfigResponse,
  type PushPayload,
  type PushSubscriptionResponse,
  type PushTestResponse,
} from "../../shared/push";
import {
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { logPushDelivery } from "../logging";
import { isPushEnabled } from "../push";
import { isAllowedPushEndpoint } from "../push/endpoint";
import { deliverPush } from "../push/send";

const TEST_PAYLOAD: PushPayload = {
  title: "Confab",
  body: "Notifications work on this device.",
  tag: "confab:test",
  path: "/",
};

function pushNotConfiguredResponse(): Response {
  return errorResponse(
    409,
    "push_not_configured",
    "Push notifications are not turned on for this server.",
  );
}

function subscriptionRateLimitedResponse(retryAfterSeconds: number): Response {
  return rateLimitedResponse(
    retryAfterSeconds,
    "Too many push notification changes. Try again shortly.",
  );
}

/** GET /api/push — whether push is on, and the key a browser subscribes with. */
export async function handlePushConfigGet({ env, workspace }: ApiAuthContext): Promise<Response> {
  const body: PushConfigResponse = isPushEnabled(env)
    ? { enabled: true, publicKey: await workspace.pushPublicKey() }
    : { enabled: false, publicKey: null };
  return jsonResponse(body);
}

/** PUT /api/push/subscription — registers this device for the current session. */
export async function handlePushSubscriptionPut({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  if (!isPushEnabled(env)) {
    return pushNotConfiguredResponse();
  }
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validatePushSubscriptionInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  if (!isAllowedPushEndpoint(validation.values.endpoint, env)) {
    return validationErrorResponse({ endpoint: "This browser's push service is not supported." });
  }
  const result = await workspace.savePushSubscription({
    actingUserId: auth.identity.user.id,
    sessionId: auth.sessionId,
    subscription: validation.values,
  });
  if (result.status === "rate_limited") {
    return subscriptionRateLimitedResponse(result.retryAfterSeconds);
  }
  const responseBody: PushSubscriptionResponse = { subscribed: true };
  return jsonResponse(responseBody);
}

/** DELETE /api/push/subscription — stops pushes to the current session's device. */
export async function handlePushSubscriptionDelete({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.removePushSubscription({
    actingUserId: auth.identity.user.id,
    sessionId: auth.sessionId,
  });
  if (result.status === "rate_limited") {
    return subscriptionRateLimitedResponse(result.retryAfterSeconds);
  }
  const body: PushSubscriptionResponse = { subscribed: false };
  return jsonResponse(body);
}

/**
 * POST /api/push/test — pushes one test notification to the current session's
 * device and reports what the push service answered.
 */
export async function handlePushTest({ env, auth, workspace }: ApiAuthContext): Promise<Response> {
  if (!isPushEnabled(env)) {
    return pushNotConfiguredResponse();
  }
  const plan = await workspace.beginPushTest({
    userId: auth.identity.user.id,
    sessionId: auth.sessionId,
  });
  if (plan.status === "rate_limited") {
    return rateLimitedResponse(
      plan.retryAfterSeconds,
      "Too many test notifications. Try again later.",
    );
  }
  let status: PushTestResponse["status"] = "gone";
  if (plan.status === "ok") {
    const report = await deliverPush(env, plan.keys, [
      { payload: TEST_PAYLOAD, targets: [plan.target] },
    ]);
    logPushDelivery(report);
    if (report.goneEndpoints.length > 0) {
      await workspace.forgetPushEndpoints({ endpoints: report.goneEndpoints });
    } else {
      status = report.sent === 1 ? "sent" : "failed";
    }
  }
  const body: PushTestResponse = { status, alertsOff: plan.status === "ok" && plan.alertsOff };
  return jsonResponse(body);
}
