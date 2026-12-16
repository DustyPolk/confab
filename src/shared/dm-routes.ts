/**
 * Direct-message SPA routes shared by the web router and the tests so paths
 * stay in one place.
 *
 * `/dm/new` is the new-DM picker and empty compose view; nothing is created
 * there until the first Message is sent. Existing DMs are addressed by their
 * Conversation ID at `/dm/:conversationId`, so a DM Conversation is never
 * addressed by a participant name or Handle.
 */

/** New-DM picker/compose SPA route; creates no Conversation by itself. */
export const DIRECT_MESSAGE_NEW_PATH = "/dm/new";

const DM_CONVERSATION_PATH_PATTERN = /^\/dm\/([^/]+)$/;

export type DirectMessageRoute =
  | { kind: "new" }
  | { kind: "conversation"; conversationId: string };

/** Builds the SPA path for one existing DM Conversation. */
export function dmConversationPath(conversationId: string): string {
  return `/dm/${encodeURIComponent(conversationId)}`;
}

/**
 * Parses a DM pathname. Returns null for non-DM paths, nested paths (Threads
 * are an inline panel, not an SPA route), malformed percent-encoding, and the
 * reserved `new` segment encoded as an ID.
 */
export function parseDirectMessagePath(pathname: string): DirectMessageRoute | null {
  if (pathname === DIRECT_MESSAGE_NEW_PATH) {
    return { kind: "new" };
  }
  const match = DM_CONVERSATION_PATH_PATTERN.exec(pathname);
  if (match === null) {
    return null;
  }
  const raw = match[1];
  if (raw === undefined || raw === "new") {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.includes("/") || decoded === "new") {
    return null;
  }
  return { kind: "conversation", conversationId: decoded };
}
