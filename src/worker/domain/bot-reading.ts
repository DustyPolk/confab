/**
 * What a bot reads, against the Workspace DO database (ADR-0016).
 *
 * How far a bot has read is its read position in each Channel, which starts at the newest Message when
 * it is added. A read moves nothing. The bot confirms what it handled by sending the cursor of that read
 * with its next one, so a bot that stopped halfway gets the same Messages again.
 *
 * With `mentions`, a bot reads the Threads it takes part in and nothing else. A Mention by Handle makes
 * it take part; `@channel` and `@here` don't.
 */
import type { BotReadMessage } from "../../shared/bots";
import { isImportedMessage } from "../../shared/slack-import";
import { isBot } from "../../shared/bots";
import { isWebhookAuthor } from "../../shared/webhooks";
import type { RateLimitConfig } from "../config";
import { findBotByKey, type UnknownKey } from "./bots";
import type { RateLimited } from "./channel-content";
import { checkConversationAccess } from "./conversation-access";
import { findMessageAccessRow } from "./messages";
import { botReadRateLimitBucket, consumeRateLimit } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

const MAX_UPDATES = 50;
const MAX_THREAD_REPLIES = 200;

/** For each Channel, the sequence up to which the bot has handled everything. */
export type BotCursor = Readonly<Record<string, number>>;

type BotMessageRow = {
  id: string;
  conversation_id: string;
  sequence: number;
  root_message_id: string | null;
  body: string;
  created_at: string;
  author_id: string;
  handle: string;
  display_name: string;
  mentions_bot: number;
};

/** Whether the bot `b` may read the Message `m` of a Channel it is in. */
const MAY_READ = `(b.reads = 'all' OR EXISTS (
    SELECT 1 FROM thread_participants tp
     WHERE tp.root_message_id = COALESCE(m.root_message_id, m.id) AND tp.user_id = b.id
  ))`;

/** The one parameter is the bot's ID. */
const MESSAGE_SELECT = `SELECT
    m.id, m.conversation_id, m.sequence, m.root_message_id, m.body, m.created_at,
    m.author_id, a.handle, a.display_name,
    EXISTS (
      SELECT 1 FROM message_mentions mm
       WHERE mm.message_id = m.id AND mm.mentioned_user_id = b.id AND mm.by_handle = 1
    ) AS mentions_bot
  FROM messages m
  JOIN bots b ON b.id = ?
  JOIN users a ON a.id = m.author_id`;

function toBotReadMessage(row: BotMessageRow): BotReadMessage {
  return {
    id: row.id,
    channelId: row.conversation_id,
    threadId: row.root_message_id,
    author: {
      id: row.author_id,
      handle: row.handle,
      displayName: row.display_name,
      kind: isBot(row.author_id) ? "bot" : isWebhookAuthor(row.author_id) ? "webhook" : "person",
    },
    text: row.body,
    createdAt: row.created_at,
    mentionsBot: row.mentions_bot === 1,
    fromSlack: isImportedMessage(row.id),
  };
}

