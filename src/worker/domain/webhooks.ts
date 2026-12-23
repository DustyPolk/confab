/**
 * Incoming webhooks against the Workspace DO database (ADR-0015).
 *
 * Callers run these functions inside one DO `transactionSync`. Any member of a Channel manages its
 * webhooks, with the checks that Channel content has.
 *
 * Each webhook has a row in `users`, because every Message needs an author there. It has no
 * Membership and no password, so it can't sign in, be mentioned, or be listed as a person. That row
 * outlives the webhook, and keeps the name on its Messages.
 *
 * An address works only while the Member who made it may post in the Channel. Someone who was removed
 * may still have the address, and must not be able to post with it.
 */
import type { Message } from "../../shared/api";
import { MAX_WEBHOOKS_PER_CHANNEL, type Webhook } from "../../shared/webhooks";
import type { RateLimitConfig } from "../config";
import {
  admitToChannel,
  admitToContent,
  checkChannelAccess,
  isChannelMember,
  toPerson,
  type AccessFailure,
  type Archived,
  type ChannelRefInput,
  type ContentAccess,
  type ContentRefInput,
  type RateLimited,
} from "./channel-content";
import { checkConversationPostAccess } from "./conversation-access";
import { insertMessageInConversation } from "./messages";
import {
  consumeRateLimit,
  webhookPostRateLimitBucket,
  webhookUnknownRateLimitBucket,
  webhookWriteRateLimitBucket,
} from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

/** Not a password hash, so no password matches it. */
export const NO_PASSWORD = "!";

type WebhookRow = {
  id: string;
  conversation_id: string;
  name: string;
  created_at: string;
  creator_id: string;
  creator_handle: string;
  creator_display_name: string;
  creator_avatar_id: string | null;
};

const WEBHOOK_SELECT = `SELECT
    w.id, w.conversation_id, w.created_at,
    a.display_name AS name,
    c.id AS creator_id,
    c.handle AS creator_handle,
    c.display_name AS creator_display_name,
    c.avatar_id AS creator_avatar_id
  FROM webhooks w
  JOIN users a ON a.id = w.id
  JOIN users c ON c.id = w.created_by`;

function toWebhook(sql: DomainSqlStorage, row: WebhookRow): Webhook {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    name: row.name,
    createdBy: toPerson(
      row.creator_id,
      row.creator_handle,
      row.creator_display_name,
      row.creator_avatar_id,
    ),
    createdAt: row.created_at,
    stopped: !isChannelMember(sql, row.conversation_id, row.creator_id),
  };
}

const WEBHOOKS: ContentAccess<Webhook> = {
  writeBucket: webhookWriteRateLimitBucket,
  find(sql, id) {
    const row = sql.exec<WebhookRow>(`${WEBHOOK_SELECT} WHERE w.id = ?`, id).toArray()[0];
    return row === undefined ? null : toWebhook(sql, row);
  },
};

function requireWebhook(sql: DomainSqlStorage, id: string): Webhook {
  const webhook = WEBHOOKS.find(sql, id);
  if (webhook === null) {
    throw new Error("A write to webhooks did not leave a readable webhook.");
  }
  return webhook;
}

export type ListWebhooksResult = { status: "ok"; webhooks: Webhook[] } | AccessFailure;

/** Oldest first. */
export function listWebhooks(sql: DomainSqlStorage, input: ChannelRefInput): ListWebhooksResult {
  const access = checkChannelAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const rows = sql
    .exec<WebhookRow>(
      `${WEBHOOK_SELECT} WHERE w.conversation_id = ? ORDER BY a.created_at, w.id`,
      input.conversationId,
    )
    .toArray();
  return { status: "ok", webhooks: rows.map((row) => toWebhook(sql, row)) };
}

export type WriteWebhookResult =
  | { status: "ok"; webhook: Webhook }
  | AccessFailure
  | RateLimited
  | Archived;
export type CreateWebhookResult = WriteWebhookResult | { status: "limit_reached" };

export interface CreateWebhookInput extends ChannelRefInput {
  id: string;
  name: string;
  tokenHash: string;
}

export function createWebhook(
  sql: DomainSqlStorage,
  input: CreateWebhookInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): CreateWebhookResult {
  const access = admitToChannel(sql, WEBHOOKS, input, rateLimit, nowMs);
  if (access.status !== "allowed") {
    return access;
  }
  const { count } = sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM webhooks WHERE conversation_id = ?",
      input.conversationId,
    )
    .one();
  if (Number(count) >= MAX_WEBHOOKS_PER_CHANNEL) {
    return { status: "limit_reached" };
  }
  const now = new Date(nowMs).toISOString();
  const handle = input.id.toLowerCase();
  sql.exec(
    `INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.id,
    `${handle}@webhook.invalid`,
    handle,
    input.name,
    NO_PASSWORD,
    now,
    now,
  );
  sql.exec(
    `INSERT INTO webhooks (id, conversation_id, token_hash, created_by, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    input.id,
    input.conversationId,
    input.tokenHash,
    input.actingUserId,
    now,
  );
  return { status: "ok", webhook: requireWebhook(sql, input.id) };
}

