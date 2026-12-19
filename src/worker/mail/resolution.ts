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
