/**
 * Which hosts the Worker may send a push message to. The endpoint URL comes
 * from the browser, so without this list any Member could point the server at
 * an address of their choosing.
 */
import type { ConfigEnv } from "../config";

/** The push services of Chrome, Edge, Firefox, and Safari. A leading dot also matches subdomains. */
const PUSH_SERVICE_HOSTS: readonly string[] = [
  "fcm.googleapis.com",
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
];

/** Operator additions from `PUSH_EXTRA_HOSTS`: exact `host` or `host:port` values, comma separated. */
function extraHosts(env: ConfigEnv): readonly string[] {
  return (env.PUSH_EXTRA_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host.length > 0);
}

/** Whether `endpoint` is an https URL on a known push service. */
export function isAllowedPushEndpoint(endpoint: string, env: ConfigEnv): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    return false;
  }
  if (extraHosts(env).includes(url.host)) {
    return true;
  }
  return (
    url.port === "" &&
    PUSH_SERVICE_HOSTS.some((host) =>
      host.startsWith(".") ? url.hostname.endsWith(host) : url.hostname === host,
    )
  );
}
