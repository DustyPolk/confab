/**
 * Password-reset link shape shared by the Worker (link generation) and the web
 * client (reading the raw token from the URL fragment).
 *
 * Raw reset tokens are carried only in the URL fragment of the SPA route, so
 * they never reach server access logs; the API receives them only in POST
 * bodies.
 */

/** Public SPA route that accepts a password-reset token in its URL fragment. */
export const RESET_PATH = "/reset";

/** Builds the URL fragment that carries a raw password-reset token. */
export function resetLinkFragment(rawToken: string): string {
  return `#${rawToken}`;
}

/**
 * Extracts a raw reset token from a URL fragment (with or without the leading
 * `#`). Percent-encoding is decoded when valid; blank and control-character
 * values are rejected so the caller can show a generic invalid-link state.
 */
export function parseResetTokenFromFragment(hash: string): string | null {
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
