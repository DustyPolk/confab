/**
 * Channels and Channel membership against the Workspace DO database.
 *
 * A Channel is a Conversation with an immutable lowercase slug, immutable
 * visibility, and a fixed `#general` marker; Channels are never renamed,
 * archived, or deleted. Channel membership is the access boundary for Channel
 * content, and `#general` membership is automatic for every active Member.
 * Admins have no special Channel-membership authority: every active Member is
 * treated the same here, and callers must run these functions inside a DO
 * transaction.
 */
import { deriveAvatar } from "../../shared/avatar";
import type {
  ChannelSummary,
  ChannelVisibility,
  MemberDirectoryEntry,
} from "../../shared/api";
import type { RateLimitConfig } from "../config";
import { isActiveAdmin, isActiveMember } from "./auth";
import {
  channelCreateRateLimitBucket,
  channelTopicRateLimitBucket,
  consumeRateLimit,
} from "./rate-limit";
import { initializeConversationReadPosition } from "./read-state";
import type { DomainSqlStorage } from "./sql-storage";

type ChannelRow = {
  id: string;
  slug: string;
  visibility: string;
  is_general: number;
  topic: string | null;
  joined: number;
};

/**
 * Public Channels in display order (`#general` first, then slugs A-Z), with
 * joined status derived for the acting Member. Private Channels are never
 * selected.
 */
const PUBLIC_CHANNEL_SELECT = `SELECT
    c.conversation_id AS id,
    c.slug,
    c.visibility,
    c.is_general,
    c.topic,
    EXISTS (
      SELECT 1
        FROM channel_members cm
       WHERE cm.conversation_id = c.conversation_id
         AND cm.user_id = ?
    ) AS joined
  FROM channels c
 WHERE c.visibility = 'public'
 ORDER BY c.is_general DESC, c.slug ASC`;

/**
 * Channels the given User belongs to, in sidebar order (`#general` first, then
 * slugs A-Z), including private Channels they are a member of.
 */
const JOINED_CHANNEL_SELECT = `SELECT
    c.conversation_id AS id,
    c.slug,
    c.visibility,
    c.is_general,
    c.topic,
    1 AS joined
  FROM channel_members cm
  JOIN channels c ON c.conversation_id = cm.conversation_id
 WHERE cm.user_id = ?
 ORDER BY c.is_general DESC, c.slug ASC`;

function toChannelSummary(row: ChannelRow): ChannelSummary {
  return channelSummaryFromRow(row, Number(row.joined) === 1);
}

type ChannelLookupRow = {
  id: string;
  slug: string;
  visibility: string;
  is_general: number;
  topic: string | null;
};

const CHANNEL_LOOKUP_SELECT = `SELECT
    conversation_id AS id,
    slug,
    visibility,
    is_general,
    topic
  FROM channels
 WHERE conversation_id = ?`;

function channelSummaryFromRow(
  row: Pick<ChannelLookupRow, "id" | "slug" | "visibility" | "is_general" | "topic">,
  joined: boolean,
): ChannelSummary {
  return {
    id: row.id,
    slug: row.slug,
    visibility: row.visibility === "private" ? "private" : "public",
    isGeneral: Number(row.is_general) === 1,
    joined,
    topic: row.topic ?? null,
  };
}

function readChannelRow(sql: DomainSqlStorage, channelId: string): ChannelLookupRow | undefined {
  return sql.exec<ChannelLookupRow>(CHANNEL_LOOKUP_SELECT, channelId).toArray()[0];
}

function isChannelMember(sql: DomainSqlStorage, channelId: string, userId: string): boolean {
  const rows = sql
    .exec<{ present: number }>(
      "SELECT 1 AS present FROM channel_members WHERE conversation_id = ? AND user_id = ?",
      channelId,
      userId,
    )
    .toArray();
  return rows.length > 0;
}

/**
 * Deletes one Channel membership row: the one write that leaving, removal,
 * and deactivation share. Read positions, Thread participation, Mentions, and
 * notification preferences stay, as they always have after a leave.
 */
function deleteChannelMembership(sql: DomainSqlStorage, channelId: string, userId: string): void {
  sql.exec(
    "DELETE FROM channel_members WHERE conversation_id = ? AND user_id = ?",
    channelId,
    userId,
  );
}

/**
 * Removes a User from every private Channel they belong to, the same way a
 * removal does. Deactivation calls this, so reactivation never gives a Member
 * back a private Channel; its members must add them again. A Channel whose
 * last member is removed this way keeps its Messages but has no members, as
 * when the last member leaves.
 */
