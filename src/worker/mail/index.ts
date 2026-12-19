/**
 * Entry point for route handlers: `mailerFor(env)` returns the resolved
 * `Mailer`. Phase 1 wires nothing into invites or resets; later phases call
 * this from their handlers.
 */
import { resolveAppOrigin, type ConfigEnv } from "../config";
import { MailConfigurationError } from "./config";
import { createMailer } from "./mailer";
import { resolutionFor } from "./resolution";
import { workerdConnector } from "./transport";
import type { Mailer } from "./types";

export type { Mailer, OutboundMessage, SendResult } from "./types";
export { MailConfigurationError } from "./config";
export { hasInvalidMailConfiguration } from "./resolution";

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
