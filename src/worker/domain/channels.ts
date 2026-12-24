/**
 * Channels and Channel membership against the Workspace DO database.
 *
 * A Channel is a Conversation with a lowercase slug, immutable visibility, and
 * a fixed `#general` marker. Any member may rename or archive any Channel but
 * `#general`; Channels are never deleted. Channel membership is the access boundary for Channel
 * content, and `#general` membership is automatic for every active Member.
 * Admins have no special Channel-membership authority: every active Member is
 * treated the same here, and callers must run these functions inside a DO
 * transaction.
 */
import { isBot, type BotReads } from "../../shared/bots";
import { deriveAvatar } from "../../shared/avatar";
import type {
  ChannelSummary,
  ChannelVisibility,
  MemberDirectoryEntry,
} from "../../shared/api";
import type { RateLimitConfig } from "../config";
import { isActiveAdmin, isActiveMember } from "./auth";
import {
  channelSummaryColumns,
  toChannelSummary,
  type ChannelSummaryColumns,
} from "./channel-summary";
import {
  channelCreateRateLimitBucket,
  channelTopicRateLimitBucket,
  consumeRateLimit,
} from "./rate-limit";
import { initializeConversationReadPosition } from "./read-state";
import type { DomainSqlStorage } from "./sql-storage";

/**
 * How many earlier names of one Channel keep working. Every summary carries them, so
 * they can't pile up without end.
 */
export const MAX_PREVIOUS_CHANNEL_SLUGS = 20;

type ChannelRow = ChannelSummaryColumns & { id: string };

/**
 * Public Channels in display order (`#general` first, then slugs A-Z), with
 * joined status derived for the acting Member. Private Channels are never
 * selected.
 */
const PUBLIC_CHANNEL_SELECT = `SELECT
    c.conversation_id AS id,
    ${channelSummaryColumns("c")},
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
    ${channelSummaryColumns("c")}
  FROM channel_members cm
  JOIN channels c ON c.conversation_id = cm.conversation_id
 WHERE cm.user_id = ?
 ORDER BY c.is_general DESC, c.slug ASC`;

const CHANNEL_LOOKUP_SELECT = `SELECT
    c.conversation_id AS id,
    ${channelSummaryColumns("c")}
  FROM channels c
 WHERE c.conversation_id = ?`;

/** Checks nothing. */
function readChannel(
  sql: DomainSqlStorage,
  channelId: string,
  joined: boolean,
): ChannelSummary | null {
  const row = sql.exec<ChannelRow>(CHANNEL_LOOKUP_SELECT, channelId).toArray()[0];
  return row === undefined ? null : toChannelSummary(row.id, row, joined);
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
    .exec<MemberRow & { bot_reads: BotReads | null }>(
      `SELECT u.id, u.handle, u.display_name, u.avatar_id, b.reads AS bot_reads
         FROM channel_members cm
         JOIN users u ON u.id = cm.user_id
         JOIN memberships m ON m.user_id = u.id
         LEFT JOIN bots b ON b.id = u.id
        WHERE cm.conversation_id = ? AND m.status = 'active'
        ORDER BY u.display_name COLLATE NOCASE ASC, u.handle ASC`,
      channelId,
    )
    .toArray()
    .map((row) => ({
      ...toMemberEntry(row),
      ...(row.bot_reads !== null && { botReads: row.bot_reads }),
    }));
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
  const channels = sql
    .exec<ChannelRow & { joined: number }>(PUBLIC_CHANNEL_SELECT, input.actingUserId)
    .toArray()
    .map((row) => toChannelSummary(row.id, row, Number(row.joined) === 1));
  return { status: "ok", channels };
}

/** Lists every Channel the given User belongs to, including private Channels. */
export function listJoinedChannels(sql: DomainSqlStorage, userId: string): ChannelSummary[] {
  return sql
    .exec<ChannelRow>(JOINED_CHANNEL_SELECT, userId)
    .toArray()
    .map((row) => toChannelSummary(row.id, row, true));
}

/**
 * Whether a Channel has this name now. Earlier names are free to take.
 *
 * Known, accepted limitation: slugs are unique across public and private Channels, so
 * `slug_taken` lets any Member confirm a guessed private slug. Creating and renaming
 * share one throttle to curb that, and a Slack import counts the names that it finds.
 */
export function isSlugTaken(sql: DomainSqlStorage, slug: string): boolean {
  return (
    sql.exec("SELECT 1 AS present FROM channels WHERE slug = ?", slug).toArray().length > 0
  );
}

/**
 * Ends the use of `slug` as an earlier name of other Channels, once a Channel has it.
 * Returns the Channels that lost it. For a private Channel nothing changes: losing the
 * name would tell people outside it that it exists. Its own members' apps prefer the
 * Channel that has the name now, and the others go on to the earlier one.
 */
