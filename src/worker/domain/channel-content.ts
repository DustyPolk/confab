/**
 * Channel content: Projects, Whiteboards, and Notes. Callers run these functions
 * inside one DO `transactionSync`. Channel membership is the only access boundary,
 * for reads and writes (ADR-0003).
 *
 * Every request is checked in one order: active Membership, then for a write its
 * throttle, then existence, Channel access, and the delete rule. Something unknown and
 * something in a private Channel the caller cannot see are both `not_found`.
 *
 * A kind that describes itself as a `ContentKind` gets listing, creating, opening,
 * renaming, and deleting from here. Changes to what is inside it are its own, and start
 * with `admitToContent`. Projects use only the checks: `admitWrite`, `openItem`, and
 * `canDeleteFromChannel`.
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

export type Opened<Item> =
  | { status: "ok"; item: Item; visibility: "public" | "private" }
  | AccessFailure;

/** Active Membership, then existence (`item` is null when there is none), then Channel access. */
export function openItem<Item extends { conversationId: string }>(
  sql: DomainSqlStorage,
  item: Item | null,
  actingUserId: string,
): Opened<Item> {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  if (item === null) {
    return { status: "not_found" };
  }
  const access = checkChannelAccess(sql, item.conversationId, actingUserId);
  return access.status === "allowed"
    ? { status: "ok", item, visibility: access.visibility }
    : access;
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

/** What every item of Channel content has, whatever its kind. */
export interface ContentItem {
  id: string;
  conversationId: string;
  name: string;
  createdBy: MessageAuthor;
}

/** What sets one kind of Channel content apart. These functions check nothing. */
export interface ContentKind<Item extends ContentItem> {
  /** One row per item, with `id` and `conversation_id`. */
  readonly table: "notes" | "whiteboards";
  readonly limitPerChannel: number;
  readonly writeBucket: (userId: string) => string;
  find(sql: DomainSqlStorage, id: string): Item | null;
  /** Oldest first. */
  list(sql: DomainSqlStorage, conversationId: string): Item[];
  insert(sql: DomainSqlStorage, input: CreateContentInput, now: string): void;
  rename(sql: DomainSqlStorage, input: RenameContentInput, now: string): void;
  /** Deletes what is stored for the item outside its row in `table`. */
  deleteInside(sql: DomainSqlStorage, id: string): void;
}

export interface ListContentInput {
  actingUserId: string;
  conversationId: string;
}

export interface ContentRefInput {
  actingUserId: string;
  id: string;
}

export interface CreateContentInput extends ContentRefInput {
  conversationId: string;
  name: string;
}

export interface RenameContentInput extends ContentRefInput {
  name: string;
}

export type ListContentResult<Item> = { status: "ok"; items: Item[] } | AccessFailure;
export type WriteContentResult<Item> = { status: "ok"; item: Item } | AccessFailure | RateLimited;
export type CreateContentResult<Item> = WriteContentResult<Item> | { status: "limit_reached" };
/** `item` is what was deleted. */
export type DeleteContentResult<Item> = WriteContentResult<Item> | { status: "not_allowed" };

export function listContent<Item extends ContentItem>(
  sql: DomainSqlStorage,
  kind: ContentKind<Item>,
  input: ListContentInput,
): ListContentResult<Item> {
  const access = checkChannelAccess(sql, input.conversationId, input.actingUserId);
  return access.status === "allowed"
    ? { status: "ok", items: kind.list(sql, input.conversationId) }
    : access;
}

export function createContent<Item extends ContentItem>(
  sql: DomainSqlStorage,
  kind: ContentKind<Item>,
  input: CreateContentInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): CreateContentResult<Item> {
  const refused = admitWrite(sql, input.actingUserId, kind.writeBucket, rateLimit, nowMs);
  if (refused !== null) {
    return refused;
  }
  const access = checkChannelAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const { count } = sql
    .exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ${kind.table} WHERE conversation_id = ?`,
      input.conversationId,
    )
    .one();
  if (Number(count) >= kind.limitPerChannel) {
    return { status: "limit_reached" };
  }
  kind.insert(sql, input, new Date(nowMs).toISOString());
  return { status: "ok", item: readWritten(sql, kind, input.id) };
}

/** Opens an item for reading. */
export function openContent<Item extends ContentItem>(
  sql: DomainSqlStorage,
  kind: ContentKind<Item>,
  input: ContentRefInput,
): Opened<Item> {
  return openItem(sql, kind.find(sql, input.id), input.actingUserId);
}

/** Opens an item for a write, which counts against the Member's throttle. */
export function admitToContent<Item extends ContentItem>(
  sql: DomainSqlStorage,
  kind: ContentKind<Item>,
  input: ContentRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): Opened<Item> | RateLimited {
  return (
    admitWrite(sql, input.actingUserId, kind.writeBucket, rateLimit, nowMs) ??
    openContent(sql, kind, input)
  );
}

export function renameContent<Item extends ContentItem>(
  sql: DomainSqlStorage,
  kind: ContentKind<Item>,
  input: RenameContentInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): WriteContentResult<Item> {
  const open = admitToContent(sql, kind, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  kind.rename(sql, input, new Date(nowMs).toISOString());
  return { status: "ok", item: readWritten(sql, kind, input.id) };
}

/** Deletes an item with everything in it. */
export function deleteContent<Item extends ContentItem>(
  sql: DomainSqlStorage,
  kind: ContentKind<Item>,
  input: ContentRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): DeleteContentResult<Item> {
  const open = admitToContent(sql, kind, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const { item, visibility } = open;
  if (
    !canDeleteFromChannel(
      sql,
      visibility,
      item.conversationId,
      item.createdBy.id,
      input.actingUserId,
    )
  ) {
    return { status: "not_allowed" };
  }
  kind.deleteInside(sql, item.id);
  sql.exec(`DELETE FROM ${kind.table} WHERE id = ?`, item.id);
  return { status: "ok", item };
}

/** The item as a write in this transaction left it. */
export function readWritten<Item extends ContentItem>(
  sql: DomainSqlStorage,
  kind: ContentKind<Item>,
  id: string,
): Item {
  const item = kind.find(sql, id);
  if (item === null) {
    throw new Error(`A write to ${kind.table} did not leave a readable item.`);
  }
  return item;
}
