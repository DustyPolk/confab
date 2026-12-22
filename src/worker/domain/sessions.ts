/**
 * The sessions a Member can see and end: their own, and no one else's.
 * Callers must run these inside a DO transaction.
 */
import type { SignedInDevice } from "../../shared/api";
import type { RateLimitConfig } from "../config";
import { checkSessionUsability, revokeSessionById, type SessionOwner } from "./auth";
import { consumeRateLimit, memberRateLimitBucket } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

export type ListOwnSessionsResult =
  | { status: "ok"; sessions: SignedInDevice[] }
  | { status: "unauthenticated" };

/** The acting Member's live sessions: the acting one first, then the most recently used. */
export function listOwnSessions(
  sql: DomainSqlStorage,
  acting: SessionOwner,
  nowMs: number,
): ListOwnSessionsResult {
  if (checkSessionUsability(sql, acting.sessionId, acting.userId, nowMs) !== "active") {
    return { status: "unauthenticated" };
  }
  const sessions = sql
    .exec<{
      id: string;
      browser: string | null;
      system: string | null;
      created_at: string;
      last_used_at: string;
    }>(
      `SELECT id, browser, system, created_at, last_used_at
         FROM sessions
        WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
        ORDER BY id = ? DESC, last_used_at DESC, id`,
      acting.userId,
      new Date(nowMs).toISOString(),
      acting.sessionId,
    )
    .toArray()
    .map((row) => ({
      id: row.id,
      browser: row.browser,
      system: row.system,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      current: row.id === acting.sessionId,
    }));
  return { status: "ok", sessions };
}

export interface EndOwnSessionInput extends SessionOwner {
  /** The session to end. */
  readonly targetSessionId: string;
}

export type EndOwnSessionResult =
  | { status: "ended" }
  | { status: "not_found" }
  | { status: "unauthenticated" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Ends one of the acting Member's sessions. Another Member's session, one that
 * already ended, and one that never existed are all `not_found`.
 */
export function endOwnSession(
  sql: DomainSqlStorage,
  input: EndOwnSessionInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): EndOwnSessionResult {
  const { sessionId, userId, targetSessionId } = input;
  if (checkSessionUsability(sql, sessionId, userId, nowMs) !== "active") {
    return { status: "unauthenticated" };
  }
  const rate = consumeRateLimit(
    sql,
    { bucket: memberRateLimitBucket("sessionEnd", userId), ...rateLimit },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  if (checkSessionUsability(sql, targetSessionId, userId, nowMs) !== "active") {
    return { status: "not_found" };
  }
  revokeSessionById(sql, targetSessionId, nowMs);
  return { status: "ended" };
}
