/**
 * What was announced lately, and to whom, so that a first WebSocket can learn
 * whether anything was announced to its Member since the answer that opened
 * Confab. Realtime events have no replay log, so without this a change between
 * that answer and the WebSocket would stay unseen until the next reconnect.
 *
 * Kept in memory only. A mark from before a restart, or older than what is
 * remembered, counts as "something may have changed", which costs a refresh and
 * never hides a change. A mark holds a time and not a count of announcements,
 * because a count would tell every Member how busy the rest of the Workspace is.
 */
import type { Audience } from "./delivery";

/** How many Users and Conversations are remembered. */
const MAX_REMEMBERED = 5_000;

const WORKSPACE_KEY = "workspace";
const userKey = (userId: string): string => `user:${userId}`;
const CONVERSATION_PREFIX = "conversation:";

export interface RecentChanges {
  /** Marks this moment. Call it in the transaction that reads what is answered. */
  mark(): string;
  /** Remembers one announcement, whether or not anyone is connected to hear it. */
  record(audience: Audience): void;
  /** Whether anything may have been announced to this Member since `mark`. */
  mayHaveChanged(
    mark: string,
    userId: string,
    hasAccess: (conversationId: string) => boolean,
  ): boolean;
}

export function createRecentChanges(
  options: { now?: () => number; maxRemembered?: number } = {},
): RecentChanges {
  const { now = Date.now, maxRemembered = MAX_REMEMBERED } = options;
  const instanceId = crypto.randomUUID();
  /** When each audience was last told something, oldest first. */
  const lastChangeAt = new Map<string, number>();
  /** Everything announced after this is remembered. */
  let forgottenUntil = -Infinity;
  let latest = -Infinity;

  /** A clock that never goes back, even when the system's does. */
  function clock(): number {
    latest = Math.max(latest, now());
    return latest;
  }

  function remember(key: string, at: number): void {
    lastChangeAt.delete(key);
    lastChangeAt.set(key, at);
  }

  return {
    mark: () => `${instanceId}.${clock()}`,
    record(audience) {
      const at = clock();
      switch (audience.kind) {
        case "workspace":
          remember(WORKSPACE_KEY, at);
          break;
        case "users":
          audience.userIds.forEach((userId) => remember(userKey(userId), at));
          break;
        case "conversation":
          remember(CONVERSATION_PREFIX + audience.conversationId, at);
          break;
        default: {
          const _exhaustive: never = audience;
          return _exhaustive;
        }
      }
      for (const [key, changedAt] of lastChangeAt) {
        if (lastChangeAt.size <= maxRemembered) {
          break;
        }
        lastChangeAt.delete(key);
        forgottenUntil = changedAt;
      }
    },
    mayHaveChanged(mark, userId, hasAccess) {
      const [markInstance, time = ""] = mark.split(".");
      const since = /^\d+$/.test(time) ? Number(time) : NaN;
      if (markInstance !== instanceId || Number.isNaN(since) || since <= forgottenUntil) {
        return true;
      }
      // Time stands still while the Workspace works, so a change at the very
      // time of the mark may have come after it.
      const isNew = (key: string): boolean => (lastChangeAt.get(key) ?? -Infinity) >= since;
      if (isNew(WORKSPACE_KEY) || isNew(userKey(userId))) {
        return true;
      }
      for (const [key, changedAt] of lastChangeAt) {
        if (
          changedAt >= since &&
          key.startsWith(CONVERSATION_PREFIX) &&
          hasAccess(key.slice(CONVERSATION_PREFIX.length))
        ) {
          return true;
        }
      }
      return false;
    },
  };
}