function admitBotRead(
  sql: DomainSqlStorage,
  keyHash: string,
  limit: RateLimitConfig,
  nowMs: number,
): { status: "ok"; botId: string } | UnknownKey | RateLimited {
  const botId = findBotByKey(sql, keyHash);
  if (botId === null) {
    return { status: "unknown_key" };
  }
  const rate = consumeRateLimit(sql, { bucket: botReadRateLimitBucket(botId), ...limit }, nowMs);
  return rate.allowed
    ? { status: "ok", botId }
    : { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
}

/** The bots that a new Message is news for. */
export function listBotReaders(sql: DomainSqlStorage, messageId: string): string[] {
  return sql
    .exec<{ id: string }>(
      `SELECT b.id
         FROM messages m
         JOIN bots b ON b.id <> m.author_id
         JOIN channel_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = b.id
        WHERE m.id = ? AND ${MAY_READ}`,
      messageId,
    )
    .toArray()
    .map(({ id }) => id);
}

export type ReadBotUpdatesResult =
  | { status: "ok"; messages: BotReadMessage[]; cursor: BotCursor }
  | UnknownKey;

/** What is new for the bot, in every Channel it is in now. Writes nothing. */
export function readBotUpdates(sql: DomainSqlStorage, keyHash: string): ReadBotUpdatesResult {
  const botId = findBotByKey(sql, keyHash);
  if (botId === null) {
    return { status: "unknown_key" };
  }
  const behind = sql
    .exec<{ id: string; read_sequence: number; last_sequence: number }>(
      `SELECT c.id, p.read_sequence, c.last_sequence
         FROM channel_members cm
         JOIN conversations c ON c.id = cm.conversation_id
         JOIN conversation_read_positions p
           ON p.conversation_id = cm.conversation_id AND p.user_id = cm.user_id
        WHERE cm.user_id = ? AND c.last_sequence > p.read_sequence
        ORDER BY c.id`,
      botId,
    )
    .toArray();
  const messages: BotReadMessage[] = [];
  const cursor: Record<string, number> = {};
  for (const channel of behind) {
    const room = MAX_UPDATES - messages.length;
    const rows = sql
      .exec<BotMessageRow>(
        `${MESSAGE_SELECT}
         WHERE m.conversation_id = ? AND m.sequence > ?
           AND m.author_id <> b.id AND m.deleted_at IS NULL AND ${MAY_READ}
         ORDER BY m.sequence
         LIMIT ?`,
        botId,
        channel.id,
        channel.read_sequence,
        room,
      )
      .toArray();
    messages.push(...rows.map(toBotReadMessage));
    if (rows.length === room) {
      cursor[channel.id] = rows[rows.length - 1]!.sequence;
      break;
    }
    // Also past what the bot may not read, so that it isn't looked at again.
    cursor[channel.id] = channel.last_sequence;
  }
  return { status: "ok", messages, cursor };
}

/**
 * Starts a request for updates: counts it, and moves the bot past what it handled. A position never
 * moves back, or past the newest Message, whatever the cursor says.
 */
export function confirmBotUpdates(
  sql: DomainSqlStorage,
  input: { keyHash: string; handled: BotCursor },
  limit: RateLimitConfig,
  nowMs: number,
): { status: "ok"; botId: string } | UnknownKey | RateLimited {
  const admitted = admitBotRead(sql, input.keyHash, limit, nowMs);
  if (admitted.status !== "ok") {
    return admitted;
  }
  // By the bot's Channels, because a cursor can name any number of others.
  const channels = sql
    .exec<{ id: string }>(
      "SELECT conversation_id AS id FROM channel_members WHERE user_id = ?",
      admitted.botId,
    )
    .toArray();
  const handled = new Map(Object.entries(input.handled));
  for (const { id: channelId } of channels) {
    const sequence = handled.get(channelId);
    if (sequence === undefined) {
      continue;
    }
    sql.exec(
      `UPDATE conversation_read_positions
          SET read_sequence = MIN(?1, (SELECT last_sequence FROM conversations WHERE id = ?2)),
              read_revision = read_revision + 1,
              updated_at = ?3
        WHERE conversation_id = ?2 AND user_id = ?4 AND read_sequence < ?1`,
      sequence,
      channelId,
      new Date(nowMs).toISOString(),
      admitted.botId,
    );
  }
  return admitted;
}

export type ReadBotThreadResult =
  | { status: "ok"; messages: BotReadMessage[] }
  | { status: "message_not_found" }
  | UnknownKey
  | RateLimited;

/** A Thread the bot may read, by the ID of any Message in it: its root and its newest Replies. */
export function readBotThread(
  sql: DomainSqlStorage,
  input: { keyHash: string; messageId: string },
  limit: RateLimitConfig,
  nowMs: number,
): ReadBotThreadResult {
  const admitted = admitBotRead(sql, input.keyHash, limit, nowMs);
  if (admitted.status !== "ok") {
    return admitted;
  }
  const { botId } = admitted;
  const message = findMessageAccessRow(sql, input.messageId);
  if (
    message === null ||
    checkConversationAccess(sql, message.conversation_id, botId).status !== "allowed"
  ) {
    return { status: "message_not_found" };
  }
  const rootMessageId = message.root_message_id ?? message.id;
  const mayRead = sql
    .exec(`SELECT 1 FROM messages m JOIN bots b ON b.id = ? WHERE m.id = ? AND ${MAY_READ}`, botId, message.id)
    .toArray();
  if (mayRead.length === 0) {
    return { status: "message_not_found" };
  }
  const root = sql
    .exec<BotMessageRow>(
      `${MESSAGE_SELECT} WHERE m.id = ? AND m.deleted_at IS NULL`,
      botId,
      rootMessageId,
    )
    .toArray();
  const replies = sql
    .exec<BotMessageRow>(
      `${MESSAGE_SELECT}
        WHERE m.conversation_id = ? AND m.root_message_id = ? AND m.deleted_at IS NULL
        ORDER BY m.sequence DESC LIMIT ?`,
      botId,
      message.conversation_id,
      rootMessageId,
      MAX_THREAD_REPLIES,
    )
    .toArray();
  return { status: "ok", messages: [...root, ...replies.reverse()].map(toBotReadMessage) };
}
