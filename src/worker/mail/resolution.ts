import type { ConfigEnv } from "../config";
import { logMailConfigInvalid } from "../logging";
import { resolveMailConfig, type MailConfigResolution } from "./config";

/**
 * The resolution for one `env`, computed once per isolate. Bindings never
 * change inside an isolate, so the validation result cannot either. A new
 * `env` object is resolved afresh. An invalid result is logged the first time
 * it is computed.
 */
const resolutions = new WeakMap<ConfigEnv, MailConfigResolution>();

export function resolutionFor(env: ConfigEnv): MailConfigResolution {
  let resolution = resolutions.get(env);
  if (resolution === undefined) {
    resolution = resolveMailConfig(env);
    resolutions.set(env, resolution);
    if (!resolution.ok) {
      logMailConfigInvalid(resolution.problems);
    }
  }
  return resolution;
}

/**
 * Whether the email settings are invalid. The Worker entry checks this at the
 * top of every request and answers 503 `configuration_error`, so a typo in an
 * `SMTP_*` setting shows up in the logs (once) and in the health check instead
 * of silently sending nothing.
 */
export function hasInvalidMailConfiguration(env: ConfigEnv): boolean {
  return !resolutionFor(env).ok;
}

/**
 * Whether this deployment can send email. Safe on every request: the Worker
 * entry has already answered 503 for an invalid configuration, so this only
 * ever reads a valid resolution (it reports false for an invalid one).
 */
export function isEmailEnabled(env: ConfigEnv): boolean {
  const resolution = resolutionFor(env);
  return resolution.ok && resolution.config !== null;
}