export function removeFromPrivateChannels(sql: DomainSqlStorage, userId: string): void {
  const rows = sql
    .exec<{ id: string }>(
      `SELECT cm.conversation_id AS id
         FROM channel_members cm
         JOIN channels c ON c.conversation_id = cm.conversation_id
        WHERE cm.user_id = ? AND c.visibility = 'private'`,
      userId,
    )
    .toArray();
  for (const row of rows) {
    deleteChannelMembership(sql, row.id, userId);
  }
}

type MemberRow = {
  id: string;
  handle: string;
  display_name: string;
  avatar_id: string | null;
};

function toMemberEntry(row: MemberRow): MemberDirectoryEntry {
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    avatar: deriveAvatar(row.handle, row.display_name, row.avatar_id),
  };
}

/** Active Members of one Channel, email-free and sorted like the picker directory. */
function listActiveChannelMemberEntries(
  sql: DomainSqlStorage,
  channelId: string,
): MemberDirectoryEntry[] {
  return sql
    .exec<MemberRow>(
      `SELECT u.id, u.handle, u.display_name, u.avatar_id
         FROM channel_members cm
         JOIN users u ON u.id = cm.user_id
         JOIN memberships m ON m.user_id = u.id
        WHERE cm.conversation_id = ? AND m.status = 'active'
        ORDER BY u.display_name COLLATE NOCASE ASC, u.handle ASC`,
      channelId,
    )
    .toArray()
    .map(toMemberEntry);
}

export interface ListPublicChannelsInput {
  actingUserId: string;
}

export type ListPublicChannelsResult =
  | { status: "ok"; channels: ChannelSummary[] }
  | { status: "forbidden" };

/**
 * Lists the public Channel directory for an active Member: every public
 * Channel including `#general`, with joined status. Private Channels never
 * appear, even for Members who belong to them; joined private Channels surface
 * only through `/api/conversations`.
 */
export function listPublicChannels(
  sql: DomainSqlStorage,
  input: ListPublicChannelsInput,
): ListPublicChannelsResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rows = sql.exec<ChannelRow>(PUBLIC_CHANNEL_SELECT, input.actingUserId).toArray();
  return { status: "ok", channels: rows.map(toChannelSummary) };
}

/** Lists every Channel the given User belongs to, including private Channels. */
export function listJoinedChannels(sql: DomainSqlStorage, userId: string): ChannelSummary[] {
  return sql
    .exec<ChannelRow>(JOINED_CHANNEL_SELECT, userId)
    .toArray()
    .map(toChannelSummary);
}

export interface CreateChannelInput {
  actingUserId: string;
  /** Conversation ID for the new Channel; a Channel's ID is its Conversation ID. */
  channelId: string;
  /** Validated lowercase slug. */
  slug: string;
  visibility: ChannelVisibility;
  maxAttempts: number;
  windowSeconds: number;
}

export type CreateChannelResult =
  | { status: "created"; channel: ChannelSummary }
  | { status: "forbidden" }
  | { status: "slug_taken" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Atomically creates a public or private Channel (Conversation + Channel +
 * creator membership) for an active Member. Throttled per Member without
 * clearing on success to curb private-slug probing and immutable Channel spam.
 * Slugs are globally unique, case-insensitively (the caller normalizes and the
 * database stores lowercase); `#general` and malformed slugs are refused before
 * this call. The creator is auto-joined to the new Channel and starts at the
 * newest sequence (0), like every other Channel join.
 */
export function createChannel(
  sql: DomainSqlStorage,
  input: CreateChannelInput,
  nowMs: number = Date.now(),
): CreateChannelResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: channelCreateRateLimitBucket(input.actingUserId),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  // Known, accepted limitation: slugs are unique across public and private
  // Channels, so `slug_taken` lets any Member confirm a guessed private slug.
  const existing = sql
    .exec<{ present: number }>("SELECT 1 AS present FROM channels WHERE slug = ?", input.slug)
    .toArray();
  if (existing.length > 0) {
    return { status: "slug_taken" };
  }

  const now = new Date(nowMs).toISOString();
  sql.exec(
    "INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)",
    input.channelId,
    now,
  );
  sql.exec(
    `INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
     VALUES (?, ?, ?, 0, ?)`,
    input.channelId,
    input.slug,
    input.visibility,
    now,
  );
  sql.exec(
    "INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)",
    input.channelId,
    input.actingUserId,
    now,
  );
  // The creator auto-joins and starts at the newest sequence (0 for a brand-new
  // Channel), matching every other Channel join initialization.
  initializeConversationReadPosition(sql, input.channelId, input.actingUserId, nowMs);

  return {
    status: "created",
    channel: {
      id: input.channelId,
      slug: input.slug,
      visibility: input.visibility,
      isGeneral: false,
      joined: true,
      topic: null,
    },
  };
}

