/**
 * Entry point for route handlers: `mailerFor(env)` returns the resolved
 * `Mailer`.
 */
import type { EmailDelivery } from "../../shared/api";
import { resolveAppOrigin, type ConfigEnv } from "../config";
import { logMailSend, type MailPurpose } from "../logging";
import { MailConfigurationError } from "./config";
import { createMailer } from "./mailer";
import { toEmailDelivery } from "./outcome";
import { resolutionFor } from "./resolution";
import { workerdConnector } from "./transport";
import type { Mailer, OutboundMessage, SendOptions } from "./types";

export type { Mailer, OutboundMessage, SendOptions, SendResult } from "./types";

/**
 * Total time an Admin's request waits for a send. The reverse proxy and the
 * browser both give up on a slow request, and a retry after that would make a
 * second invite and a second email, so the wait stays well under any of them.
 */
export const ADMIN_SEND_DEADLINE_MS = 25_000;
export { MailConfigurationError } from "./config";
export { hasInvalidMailConfiguration, isEmailEnabled } from "./resolution";
export { buildInviteEmail, buildTestEmail } from "./templates";

/**
 * Resolves the mailer from deployment configuration. Throws
 * `MailConfigurationError` for a partial or invalid combination, which the
 * Worker entry turns into a failed request before any handler runs.
 */
export function mailerFor(env: ConfigEnv): Mailer {
  const resolution = resolutionFor(env);
  if (!resolution.ok) {
    throw new MailConfigurationError(resolution.problems);
  }
  return createMailer(resolution.config, {
    connect: workerdConnector,
    appOrigin: resolveAppOrigin(env),
  });
}

/**
 * Sends one message for an Admin action and reports the outcome as the typed
 * `EmailDelivery` the API returns. This is the only place a route handler
 * touches the mailer, so the rules live here once:
 *
 * - Email off means nothing is built and nothing is sent (`not_configured`).
 * - It never throws, whatever goes wrong while resolving the mailer or building the message.
 * - The send is awaited, so the Admin sees the real result, and it runs in the
 *   stateless Worker. Callers invoke this only after the Workspace Durable
 *   Object call that made the thing being emailed has returned, so the SMTP
 *   conversation never holds the Durable Object's transaction or input gate.
 * - `options.deadlineMs` bounds the wait for one call; a send that nobody is
 *   waiting on keeps the mailer's longer default.
 * - A failure is an outcome, never an exception: the thing already created (an
 *   invite) stays valid and the Admin can share its link by hand.
 * - Only the result kind and step reach the log, never an address or a body.
 */
export async function deliverEmail(
  env: ConfigEnv,
  purpose: MailPurpose,
  buildMessage: () => OutboundMessage,
  options?: SendOptions,
): Promise<EmailDelivery> {
  try {
    const mailer = mailerFor(env);
    if (!mailer.enabled) {
      return { status: "not_configured" };
    }
    const result = await mailer.send(buildMessage(), options);
    logMailSend(purpose, result);
    return toEmailDelivery(result);
  } catch {
    // The Worker entry rejects an invalid mail configuration before any
    // handler runs, `send` never throws, and the templates are pure, so this
    // is a bug. Report it as an outcome rather than turning a created invite
    // into a 500.
    logMailSend(purpose, { kind: "internal_error" });
    return { status: "failed", reason: "internal_error" };
  }
}
