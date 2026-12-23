/**
 * Bots against the Workspace DO database (ADR-0016).
 *
 * Callers run these functions inside one DO `transactionSync`. A bot has a row in `users` and an
 * active Membership, so access checks, Mentions, and Threads work for it as for a person. It is
 * stopped when its Membership is deactivated. The triggers of Migration 37 take it out of Channels
 * then, and whenever its maker leaves one.
 *
 * What a bot does itself takes the hash of its key, and finds the bot in the same transaction as the
 * read or write. So a key that has ended does nothing, whatever was checked before.
 */
import type { Message, ThreadSummary } from "../../shared/api";
import { MAX_BOTS_PER_MEMBER, type Bot, type BotChannel, type BotReads } from "../../shared/bots";
import type { RateLimitConfig } from "../config";
import { isActiveAdmin, isActiveMember } from "./auth";
import { toPerson, type RateLimited } from "./channel-content";
import { listJoinedChannels } from "./channels";
import { checkConversationPostAccess } from "./conversation-access";
import { userHandleExists } from "./invites";
import { joinedChannelIds } from "./members";
import { findMessageAccessRow, insertMessageInConversation, readThreadSummary } from "./messages";
import {
  addReaction,
  removeReaction,
  type AddReactionResult,
  type RemoveReactionResult,
} from "./reactions";
import {
  adminMemberRateLimitBucket,
  botPostRateLimitBucket,
  botWriteRateLimitBucket,
  consumeRateLimit,
} from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";
import {
  addTwoFactorNotice,
  passSecondStep,
  recheckPassword,
  type SecondStepProof,
  type VerifiedPasswordInput,
} from "./two-factor";
import { NO_PASSWORD } from "./webhooks";

type BotRow = {
  id: string;
  created_at: string;
  needs_key: number;
  reads: BotReads;
  handle: string;
  display_name: string;
  avatar_id: string | null;
  creator_id: string;
  creator_handle: string;
  creator_display_name: string;
  creator_avatar_id: string | null;
};

/** Bots that were not stopped. */
const BOT_SELECT = `SELECT
    b.id, b.created_at, b.token_hash IS NULL AS needs_key, b.reads,
    a.handle, a.display_name, a.avatar_id,
    c.id AS creator_id,
    c.handle AS creator_handle,
    c.display_name AS creator_display_name,
    c.avatar_id AS creator_avatar_id
  FROM bots b
  JOIN users a ON a.id = b.id
  JOIN users c ON c.id = b.created_by
  JOIN memberships m ON m.user_id = b.id AND m.status = 'active'`;

const OLDEST_FIRST = "ORDER BY b.created_at, b.id";

function toBot(row: BotRow): Bot {
  return {
    ...toPerson(row.id, row.handle, row.display_name, row.avatar_id),
    createdBy: toPerson(
      row.creator_id,
      row.creator_handle,
      row.creator_display_name,
      row.creator_avatar_id,
    ),
    createdAt: row.created_at,
    needsKey: row.needs_key === 1,
    reads: row.reads,
  };
}

function findBot(sql: DomainSqlStorage, botId: string): Bot | null {
  const row = sql.exec<BotRow>(`${BOT_SELECT} WHERE b.id = ?`, botId).toArray()[0];
  return row === undefined ? null : toBot(row);
}

function requireBot(sql: DomainSqlStorage, botId: string): Bot {
  const bot = findBot(sql, botId);
  if (bot === null) {
    throw new Error("A write to bots did not leave a readable bot.");
  }
  return bot;
}

export type ListBotsResult = { status: "ok"; bots: Bot[] } | { status: "forbidden" };

/** The acting Member's own bots, oldest first. */
export function listBots(sql: DomainSqlStorage, input: { actingUserId: string }): ListBotsResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rows = sql
    .exec<BotRow>(`${BOT_SELECT} WHERE b.created_by = ? ${OLDEST_FIRST}`, input.actingUserId)
    .toArray();
  return { status: "ok", bots: rows.map(toBot) };
}

/** Everyone's bots, for an Admin. It says nothing about the Channels they are in (ADR-0003). */
export function listAllBots(sql: DomainSqlStorage, input: { actingUserId: string }): ListBotsResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rows = sql.exec<BotRow>(`${BOT_SELECT} ${OLDEST_FIRST}`).toArray();
  return { status: "ok", bots: rows.map(toBot) };
}

/** What making a bot or a new key takes, as turning two-factor sign-in off does. */
export interface BotKeyInput extends VerifiedPasswordInput {
  readonly proof: SecondStepProof | null;
  readonly botId: string;
  readonly keyHash: string;
}

interface BotKeyLimits {
  readonly write: RateLimitConfig;
  readonly twoFactorCode: RateLimitConfig;
}