export interface JoinChannelInput {
  actingUserId: string;
  channelId: string;
}

export type JoinChannelResult =
  | { status: "joined"; channel: ChannelSummary; changed: boolean }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "general_fixed" };

/**
 * Joins a public Channel as an active Member. Idempotent: joining a Channel
 * the Member already belongs to returns its current summary. `#general` is
 * refused because membership is automatic, and private Channels cannot be
 * self-joined: existing members get an idempotent success, while everyone else
 * receives the same not-found outcome as an unknown Channel so private
 * Channels are never revealed.
 */
export function joinChannel(
  sql: DomainSqlStorage,
  input: JoinChannelInput,
  nowMs: number = Date.now(),
): JoinChannelResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const row = readChannelRow(sql, input.channelId);
  if (row === undefined) {
    return { status: "not_found" };
  }
  if (Number(row.is_general) === 1) {
    return { status: "general_fixed" };
  }
  const alreadyMember = isChannelMember(sql, input.channelId, input.actingUserId);
  if (row.visibility === "private" && !alreadyMember) {
    return { status: "not_found" };
  }
  if (!alreadyMember) {
    sql.exec(
      "INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)",
      input.channelId,
      input.actingUserId,
      new Date(nowMs).toISOString(),
    );
    // Joining starts the Member's read position at the newest Message so prior
    // history is visible but not Unread. Joining an existing membership is
    // idempotent and never resets an advanced position.
    initializeConversationReadPosition(sql, input.channelId, input.actingUserId, nowMs);
  }
  return { status: "joined", channel: channelSummaryFromRow(row, true), changed: !alreadyMember };
}

export interface LeaveChannelInput {
  actingUserId: string;
  channelId: string;
}

export type LeaveChannelResult =
  | { status: "left"; channel: ChannelSummary; changed: boolean }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "general_fixed" };

/**
 * Leaves a Channel as an active Member and drops access immediately. `#general`
 * cannot be left. Leaving is idempotent for public Channels: a Member who no
 * longer belongs (or never joined) receives the Channel summary with
 * `joined: false` and no change is written. Non-members of a private Channel
 * receive the same not-found outcome as an unknown Channel.
 */
export function leaveChannel(sql: DomainSqlStorage, input: LeaveChannelInput): LeaveChannelResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const row = readChannelRow(sql, input.channelId);
  if (row === undefined) {
    return { status: "not_found" };
  }
  if (Number(row.is_general) === 1) {
    return { status: "general_fixed" };
  }
  const alreadyMember = isChannelMember(sql, input.channelId, input.actingUserId);
  if (row.visibility === "private" && !alreadyMember) {
    return { status: "not_found" };
  }
  if (alreadyMember) {
    deleteChannelMembership(sql, input.channelId, input.actingUserId);
  }
  return { status: "left", channel: channelSummaryFromRow(row, false), changed: alreadyMember };
}

export interface ListChannelMembersInput {
  actingUserId: string;
  channelId: string;
}

export type ListChannelMembersResult =
  | { status: "ok"; members: MemberDirectoryEntry[] }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Lists the active Members of a Channel. Only Channel members may read the
 * list. Non-members of a public Channel get `member_required`; non-members of
 * a private Channel get the same `not_found` outcome as an unknown Channel.
 * Emails are never selected, so they cannot leak through this surface.
 */
export function listChannelMembers(
  sql: DomainSqlStorage,
  input: ListChannelMembersInput,
): ListChannelMembersResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const row = readChannelRow(sql, input.channelId);
  if (row === undefined) {
    return { status: "not_found" };
  }
  if (!isChannelMember(sql, input.channelId, input.actingUserId)) {
    return row.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
  }
  return { status: "ok", members: listActiveChannelMemberEntries(sql, input.channelId) };
}

export interface AddChannelMemberInput {
  actingUserId: string;
  channelId: string;
  targetUserId: string;
}

export type AddChannelMemberResult =
  | { status: "added"; member: MemberDirectoryEntry; changed: boolean }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "general_fixed" }
  | { status: "member_not_found" }
  | { status: "member_not_active" };

/**
 * Adds an active Member to a Channel. Any Channel member may add any active
 * Member (including an Admin, who receives no special authority). Adding is
 * idempotent, `#general` membership changes are refused, and non-members of a
 * private Channel receive `not_found` rather than any membership detail.
 */