export interface ReplaceWebhookAddressInput extends ContentRefInput {
  tokenHash: string;
}

/** Gives a webhook a new address, which ends the old one and depends on the Member who asked for it. */
export function replaceWebhookAddress(
  sql: DomainSqlStorage,
  input: ReplaceWebhookAddressInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): WriteWebhookResult {
  const open = admitToContent(sql, WEBHOOKS, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  sql.exec(
    "UPDATE webhooks SET token_hash = ?, created_by = ?, created_at = ? WHERE id = ?",
    input.tokenHash,
    input.actingUserId,
    new Date(nowMs).toISOString(),
    input.id,
  );
  return { status: "ok", webhook: requireWebhook(sql, input.id) };
}

/** Ends a webhook. Its Messages stay. */
export function deleteWebhook(
  sql: DomainSqlStorage,
  input: ContentRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): WriteWebhookResult {
  const open = admitToContent(sql, WEBHOOKS, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  sql.exec("DELETE FROM webhooks WHERE id = ?", input.id);
  return { status: "ok", webhook: open.item };
}

type OpenAddress =
  | { status: "ok" | "archived"; webhookId: string; conversationId: string }
  | { status: "not_found" };

/** What an address leads to. One that stopped answers like one that never existed. */
function openAddress(sql: DomainSqlStorage, tokenHash: string): OpenAddress {
  const row = sql
    .exec<{ id: string; conversation_id: string; created_by: string }>(
      "SELECT id, conversation_id, created_by FROM webhooks WHERE token_hash = ?",
      tokenHash,
    )
    .toArray()[0];
  if (row === undefined) {
    return { status: "not_found" };
  }
  const access = checkConversationPostAccess(sql, row.conversation_id, row.created_by);
  if (access.status !== "allowed" && access.status !== "archived") {
    return { status: "not_found" };
  }
  return {
    status: access.status === "allowed" ? "ok" : "archived",
    webhookId: row.id,
    conversationId: row.conversation_id,
  };
}

export interface AdmitWebhookPostInput {
  tokenHash: string;
  clientIp: string;
}

export type AdmitWebhookPostResult =
  | { status: "ok" }
  | { status: "not_found" }
  | Archived
  | RateLimited;

/** Counts a post before its body is read: for its webhook, or for the sender when there is none. */
export function admitWebhookPost(
  sql: DomainSqlStorage,
  input: AdmitWebhookPostInput,
  limits: { post: RateLimitConfig; unknown: RateLimitConfig },
  nowMs: number,
): AdmitWebhookPostResult {
  const address = openAddress(sql, input.tokenHash);
  const rate = consumeRateLimit(
    sql,
    address.status !== "not_found"
      ? { bucket: webhookPostRateLimitBucket(address.webhookId), ...limits.post }
      : { bucket: webhookUnknownRateLimitBucket(input.clientIp), ...limits.unknown },
    nowMs,
  );
  return rate.allowed
    ? { status: address.status }
    : { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
}

export interface PostWebhookMessageInput {
  tokenHash: string;
  messageId: string;
  body: string;
  /** What the tool calls this delivery, or null when it has no name for it. */
  deliveryId: string | null;
}

export type PostWebhookMessageResult =
  | { status: "created"; message: Message }
  /** The tool sent this delivery before, and its Message was posted then. */
  | { status: "duplicate" }
  | { status: "not_found" }
  | Archived;

/** Posts as the webhook. Access is checked again, since it may have ended while the body was read. */
export function postWebhookMessage(
  sql: DomainSqlStorage,
  input: PostWebhookMessageInput,
  nowMs: number,
): PostWebhookMessageResult {
  const address = openAddress(sql, input.tokenHash);
  if (address.status !== "ok") {
    return { status: address.status };
  }
  const inserted = insertMessageInConversation(
    sql,
    {
      actingUserId: address.webhookId,
      conversationId: address.conversationId,
      rootMessageId: null,
      messageId: input.messageId,
      body: input.body,
      attachmentIds: [],
      clientMessageId: input.deliveryId ?? input.messageId,
      fromWebhook: true,
    },
    nowMs,
  );
  if (inserted.status === "replayed" || inserted.status === "conflict") {
    // A conflict is the same delivery too: its Message was deleted since, or Confab now words it differently.
    return { status: "duplicate" };
  }
  if (inserted.status !== "created") {
    throw new Error(`A webhook's Message was unexpectedly ${inserted.status}.`);
  }
  return inserted;
}
