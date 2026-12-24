import { resolveAppOrigin, type ConfigEnv } from "../config";

/** Whether the server fetches the pages that Messages link to (`LINK_PREVIEWS=true`). */
export const areLinkPreviewsOn = (env: ConfigEnv): boolean =>
  env.LINK_PREVIEWS?.trim().toLowerCase() === "true";

const extraHosts = (env: ConfigEnv): string[] =>
  (env.LINK_PREVIEW_EXTRA_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host.length > 0);

/**
 * The address to fetch, or null for one that the server must not contact: only
 * websites, by name, on the usual ports. The URL parser has already turned every
 * way to write an IPv4 address into digits and dots.
 *
 * A name can still lead to a private address. workerd refuses that when it
 * connects, by the address that it connects to (ADR-0018).
 */
export function fetchableAddress(address: string, env: ConfigEnv, base?: URL): URL | null {
  let url: URL;
  try {
    url = new URL(address, base);
  } catch {
    return null;
  }
  url.hash = "";
  if (!["http:", "https:"].includes(url.protocol) || url.username !== "" || url.password !== "") {
    return null;
  }
  if (extraHosts(env).includes(url.host)) {
    return url;
  }
  const byName = /\.[a-z][a-z0-9-]*$/.test(url.hostname);
  const ownOrigin = resolveAppOrigin(env);
  const isOwn = ownOrigin !== null && url.hostname === new URL(ownOrigin).hostname;
  return byName && url.port === "" && !isOwn ? url : null;
}