type BotKeyRefusal =
  | { status: "unauthenticated" }
  | { status: "invalid_current_password" }
  | { status: "missing" }
  | { status: "wrong" }
  | { status: "too_many_codes"; retryAfterSeconds: number }
  | RateLimited;

type WrittenBot = { status: "ok"; bot: Bot; usedRecoveryCode: boolean };

export type CreateBotResult =
  | WrittenBot
  | BotKeyRefusal
  | { status: "handle_taken" }
  | { status: "limit_reached" };

export type ReplaceBotKeyResult = WrittenBot | BotKeyRefusal | { status: "not_found" };

/** The password still holds, and the Member may make one more change. */
function admitKeyChange(
  sql: DomainSqlStorage,
  input: BotKeyInput,
  limit: RateLimitConfig,
  nowMs: number,
): BotKeyRefusal | null {
  const refused = recheckPassword(sql, input, nowMs);
  if (refused !== null) {
    return refused;
  }
  const rate = consumeRateLimit(
    sql,
    { bucket: botWriteRateLimitBucket(input.userId), ...limit },
    nowMs,
  );
  return rate.allowed
    ? null
    : { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
}

/**
 * Uses up the code. Call it last of the checks, so that a refusal for another reason costs none.
 */
function passBotSecondStep(
  sql: DomainSqlStorage,
  input: BotKeyInput,
  limit: RateLimitConfig,
  nowMs: number,
): { status: "passed"; usedRecoveryCode: boolean } | BotKeyRefusal {
  const outcome = passSecondStep(sql, input.userId, input.proof, limit, nowMs);
  switch (outcome.status) {
    case "not_on":
      return { status: "passed", usedRecoveryCode: false };
    case "passed": {
      const usedRecoveryCode = outcome.by === "recovery";
      if (usedRecoveryCode) {
        // Rule S15: the Member's other devices hear of every used recovery code.
        addTwoFactorNotice(
          sql,
          { userId: input.userId, kind: "recovery_code_used", sessionId: input.sessionId },
          nowMs,
        );
      }
      return { status: "passed", usedRecoveryCode };
    }
    case "rate_limited":
      return { status: "too_many_codes", retryAfterSeconds: outcome.retryAfterSeconds };
    case "missing":
    case "wrong":
      return outcome;
  }
}

export interface CreateBotInput extends BotKeyInput {
  readonly displayName: string;
  readonly handle: string;
}

/** Makes a bot. It is in no Channel, `#general` included, until someone adds it. */
export function createBot(
  sql: DomainSqlStorage,
  input: CreateBotInput,
  limits: BotKeyLimits,
  nowMs: number,
): CreateBotResult {
  const refused = admitKeyChange(sql, input, limits.write, nowMs);
  if (refused !== null) {
    return refused;
  }
  const { count } = sql
    .exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM (${BOT_SELECT} WHERE b.created_by = ?)`,
      input.userId,
    )
    .one();
  if (Number(count) >= MAX_BOTS_PER_MEMBER) {
    return { status: "limit_reached" };
  }
  if (userHandleExists(sql, input.handle)) {
    return { status: "handle_taken" };
  }
  const second = passBotSecondStep(sql, input, limits.twoFactorCode, nowMs);
  if (second.status !== "passed") {
    return second;
  }
  const workspace = sql.exec<{ id: string }>("SELECT id FROM workspace WHERE singleton = 1").one();
  const now = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.botId,
    `${input.botId.toLowerCase()}@bot.invalid`,
    input.handle,
    input.displayName,
    NO_PASSWORD,
    now,
    now,
  );
  sql.exec(
    `INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
     VALUES (?, ?, 'member', 'active', ?, ?)`,
    input.botId,
    workspace.id,
    now,
    now,
  );
  sql.exec(
    "INSERT INTO bots (id, created_by, token_hash, created_at) VALUES (?, ?, ?, ?)",
    input.botId,
    input.userId,
    input.keyHash,
    now,
  );
  return {
    status: "ok",
    bot: requireBot(sql, input.botId),
    usedRecoveryCode: second.usedRecoveryCode,
  };
}

/** Gives one of the acting Member's running bots a new key, which ends the old one. */
export function replaceBotKey(
  sql: DomainSqlStorage,
  input: BotKeyInput,
  limits: BotKeyLimits,
  nowMs: number,
): ReplaceBotKeyResult {
  const refused = admitKeyChange(sql, input, limits.write, nowMs);
  if (refused !== null) {
    return refused;
  }
  if (findBot(sql, input.botId)?.createdBy.id !== input.userId) {
    return { status: "not_found" };
  }
  const second = passBotSecondStep(sql, input, limits.twoFactorCode, nowMs);
  if (second.status !== "passed") {
    return second;
  }
  sql.exec("UPDATE bots SET token_hash = ? WHERE id = ?", input.keyHash, input.botId);
  return {
    status: "ok",
    bot: requireBot(sql, input.botId),
    usedRecoveryCode: second.usedRecoveryCode,
  };
}

export interface SetBotReadsInput {
  actingUserId: string;
  botId: string;
  reads: BotReads;
}

export type SetBotReadsResult =
  | {
      status: "ok";
      bot: Bot;
      /** The Channels whose member list says what the bot reads. */
      changedChannelIds: string[];
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | RateLimited;

/** Chooses what one of the acting Member's bots reads, from its next read on. */
export function setBotReads(
  sql: DomainSqlStorage,
  input: SetBotReadsInput,
  limit: RateLimitConfig,
  nowMs: number,
): SetBotReadsResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const bucket = botWriteRateLimitBucket(input.actingUserId);
  const rate = consumeRateLimit(sql, { bucket, ...limit }, nowMs);
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  if (findBot(sql, input.botId)?.createdBy.id !== input.actingUserId) {
    return { status: "not_found" };
  }
  sql.exec("UPDATE bots SET reads = ? WHERE id = ?", input.reads, input.botId);
  return {
    status: "ok",
    bot: requireBot(sql, input.botId),
    changedChannelIds: joinedChannelIds(sql, input.botId),
  };
}

export interface StopBotInput {
  actingUserId: string;
  botId: string;
  /** An Admin may stop anyone's bot. Otherwise only its maker may. */
  asAdmin: boolean;
}

export type StopBotResult =
  | {
      status: "ok";
      botId: string;
      /**
       * The Channels whose member list changed. Only for telling those Channels' members: never
       * show it to an Admin (ADR-0003).
       */
      changedChannelIds: string[];
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | RateLimited;

/** Stops a bot for good. Its Messages stay, and its Handle stays used. */
export function stopBot(
  sql: DomainSqlStorage,
  input: StopBotInput,
  limit: RateLimitConfig,
  nowMs: number,
): StopBotResult {
  const allowed = input.asAdmin ? isActiveAdmin : isActiveMember;
  if (!allowed(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const bucket = input.asAdmin ? adminMemberRateLimitBucket : botWriteRateLimitBucket;
  const rate = consumeRateLimit(sql, { bucket: bucket(input.actingUserId), ...limit }, nowMs);
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  const bot = findBot(sql, input.botId);
  if (bot === null || (!input.asAdmin && bot.createdBy.id !== input.actingUserId)) {
    return { status: "not_found" };
  }
  const changedChannelIds = joinedChannelIds(sql, bot.id);
  sql.exec(
    "UPDATE memberships SET status = 'deactivated', updated_at = ? WHERE user_id = ?",
    new Date(nowMs).toISOString(),
    bot.id,
  );
  return { status: "ok", botId: bot.id, changedChannelIds };
}

/** The running bot whose key this is, or null. */
export function findBotByKey(sql: DomainSqlStorage, keyHash: string): string | null {
  return (
    sql
      .exec<{ id: string }>(
        `SELECT b.id
           FROM bots b
           JOIN memberships m ON m.user_id = b.id AND m.status = 'active'
          WHERE b.token_hash = ?`,
        keyHash,
      )
      .toArray()[0]?.id ?? null
  );
}

export type UnknownKey = { status: "unknown_key" };

export type ListBotChannelsResult = { status: "ok"; channels: BotChannel[] } | UnknownKey;

/** The Channels the bot is in that are not archived. */
export function listBotChannels(
  sql: DomainSqlStorage,
  input: { keyHash: string },
): ListBotChannelsResult {
  const botId = findBotByKey(sql, input.keyHash);
  if (botId === null) {
    return { status: "unknown_key" };
  }
  const channels = listJoinedChannels(sql, botId)
    .filter((channel) => channel.archivedAt === null)
    .map((channel) => ({ id: channel.id, name: channel.slug }));
  return { status: "ok", channels };
}

export interface SendBotMessageInput {
  keyHash: string;
  /** Opaque Message ID generated by the Worker for a new Message. */
  messageId: string;
  body: string;
  /** The program's own ID for the Message, or the generated one. */
  clientMessageId: string;
}

type BotSendRefusal =
  | UnknownKey
  | RateLimited
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "archived" }
  | { status: "conflict" };

export type SendBotMessageResult =
  | { status: "created" | "replayed"; message: Message }
  | BotSendRefusal;

export type SendBotReplyResult =
  | { status: "created" | "replayed"; message: Message; thread: ThreadSummary }
  | BotSendRefusal
  | { status: "message_not_found" }
  | { status: "message_deleted" };

/** The bot with this key, with one post counted against it. */
function admitBotPost(
  sql: DomainSqlStorage,
  keyHash: string,
  limit: RateLimitConfig,
  nowMs: number,
): { status: "ok"; botId: string } | UnknownKey | RateLimited {
  const botId = findBotByKey(sql, keyHash);
  if (botId === null) {
    return { status: "unknown_key" };
  }
  const rate = consumeRateLimit(sql, { bucket: botPostRateLimitBucket(botId), ...limit }, nowMs);
  return rate.allowed
    ? { status: "ok", botId }
    : { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
}

/** Why a bot may not post there. A bot is in no DM, so one answers like an unknown Channel. */
function postRefusal(
  sql: DomainSqlStorage,
  conversationId: string,
  botId: string,
): { status: "not_found" | "member_required" | "archived" } | null {
  const access = checkConversationPostAccess(sql, conversationId, botId);
  switch (access.status) {
    case "allowed":
      return null;
    case "member_required":
    case "archived":
      return { status: access.status };
    default:
      return { status: "not_found" };
  }
}

/** Posts a Message as the bot. No `onlineUserIds`, so `@channel` and `@here` alert nobody. */
export function sendBotMessage(
  sql: DomainSqlStorage,
  input: SendBotMessageInput & { conversationId: string },
  limit: RateLimitConfig,
  nowMs: number,
): SendBotMessageResult {
  const admitted = admitBotPost(sql, input.keyHash, limit, nowMs);
  if (admitted.status !== "ok") {
    return admitted;
  }
  const refused = postRefusal(sql, input.conversationId, admitted.botId);
  if (refused !== null) {
    return refused;
  }
  const inserted = insertMessageInConversation(
    sql,
    {
      actingUserId: admitted.botId,
      conversationId: input.conversationId,
      rootMessageId: null,
      messageId: input.messageId,
      body: input.body,
      attachmentIds: [],
      clientMessageId: input.clientMessageId,
    },
    nowMs,
  );
  switch (inserted.status) {
    case "created":
    case "replayed":
    case "conflict":
      return inserted;
    default:
      throw new Error(`A bot's Message was unexpectedly ${inserted.status}.`);
  }
}

