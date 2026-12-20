/**
 * POST /api/password-resets/request — a Member who forgot their password asks
 * for a reset link by email, from the sign-in page, with no Admin involved.
 *
 * The endpoint is public and sends mail, so it is built to say nothing:
 *
 * - Every request that is well formed and not over its own client IP's limit
 *   gets the same 202 and the same body: address unknown, known, deactivated,
 *   malformed, email off, send ok or failed, per-address or Workspace limit
 *   spent. No outcome of any kind reaches the caller.
 * - Nothing that depends on the address runs before the answer. The only work
 *   before it is reading the body and one limiter write keyed by the caller's
 *   IP. The lookup, the limits, the link, and the send all run after it in
 *   `ctx.waitUntil`.
 * - That work starts only after a random wait of 50 to 500 ms. It runs on the
 *   same workerd thread as every other request, and for a known Member it is
 *   heavier (Durable Object writes, an SMTP conversation). Started at once it
 *   slowed the 202 itself, the caller's next request, and a request sent at
 *   the same moment enough to tell a known address from an unknown one (AUC
 *   0.75 to 0.93). After the wait it lands at a moment the caller does not
 *   know and cannot pick. See docs/deployment.md for what remains.
 * - The one answer that differs is 429 for the caller's own IP limit. It is
 *   keyed only on the caller, whatever address they sent, so it reveals nothing
 *   about any account, and a 202 there would tell a real Member behind a busy
 *   address that mail is coming when none is.
 */
import type { PasswordResetRequestResponse } from "../../shared/api";
import { validateEmail } from "../../shared/validation";
import { resolveClientIpKey, resolveRateLimit, resolveResetUrl } from "../config";
import {
  getWorkspace,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiPublicContext,
} from "../http";
import { logPasswordResetRequest, type PasswordResetRequestOutcome } from "../logging";
import { acquireSendSlot, buildPasswordResetEmail, deliverEmail, hasSendCapacity, isEmailEnabled } from "../mail";
import { generatePasswordResetToken, generateId, hashPasswordResetToken, sha256Hex } from "../security/tokens";
import type { Env } from "../env";

/** Bounds of the random wait before any work that depends on the address. */
export const ACCOUNT_WORK_DELAY_MS = { min: 50, max: 500 } as const;

function waitBeforeAccountWork(): Promise<void> {
  const fraction = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32;
  const ms = ACCOUNT_WORK_DELAY_MS.min + fraction * (ACCOUNT_WORK_DELAY_MS.max - ACCOUNT_WORK_DELAY_MS.min);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The one response body. Built once so no path can differ from another. */
function acceptedResponse(): Response {
  const body: PasswordResetRequestResponse = { accepted: true };
  return jsonResponse(body, { status: 202 });
}

/**
 * Reads the request, takes the caller's IP attempt, answers, and leaves the
 * rest to run after the answer.
 */
export async function handlePasswordResetRequest({
  request,
  env,
  ctx,
}: ApiPublicContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const submitted = body.value.email;
  if (typeof submitted !== "string") {
    return validationErrorResponse({ email: "Enter your email address." });
  }
  if (!isEmailEnabled(env)) {
    logPasswordResetRequest("email_off");
    return acceptedResponse();
  }

  const limits = resolveRateLimit(env, "passwordResetRequestIp");
  const throttle = await getWorkspace(ctx).throttlePasswordResetRequest({
    clientIp: resolveClientIpKey(request, env),
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  if (throttle.status === "rate_limited") {
    return rateLimitedResponse(
      throttle.retryAfterSeconds,
      "Too many password reset requests. Try again later.",
    );
  }

  ctx.waitUntil(processPasswordResetRequest(env, ctx, submitted));
  return acceptedResponse();
}

/**
 * Everything that depends on who the address belongs to. Never throws: it runs
 * with nobody waiting, and a failure here must not surface anywhere a caller
 * could see it.
 */
async function processPasswordResetRequest(
  env: Env,
  ctx: ExecutionContext,
  submitted: string,
): Promise<void> {
  let outcome: PasswordResetRequestOutcome;
  try {
    await waitBeforeAccountWork();
    outcome = await createAndSendResetLink(env, ctx, submitted);
  } catch {
    outcome = "internal_error";
  }
  logPasswordResetRequest(outcome);
}

async function createAndSendResetLink(
  env: Env,
  ctx: ExecutionContext,
  submitted: string,
): Promise<PasswordResetRequestOutcome> {
  const email = validateEmail(submitted);
  if (!email.ok) {
    return "invalid_address";
  }
  // A full gate means no mail could go out, so nothing is looked up or written.
  if (!hasSendCapacity()) {
    return "no_send_capacity";
  }
  const workspace = getWorkspace(ctx);
  const emailLimits = resolveRateLimit(env, "passwordResetRequestEmail");
  const globalLimits = resolveRateLimit(env, "passwordResetRequestGlobal");
  const limits = {
    email: email.value,
    emailHash: await sha256Hex(`password-reset-request:${email.value}`),
    emailMaxAttempts: emailLimits.maxAttempts,
    emailWindowSeconds: emailLimits.windowSeconds,
    globalMaxAttempts: globalLimits.maxAttempts,
    globalWindowSeconds: globalLimits.windowSeconds,
  };
  const check = await workspace.checkPasswordResetRequest(limits);
  if (check.status !== "will_send") {
    return check.status;
  }
  // The slot is taken only once a mail will go out, so an address that gets
  // none never holds one, and before anything is written, so a full gate costs
  // the Member neither a link nor a share of the per-address budget.
  const slot = acquireSendSlot();
  if (slot === null) {
    return "no_send_capacity";
  }
  let handedOver = false;
  try {
    const rawToken = generatePasswordResetToken();
    const resetUrl = resolveResetUrl(env, rawToken);
    if (resetUrl === null) {
      return "internal_error";
    }
    const result = await workspace.requestPasswordReset({
      ...limits,
      resetId: generateId("pwr"),
      tokenHash: await hashPasswordResetToken(rawToken),
    });
    if (result.status === "no_active_member") {
      return "no_active_member";
    }
    if (result.status === "rate_limited") {
      return "rate_limited";
    }

    // The link now exists; whether the mail reaches the Member is the mail
    // module's outcome, logged there by category. Nothing about it is returned.
    handedOver = true;
    await deliverEmail(
      env,
      "password_reset",
      () =>
        buildPasswordResetEmail({
          to: email.value,
          workspaceName: result.workspaceName,
          memberName: result.memberName,
          resetUrl,
        }),
      { slot },
    );
    return "link_created";
  } finally {
    if (!handedOver) {
      slot.release();
    }
  }
}