export function addChannelMember(
  sql: DomainSqlStorage,
  input: AddChannelMemberInput,
  nowMs: number = Date.now(),
): AddChannelMemberResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const row = readChannelRow(sql, input.channelId);
  if (row === undefined) {
    return { status: "not_found" };
  }
  if (Number(row.is_general) === 1) {
    return { status: "general_fixed" };
  }
  if (!isChannelMember(sql, input.channelId, input.actingUserId)) {
    return row.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
  }

  const target = sql
    .exec<MemberRow & { status: string }>(
      `SELECT u.id, u.handle, u.display_name, m.status
         FROM users u
         JOIN memberships m ON m.user_id = u.id
        WHERE u.id = ?`,
      input.targetUserId,
    )
    .toArray()[0];
  if (target === undefined) {
    return { status: "member_not_found" };
  }
  if (target.status !== "active") {
    return { status: "member_not_active" };
  }

  const alreadyMember = isChannelMember(sql, input.channelId, input.targetUserId);
  sql.exec(
    `INSERT OR IGNORE INTO channel_members (conversation_id, user_id, joined_at)
     VALUES (?, ?, ?)`,
    input.channelId,
    input.targetUserId,
    new Date(nowMs).toISOString(),
  );
  if (!alreadyMember) {
    // Being added starts the target Member at the newest sequence; an
    // idempotent add of an existing Member never resets their position.
    initializeConversationReadPosition(sql, input.channelId, input.targetUserId, nowMs);
  }
  return { status: "added", member: toMemberEntry(target), changed: !alreadyMember };
}

export interface RemoveChannelMemberInput {
  actingUserId: string;
  channelId: string;
  targetUserId: string;
}

export type RemoveChannelMemberResult =
  | { status: "removed"; removed: boolean }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "general_fixed" }
  | { status: "member_not_found" };

/**
 * Removes a Member (including the acting Member themselves) from a Channel.
 * Any Channel member may remove any Member; `#general` membership changes are
 * refused; removal drops access immediately and never deletes the User. The
 * operation is idempotent: removing an existing User who is not a Channel
 * member reports `removed: false` without writing. Users are never hard
 * deleted, so an unknown target User is `member_not_found`.
 */
export function removeChannelMember(
  sql: DomainSqlStorage,
  input: RemoveChannelMemberInput,
): RemoveChannelMemberResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const row = readChannelRow(sql, input.channelId);
  if (row === undefined) {
    return { status: "not_found" };
  }
  if (Number(row.is_general) === 1) {
    return { status: "general_fixed" };
  }
  if (!isChannelMember(sql, input.channelId, input.actingUserId)) {
    return row.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
  }

  const target = sql
    .exec<{ id: string }>("SELECT id FROM users WHERE id = ?", input.targetUserId)
    .toArray()[0];
  if (target === undefined) {
    return { status: "member_not_found" };
  }
  const wasMember = isChannelMember(sql, input.channelId, input.targetUserId);
  if (wasMember) {
    deleteChannelMembership(sql, input.channelId, input.targetUserId);
  }
  return { status: "removed", removed: wasMember };
}

export interface UpdateChannelTopicInput {
  actingUserId: string;
  channelId: string;
  /** Validated trimmed topic (1-250 Unicode code points) or null to clear. */
  topic: string | null;
}

export type UpdateChannelTopicResult =
  | { status: "updated"; channel: ChannelSummary; changed: boolean }
  | { status: "forbidden" }
  | { status: "admin_required" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Updates or clears a Channel's topic inside the caller's Workspace DO
 * transaction. Rules:
 * - active Membership is required (`forbidden` otherwise);
 * - per-Member `channelTopic` rate limit is consumed;
 * - `#general` requires active `Admin` authority (`admin_required` for ordinary Members);
 * - all other Channels require active Channel membership (`member_required`
 *   for unjoined public Channels, `not_found` for inaccessible private Channels
 *   with zero Admin override per ADR-0003).
 */
export function updateChannelTopic(
  sql: DomainSqlStorage,
  input: UpdateChannelTopicInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): UpdateChannelTopicResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: channelTopicRateLimitBucket(input.actingUserId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const row = readChannelRow(sql, input.channelId);
  if (row === undefined) {
    return { status: "not_found" };
  }
  if (Number(row.is_general) === 1) {
    if (!isActiveAdmin(sql, input.actingUserId)) {
      return { status: "admin_required" };
    }
  } else if (!isChannelMember(sql, input.channelId, input.actingUserId)) {
    return row.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
  }

  const currentTopic = row.topic ?? null;
  const changed = currentTopic !== input.topic;
  if (changed) {
    sql.exec(
      "UPDATE channels SET topic = ? WHERE conversation_id = ?",
      input.topic,
      input.channelId,
    );
  }
  return {
    status: "updated",
    changed,
    channel: channelSummaryFromRow({ ...row, topic: input.topic }, true),
  };
}
