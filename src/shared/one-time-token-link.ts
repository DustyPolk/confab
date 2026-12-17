/**
 * One-time token link fragment helpers shared by the Worker (link generation)
 * and the web client (reading raw Invite and password-reset tokens from URL
 * fragments).
 *
 * Raw tokens are carried only in the URL fragment of the SPA route, so they
 * never reach server access logs; the API receives them only in POST bodies.
 */
import { INVITE_PATH, RESET_PATH } from "./routes";

export { INVITE_PATH, RESET_PATH };

export type OneTimeTokenLinkPath = typeof INVITE_PATH | typeof RESET_PATH;

/** Builds the URL fragment that carries a raw one-time token. */
export function oneTimeTokenFragment(rawToken: string): string {
  return `#${rawToken}`;
}

/** Builds a full one-time token URL with the raw token placed only in the URL fragment. */
export function buildOneTimeTokenLink(
  origin: string,
  path: OneTimeTokenLinkPath,
  rawToken: string,
): string {
  return `${origin}${path}${oneTimeTokenFragment(rawToken)}`;
}

/**
 * Extracts a raw one-time token from a URL fragment (with or without the
 * leading `#`). Percent-encoding is decoded when valid; blank and
 * control-character values are rejected so the caller can show a generic
 * unavailable state.
 */
export function parseOneTimeTokenFromFragment(hash: string): string | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const token = decoded.trim();
  if (token.length === 0) {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(token)) {
    return null;
  }
  return token;
}