/** Replies as the bot in the Thread of a Message. A Reply's ID leads to the Thread it is in. */
export function sendBotReply(
  sql: DomainSqlStorage,
  input: SendBotMessageInput & { threadMessageId: string },
  limit: RateLimitConfig,
  nowMs: number,
): SendBotReplyResult {
  const admitted = admitBotPost(sql, input.keyHash, limit, nowMs);
  if (admitted.status !== "ok") {
    return admitted;
  }
  const target = findMessageAccessRow(sql, input.threadMessageId);
  if (target === null) {
    return { status: "message_not_found" };
  }
  const conversationId = target.conversation_id;
  const refused = postRefusal(sql, conversationId, admitted.botId);
  if (refused !== null) {
    return refused.status === "not_found" ? { status: "message_not_found" } : refused;
  }
  const rootMessageId = target.root_message_id ?? target.id;
  const inserted = insertMessageInConversation(
    sql,
    {
      actingUserId: admitted.botId,
      conversationId,
      rootMessageId,
      rootDeleted: findMessageAccessRow(sql, rootMessageId)?.deleted_at !== null,
      messageId: input.messageId,
      body: input.body,
      attachmentIds: [],
      clientMessageId: input.clientMessageId,
    },
    nowMs,
  );
  switch (inserted.status) {
    case "created":
    case "replayed":
      return { ...inserted, thread: readThreadSummary(sql, conversationId, rootMessageId) };
    case "conflict":
    case "message_deleted":
      return { status: inserted.status };
    default:
      throw new Error(`A bot's Reply was unexpectedly ${inserted.status}.`);
  }
}

export interface BotReactionInput {
  keyHash: string;
  messageId: string;
  emoji: string;
}

function reactAsBot<T>(
  sql: DomainSqlStorage,
  { keyHash, ...input }: BotReactionInput,
  react: (input: { actingUserId: string; messageId: string; emoji: string }) => T,
): T | UnknownKey {
  const botId = findBotByKey(sql, keyHash);
  return botId === null ? { status: "unknown_key" } : react({ ...input, actingUserId: botId });
}

/** Adds the bot's Reaction, under the Reaction limit that people have, counted for the bot. */
export function addBotReaction(
  sql: DomainSqlStorage,
  input: BotReactionInput,
  limit: RateLimitConfig,
  nowMs: number,
): AddReactionResult | UnknownKey {
  return reactAsBot(sql, input, (reaction) => addReaction(sql, reaction, limit, nowMs));
}

export function removeBotReaction(
  sql: DomainSqlStorage,
  input: BotReactionInput,
  limit: RateLimitConfig,
  nowMs: number,
): RemoveReactionResult | UnknownKey {
  return reactAsBot(sql, input, (reaction) => removeReaction(sql, reaction, limit, nowMs));
}
