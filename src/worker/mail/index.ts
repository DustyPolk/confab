/**
 * Entry point for route handlers: `mailerFor(env)` returns the resolved
 * `Mailer`. Phase 1 wires nothing into invites or resets; later phases call
 * this from their handlers.
 */
import { resolveAppOrigin, type ConfigEnv } from "../config";
import { logMailConfigInvalid } from "../logging";
import { MailConfigurationError, resolveMailConfig } from "./config";
import { createMailer } from "./mailer";
import { workerdConnector } from "./transport";
import type { Mailer } from "./types";

export type { Mailer, OutboundMessage, SendResult } from "./types";
export { MailConfigurationError } from "./config";

/**
 * Resolves the mailer from deployment configuration. Throws
 * `MailConfigurationError` for a partial or invalid combination, which the
 * Worker entry turns into a failed request before any handler runs.
 */
export function mailerFor(env: ConfigEnv): Mailer {
  const resolution = resolveMailConfig(env);
  if (!resolution.ok) {
    throw new MailConfigurationError(resolution.problems);
  }
  return createMailer(resolution.config, {
    connect: workerdConnector,
    appOrigin: resolveAppOrigin(env),
  });
}

/** Whether this process has already logged an invalid mail configuration. */
let loggedInvalidMailConfig = false;

/**
 * Fails fast on a bad email configuration. Called at the top of every
 * request, so a deployment with a typo in an `SMTP_*` setting reports it in
 * the logs and its health check fails, instead of silently sending nothing.
 */
export function assertMailConfiguration(env: ConfigEnv): void {
  const resolution = resolveMailConfig(env);
  if (resolution.ok) {
    return;
  }
  if (!loggedInvalidMailConfig) {
    loggedInvalidMailConfig = true;
    logMailConfigInvalid(resolution.problems);
  }
  throw new MailConfigurationError(resolution.problems);
}