export function takeOverPreviousSlug(
  sql: DomainSqlStorage,
  { slug, visibility }: Pick<ChannelSummary, "slug" | "visibility">,
): string[] {
  if (visibility === "private") {
    return [];
  }
  return sql
    .exec<{ id: string }>(
      "DELETE FROM channel_previous_slugs WHERE slug = ? RETURNING conversation_id AS id",
      slug,
    )
    .toArray()
    .map(({ id }) => id);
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
  | {
      status: "created";
      channel: ChannelSummary;
      /** Channels whose links with this name now lead to the new Channel. */
      tookSlugFrom: string[];
    }
  | { status: "forbidden" }
  | { status: "slug_taken" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Atomically creates a public or private Channel (Conversation + Channel +
 * creator membership) for an active Member. Throttled per Member without
 * clearing on success to curb private-slug probing and Channel spam.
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
  if (isSlugTaken(sql, input.slug)) {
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
    tookSlugFrom: takeOverPreviousSlug(sql, input),
    channel: {
      id: input.channelId,
      slug: input.slug,
      visibility: input.visibility,
      isGeneral: false,
      joined: true,
      topic: null,
      archivedAt: null,
      previousSlugs: [],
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
  const channel = readChannel(sql, input.channelId, true);
  if (channel === null) {
    return { status: "not_found" };
  }
  if (channel.isGeneral) {
    return { status: "general_fixed" };
  }
  const alreadyMember = isChannelMember(sql, input.channelId, input.actingUserId);
  if (channel.visibility === "private" && !alreadyMember) {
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
  return { status: "joined", channel, changed: !alreadyMember };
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
  const channel = readChannel(sql, input.channelId, true);
  if (channel === null) {
    return { status: "not_found" };
  }
  if (channel.isGeneral) {
    return { status: "general_fixed" };
  }
  const alreadyMember = isChannelMember(sql, input.channelId, input.actingUserId);
  if (channel.visibility === "private" && !alreadyMember) {
    return { status: "not_found" };
  }
  if (alreadyMember) {
    deleteChannelMembership(sql, input.channelId, input.actingUserId);
  }
  return { status: "left", channel: { ...channel, joined: false }, changed: alreadyMember };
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
  const channel = readChannel(sql, input.channelId, true);
  if (channel === null) {
    return { status: "not_found" };
  }
  if (!isChannelMember(sql, input.channelId, input.actingUserId)) {
    return channel.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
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
  | { status: "member_not_active" }
  | { status: "bot_maker_not_in_channel" };

function isMakerInChannel(sql: DomainSqlStorage, channelId: string, botId: string): boolean {
  const bot = sql
    .exec<{ created_by: string }>("SELECT created_by FROM bots WHERE id = ?", botId)
    .toArray()[0];
  return bot !== undefined && isChannelMember(sql, channelId, bot.created_by);
}

/**
 * Adds an active Member to a Channel. Any Channel member may add any active
 * Member (including an Admin, who receives no special authority). Adding is
 * idempotent, `#general` membership changes are refused, and non-members of a
 * private Channel receive `not_found` rather than any membership detail. A bot is
 * added only where its maker is, and may be added to and removed from `#general`.
 */
export function addChannelMember(
  sql: DomainSqlStorage,
  input: AddChannelMemberInput,
  nowMs: number = Date.now(),
): AddChannelMemberResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const channel = readChannel(sql, input.channelId, true);
  if (channel === null) {
    return { status: "not_found" };
  }
  // Everyone is in #general for good, except bots.
  if (channel.isGeneral && !isBot(input.targetUserId)) {
    return { status: "general_fixed" };
  }
  if (!isChannelMember(sql, input.channelId, input.actingUserId)) {
    return channel.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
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
  if (isBot(input.targetUserId) && !isMakerInChannel(sql, input.channelId, input.targetUserId)) {
    return { status: "bot_maker_not_in_channel" };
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
  const channel = readChannel(sql, input.channelId, true);
  if (channel === null) {
    return { status: "not_found" };
  }
  // Everyone is in #general for good, except bots.
  if (channel.isGeneral && !isBot(input.targetUserId)) {
    return { status: "general_fixed" };
  }
  if (!isChannelMember(sql, input.channelId, input.actingUserId)) {
    return channel.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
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
  | { status: "archived" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Updates or clears a Channel's topic inside the caller's Workspace DO
 * transaction. Rules:
 * - active Membership is required (`forbidden` otherwise);
 * - per-Member `channelTopic` rate limit is consumed;
 * - `#general` requires active `Admin` authority (`admin_required` for ordinary Members);
 * - all other Channels require active Channel membership (`member_required`
 *   for unjoined public Channels, `not_found` for inaccessible private Channels
 *   with zero Admin override per ADR-0003);
 * - an archived Channel refuses (`archived`).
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

  const channel = readChannel(sql, input.channelId, true);
  if (channel === null) {
    return { status: "not_found" };
  }
  if (channel.isGeneral) {
    if (!isActiveAdmin(sql, input.actingUserId)) {
      return { status: "admin_required" };
    }
  } else if (!isChannelMember(sql, input.channelId, input.actingUserId)) {
    return channel.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
  }

  if (channel.archivedAt !== null) {
    return { status: "archived" };
  }

  const changed = channel.topic !== input.topic;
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
    channel: { ...channel, topic: input.topic },
  };
}

type ChannelChangeRefusal =
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "general_fixed" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/** What renaming and archiving share: any member may, and never for `#general`. */
function admitToChannelSettings(
  sql: DomainSqlStorage,
  { actingUserId, channelId }: { actingUserId: string; channelId: string },
  bucket: string,
  rateLimit: RateLimitConfig,
  nowMs: number,
): { status: "allowed"; channel: ChannelSummary } | ChannelChangeRefusal {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    { bucket, maxAttempts: rateLimit.maxAttempts, windowSeconds: rateLimit.windowSeconds },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  const channel = readChannel(sql, channelId, true);
  if (channel === null) {
    return { status: "not_found" };
  }
  if (channel.isGeneral) {
    return { status: "general_fixed" };
  }
  if (!isChannelMember(sql, channelId, actingUserId)) {
    return channel.visibility === "private"
      ? { status: "not_found" }
      : { status: "member_required" };
  }
  return { status: "allowed", channel };
}

export interface RenameChannelInput {
  actingUserId: string;
  channelId: string;
  /** Validated lowercase slug. */
  slug: string;
}

export type RenameChannelResult =
  | {
      status: "renamed";
      channel: ChannelSummary;
      changed: boolean;
      /** Other Channels whose links with this name now lead here. */
      tookSlugFrom: string[];
    }
  | { status: "slug_taken" }
  | { status: "archived" }
  | ChannelChangeRefusal;

/**
 * Renames a Channel. Any member may, and an Admin has no more say than others. The old
 * name goes on leading here for those who can open the Channel, until a public Channel
 * takes it. Counts against the same throttle as creating one, because both can tell
 * whether a name is in use.
 */
export function renameChannel(
  sql: DomainSqlStorage,
  input: RenameChannelInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): RenameChannelResult {
  const admitted = admitToChannelSettings(
    sql,
    input,
    channelCreateRateLimitBucket(input.actingUserId),
    rateLimit,
    nowMs,
  );
  if (admitted.status !== "allowed") {
    return admitted;
  }
  const { channel } = admitted;
  if (channel.archivedAt !== null) {
    return { status: "archived" };
  }
  if (channel.slug === input.slug) {
    return { status: "renamed", channel, changed: false, tookSlugFrom: [] };
  }
  if (isSlugTaken(sql, input.slug)) {
    return { status: "slug_taken" };
  }

  sql.exec(
    "UPDATE channels SET slug = ? WHERE conversation_id = ?",
    input.slug,
    input.channelId,
  );
  // Back to a name it had before.
  sql.exec(
    "DELETE FROM channel_previous_slugs WHERE conversation_id = ? AND slug = ?",
    input.channelId,
    input.slug,
  );
  const tookSlugFrom = takeOverPreviousSlug(sql, {
    slug: input.slug,
    visibility: channel.visibility,
  });
  sql.exec(
    "INSERT INTO channel_previous_slugs (conversation_id, slug, until) VALUES (?, ?, ?)",
    input.channelId,
    channel.slug,
    new Date(nowMs).toISOString(),
  );
  sql.exec(
    `DELETE FROM channel_previous_slugs
      WHERE conversation_id = ?
        AND slug NOT IN (
          SELECT slug FROM channel_previous_slugs
           WHERE conversation_id = ?
           ORDER BY until DESC, slug ASC
           LIMIT ?
        )`,
    input.channelId,
    input.channelId,
    MAX_PREVIOUS_CHANNEL_SLUGS,
  );
  return { status: "renamed", channel: requireChannel(sql, input.channelId), changed: true, tookSlugFrom };
}

export interface SetChannelArchivedInput {
  actingUserId: string;
  channelId: string;
  archived: boolean;
}

export type SetChannelArchivedResult =
  | { status: "ok"; channel: ChannelSummary; changed: boolean }
  | ChannelChangeRefusal;

/**
 * Archives a Channel, or brings it back as it was. Any member may do either.
 * Archiving only sets `archived_at`; `checkConversationChangeAccess` and Channel
 * content's `admitToChannel` and `admitToContent` are what make it read-only.
 */
export function setChannelArchived(
  sql: DomainSqlStorage,
  input: SetChannelArchivedInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): SetChannelArchivedResult {
  const admitted = admitToChannelSettings(
    sql,
    input,
    channelTopicRateLimitBucket(input.actingUserId),
    rateLimit,
    nowMs,
  );
  if (admitted.status !== "allowed") {
    return admitted;
  }
  const { channel } = admitted;
  if ((channel.archivedAt !== null) === input.archived) {
    return { status: "ok", channel, changed: false };
  }
  const archivedAt = input.archived ? new Date(nowMs).toISOString() : null;
  sql.exec(
    "UPDATE channels SET archived_at = ? WHERE conversation_id = ?",
    archivedAt,
    input.channelId,
  );
  return { status: "ok", channel: { ...channel, archivedAt }, changed: true };
}

function requireChannel(sql: DomainSqlStorage, channelId: string): ChannelSummary {
  const channel = readChannel(sql, channelId, true);
  if (channel === null) {
    throw new Error("A Channel change did not leave a readable Channel.");
  }
  return channel;
}
