/**
 * Invite link shape shared by the Worker (link generation) and the web client
 * (reading the raw token from the URL fragment).
 *
 * Raw invite tokens are carried only in the URL fragment of the SPA route, so
 * they never reach server access logs; the API receives them only in POST
 * bodies.
 */

/** Public SPA route that accepts an invite token in its URL fragment. */
export const INVITE_PATH = "/invite";

/** Authenticated Admin SPA route for creating, listing, and revoking invites. */
export const ADMIN_INVITES_PATH = "/admin/invites";

/** Builds the URL fragment that carries a raw invite token. */
export function inviteLinkFragment(rawToken: string): string {
  return `#${rawToken}`;
}

/**
 * Extracts a raw invite token from a URL fragment (with or without the leading
 * `#`). Percent-encoding is decoded when valid; blank and control-character
 * values are rejected so the caller can show a generic invalid-invite state.
 */
export function parseInviteTokenFromFragment(hash: string): string | null {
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
