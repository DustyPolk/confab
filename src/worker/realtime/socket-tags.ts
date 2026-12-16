/**
 * Hibernatable WebSocket tags identifying which User and session own each
 * accepted socket. Tags are the only per-socket state the Workspace DO keeps:
 * after hibernation or eviction the DO can still re-check session validity and
 * Conversation access before fanout, and can close sockets for revoked
 * sessions or deactivated Members without an in-memory registry.
 */
export const SOCKET_USER_TAG_PREFIX = "user:";
export const SOCKET_SESSION_TAG_PREFIX = "session:";

export interface SocketIdentity {
  userId: string;
  sessionId: string;
}

/** Tag marking sockets opened by one User. */
export function userSocketTag(userId: string): string {
  return `${SOCKET_USER_TAG_PREFIX}${userId}`;
}

/** Tag marking sockets authenticated by one server-side session. */
export function sessionSocketTag(sessionId: string): string {
  return `${SOCKET_SESSION_TAG_PREFIX}${sessionId}`;
}

/** The tags attached to one accepted WebSocket. */
export function buildSocketTags(identity: SocketIdentity): string[] {
  return [userSocketTag(identity.userId), sessionSocketTag(identity.sessionId)];
}

/**
 * Reads the User and session identity back from socket tags. Returns null when
 * either tag is missing, duplicated, or empty so malformed sockets are never
 * treated as authorized.
 */
export function parseSocketTags(tags: readonly string[]): SocketIdentity | null {
  let userId: string | null = null;
  let sessionId: string | null = null;
  for (const tag of tags) {
    if (tag.startsWith(SOCKET_USER_TAG_PREFIX)) {
      if (userId !== null) {
        return null;
      }
      userId = tag.slice(SOCKET_USER_TAG_PREFIX.length);
    } else if (tag.startsWith(SOCKET_SESSION_TAG_PREFIX)) {
      if (sessionId !== null) {
        return null;
      }
      sessionId = tag.slice(SOCKET_SESSION_TAG_PREFIX.length);
    }
  }
  if (userId === null || sessionId === null || userId.length === 0 || sessionId.length === 0) {
    return null;
  }
  return { userId, sessionId };
}
