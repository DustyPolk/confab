/**
 * Channel content: Projects, Whiteboards, and Notes. Callers run these functions
 * inside one DO `transactionSync`. Channel membership is the only access boundary,
 * for reads and writes (ADR-0003).
 *
 * Every request is checked in one order: active Membership, then for a write its
 * throttle, then existence, Channel access, for a write that the Channel is not archived,
 * and the delete rule. Something unknown and
 * something in a private Channel the caller cannot see are both `not_found`.
 *
 * A kind that describes itself as a `ContentKind` gets listing, creating, opening,
 * renaming, and deleting from here. Changes to what is inside it are its own, and start
 * with `admitToContent`. Projects use only the checks: `checkChannelAccess`,
 * `admitToChannel`, `openContent`, `admitToContent`, and `canDelete`.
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

export type Archived = { status: "archived" };

type AllowedChannel = {
  status: "allowed";
  visibility: "public" | "private";
  /** Its members can read what is in it, and change nothing. */
  archived: boolean;
};
type ChannelAccess = AllowedChannel | AccessFailure;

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
    ? { status: "allowed", visibility: access.visibility, archived: access.archived }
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
function admitWrite(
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

/** What the checks need to know about something that is reached by its own ID. */
export interface ContentAccess<Item extends { conversationId: string }> {
  readonly writeBucket: (userId: string) => string;
  /** Checks nothing. */
  find(sql: DomainSqlStorage, id: string): Item | null;
}

type OpenItem<Item> = Omit<AllowedChannel, "status"> & { status: "ok"; item: Item };
export type Opened<Item> = OpenItem<Item> | AccessFailure;

/** What stops every write to what is in an archived Channel. */
function unlessArchived<Access extends { status: string }>(access: Access): Access | Archived {
  return "archived" in access && access.archived === true ? { status: "archived" } : access;
}

/** Opens a Channel to create something in it, which counts against the Member's throttle. */
export function admitToChannel(
  sql: DomainSqlStorage,
  { writeBucket }: Pick<ContentAccess<never>, "writeBucket">,
  input: ChannelRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): ChannelAccess | RateLimited | Archived {
  return (
    admitWrite(sql, input.actingUserId, writeBucket, rateLimit, nowMs) ??
    unlessArchived(checkChannelAccess(sql, input.conversationId, input.actingUserId))
  );
}

/** Opens an item for reading. */
export function openContent<Item extends { conversationId: string }>(
  sql: DomainSqlStorage,
  kind: ContentAccess<Item>,
  { actingUserId, id }: ContentRefInput,
): Opened<Item> {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const item = kind.find(sql, id);
  if (item === null) {
    return { status: "not_found" };
  }
  const access = checkChannelAccess(sql, item.conversationId, actingUserId);
  return access.status === "allowed"
    ? { status: "ok", item, visibility: access.visibility, archived: access.archived }
    : access;
}

/** Opens an item for a write, which counts against the Member's throttle. */
export function admitToContent<Item extends { conversationId: string }>(
  sql: DomainSqlStorage,
  kind: ContentAccess<Item>,
  input: ContentRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): Opened<Item> | RateLimited | Archived {
  return (
    admitWrite(sql, input.actingUserId, kind.writeBucket, rateLimit, nowMs) ??
    unlessArchived(openContent(sql, kind, input))
  );
}

/**
 * Deleting a whole Project, Whiteboard, or Note is limited to its creator, to an Admin
 * in a public Channel, or to any member once the creator has left the Channel.
 */
export function canDelete(
  sql: DomainSqlStorage,
  { item, visibility }: OpenItem<ContentItem>,
  actingUserId: string,
): boolean {
  return (
    item.createdBy.id === actingUserId ||
    (visibility === "public" && isAdmin(sql, actingUserId)) ||
    !isChannelMember(sql, item.conversationId, item.createdBy.id)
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
export interface ContentKind<Item extends ContentItem> extends ContentAccess<Item> {
  /** One row per item, with `id` and `conversation_id`. */
  readonly table: "notes" | "whiteboards";
  readonly limitPerChannel: number;
  /** Oldest first. */
  list(sql: DomainSqlStorage, conversationId: string): Item[];
  insert(sql: DomainSqlStorage, input: CreateContentInput, now: string): void;
  rename(sql: DomainSqlStorage, input: RenameContentInput, now: string): void;
  /** Deletes what is stored for the item outside its row in `table`. */
  deleteInside(sql: DomainSqlStorage, id: string): void;
}

export interface ChannelRefInput {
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
export type WriteContentResult<Item> = 
  | { status: "ok"; item: Item }
  | AccessFailure
  | RateLimited
  | Archived;
export type CreateContentResult<Item> = WriteContentResult<Item> | { status: "limit_reached" };
/** `item` is what was deleted. */
export type DeleteContentResult<Item> = WriteContentResult<Item> | { status: "not_allowed" };

export function listContent<Item extends ContentItem>(
  sql: DomainSqlStorage,
  kind: ContentKind<Item>,
  input: ChannelRefInput,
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
  const access = admitToChannel(sql, kind, input, rateLimit, nowMs);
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
  if (!canDelete(sql, open, input.actingUserId)) {
    return { status: "not_allowed" };
  }
  const { item } = open;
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
