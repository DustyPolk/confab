/**
 * Rules shared by what lives inside a Channel next to its Messages: Projects,
 * Whiteboards, and Notes. Channel membership is the only access boundary (ADR-0003).
 */
import type { MessageAuthor } from "../../shared/api";
import { deriveAvatar } from "../../shared/avatar";
import type { RateLimitConfig } from "../config";
import { isActiveMember } from "./auth";
import { checkConversationAccess } from "./conversation-access";
import { consumeRateLimit } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

export type AccessFailure =
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };
export type RateLimited = { status: "rate_limited"; retryAfterSeconds: number };

export function toPerson(
  id: string,
  handle: string,
  displayName: string,
  avatarId: string | null,
): MessageAuthor {
  return { id, handle, displayName, avatar: deriveAvatar(handle, displayName, avatarId) };
}

type ChannelAccess =
  | { status: "allowed"; visibility: "public" | "private" }
  | AccessFailure;

export function checkChannelAccess(
  sql: DomainSqlStorage,
  conversationId: string,
  actingUserId: string,
): ChannelAccess {
  const access = checkConversationAccess(sql, conversationId, actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  return access.kind === "channel"
    ? { status: "allowed", visibility: access.visibility }
    : { status: "not_found" };
}

export function isChannelMember(sql: DomainSqlStorage, conversationId: string, userId: string): boolean {
  return checkConversationAccess(sql, conversationId, userId).status === "allowed";
}

function isAdmin(sql: DomainSqlStorage, userId: string): boolean {
  return (
    sql
      .exec("SELECT 1 FROM memberships WHERE user_id = ? AND role = 'admin'", userId)
      .toArray().length > 0
  );
}

/** Active Membership, then the write throttle. Null when the write may go on. */
export function admitWrite(
  sql: DomainSqlStorage,
  actingUserId: string,
  bucketFor: (userId: string) => string,
  rateLimit: RateLimitConfig,
  nowMs: number,
): { status: "forbidden" } | RateLimited | null {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: bucketFor(actingUserId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  return rate.allowed
    ? null
    : { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
}

/**
 * Deleting a whole Project, Whiteboard, or Note is limited to its creator, to an Admin
 * in a public Channel, or to any member once the creator has left the Channel.
 */
export function canDeleteFromChannel(
  sql: DomainSqlStorage,
  visibility: "public" | "private",
  conversationId: string,
  creatorId: string,
  actingUserId: string,
): boolean {
  return (
    creatorId === actingUserId ||
    (visibility === "public" && isAdmin(sql, actingUserId)) ||
    !isChannelMember(sql, conversationId, creatorId)
  );
}
