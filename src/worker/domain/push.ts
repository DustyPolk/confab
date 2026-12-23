/**
 * Push subscriptions and who a new Message alerts.
 *
 * A subscription belongs to the session of the device that made it, so signing
 * out, a password reset, or deactivation stops its notifications with no extra
 * step. Its row goes when the session row is pruned.
 */
import {
  defaultNotificationPreference,
  type ConversationKind,
  type NotificationPreferenceLevel,
} from "../../shared/api";
import {
  buildMessageTargetPath,
  formatMessageAlert,
  messageAlertTag,
  type AlertConversation,
} from "../../shared/message-alert";
import type { PushPayload, PushSubscriptionInput } from "../../shared/push";
import type { VapidKeys } from "../push/crypto";
import type { PushTarget } from "../push/send";
import { listAlertsOff } from "./alert-settings";
import { readConversationMembers } from "./conversation-access";
import { listMarkedUnreadAfter } from "./mark-unread";
import { readMentionedUserIds } from "./mentions";
import { findMessageById } from "./messages";
import { readConversationReadStates, readThreadReadStates } from "./read-state";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

export function readVapidKeys(sql: DomainSqlStorage): VapidKeys | null {
  const row = sql
    .exec<{ public_key: string; private_key: string }>(
      "SELECT public_key, private_key FROM push_server_key WHERE id = 1",
    )
    .toArray()[0];
  return row === undefined ? null : { publicKey: row.public_key, privateKey: row.private_key };
}

/** Stores the server's key pair unless one exists, and returns the stored one. */
export function storeVapidKeys(sql: DomainSqlStorage, keys: VapidKeys, nowMs: number): VapidKeys {
  sql.exec(
    `INSERT INTO push_server_key (id, public_key, private_key, created_at)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    keys.publicKey,
    keys.privateKey,
    new Date(nowMs).toISOString(),
  );
  return readVapidKeys(sql)!;
}

export interface SavePushSubscriptionInput {
  readonly sessionId: string;
  readonly subscription: PushSubscriptionInput;
}

/**
 * Makes `subscription` the one this session's device receives pushes on. A
 * device that changed hands moves to the session that subscribed last. The SPA
 * repeats this on every load, so an unchanged subscription writes nothing.
 */
export function savePushSubscription(
  sql: DomainSqlStorage,
  input: SavePushSubscriptionInput,
  nowMs: number,
): void {
  const { sessionId, subscription } = input;
  const { endpoint, keys } = subscription;
  const current = readPushTarget(sql, sessionId);
  if (
    current !== null &&
    current.endpoint === endpoint &&
    current.p256dh === keys.p256dh &&
    current.auth === keys.auth
  ) {
    return;
  }
  sql.exec("DELETE FROM push_subscriptions WHERE session_id = ? OR endpoint = ?", sessionId, endpoint);
  sql.exec(
    `INSERT INTO push_subscriptions (session_id, endpoint, p256dh, auth, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    sessionId,
    endpoint,
    keys.p256dh,
    keys.auth,
    new Date(nowMs).toISOString(),
  );
}

export function removePushSubscription(sql: DomainSqlStorage, sessionId: string): void {
  sql.exec("DELETE FROM push_subscriptions WHERE session_id = ?", sessionId);
}

export function forgetPushEndpoints(sql: DomainSqlStorage, endpoints: readonly string[]): void {
  queryInBatches<Record<string, never>, string>(sql, endpoints, (placeholders, batch) => ({
    query: `DELETE FROM push_subscriptions WHERE endpoint IN (${placeholders})`,
    params: batch,
  }));
}

/** The device registered for one session, or null. */
export function readPushTarget(sql: DomainSqlStorage, sessionId: string): PushTarget | null {
  return (
    sql
      .exec<{ endpoint: string; p256dh: string; auth: string }>(
        "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE session_id = ?",
        sessionId,
      )
      .toArray()[0] ?? null
  );
}

export interface MessagePushPlan {
  readonly keys: VapidKeys;
  readonly payload: PushPayload;
  readonly targets: readonly PushTarget[];
}

export function readAlertConversation(
  sql: DomainSqlStorage,
  conversationId: string,
): AlertConversation | null {
  const row = sql
    .exec<{ kind: ConversationKind; slug: string | null; is_general: number | null; is_group: number }>(
      `SELECT c.kind, ch.slug, ch.is_general, g.conversation_id IS NOT NULL AS is_group
         FROM conversations c
         LEFT JOIN channels ch ON ch.conversation_id = c.id
         LEFT JOIN group_dms g ON g.conversation_id = c.id
        WHERE c.id = ?`,
      conversationId,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  return {
    id: conversationId,
    kind: row.kind,
    channel: row.slug === null ? null : { slug: row.slug, isGeneral: Number(row.is_general) === 1 },
    dm: Number(row.is_group) === 1 ? { counterpart: null } : null,
  };
}

/** The devices of each of these Members that are signed in and take pushes. */
export function readUserPushTargets(
  sql: DomainSqlStorage,
  userIds: readonly string[],
  nowMs: number,
): Map<string, PushTarget[]> {
  const devices = new Map<string, PushTarget[]>();
  for (const row of queryInBatches<
    { user_id: string; endpoint: string; p256dh: string; auth: string },
    string
  >(sql, userIds, (placeholders, batch) => ({
    query: `SELECT s.user_id, ps.endpoint, ps.p256dh, ps.auth
              FROM sessions s
              JOIN push_subscriptions ps ON ps.session_id = s.id
             WHERE s.user_id IN (${placeholders}) AND s.revoked_at IS NULL AND s.expires_at > ?`,
    params: [...batch, new Date(nowMs).toISOString()],
  }))) {
    const { user_id: userId, ...target } = row;
    devices.set(userId, [...(devices.get(userId) ?? []), target]);
  }
  return devices;
}

/**
 * Resolves which devices a new Message should reach, or null for none. The
 * rules match the page's own alerts (`src/web/browser-alerts.ts`): never the
 * author, nothing from a muted Conversation, everything at `all`, and at
 * `mentions` only a Mention (by Handle or of the whole Channel) or a Reply in a Thread the Member takes
 * part in. A Member who has already read the Message is left alone, also when they marked it
 * unread again. Quiet hours and a Pause hold everything back, Mentions too.
 *
 * It runs some seconds after the send and reads current state, so a Message
 * deleted meanwhile, a lost Channel membership, or an ended session sends nothing.
 */
export function planMessagePush(
  sql: DomainSqlStorage,
  messageId: string,
  nowMs: number,
): MessagePushPlan | null {
  const keys = readVapidKeys(sql);
  const authorId = sql
    .exec<{ author_id: string }>("SELECT author_id FROM messages WHERE id = ?", messageId)
    .toArray()[0]?.author_id;
  if (keys === null || authorId === undefined) {
    return null;
  }
  const message = findMessageById(sql, messageId, authorId);
  if (message === null || message.deletedAt !== null) {
    return null;
  }
  const { conversationId, rootMessageId } = message;
  const conversation = readAlertConversation(sql, conversationId);
  if (conversation === null) {
    return null;
  }

  const candidates = [...readConversationMembers(sql, conversationId).withAccess].filter(
    (userId) => userId !== authorId,
  );
  const devices = readUserPushTargets(sql, candidates, nowMs);
  if (devices.size === 0) {
    return null;
  }

  const userIds = [...devices.keys()];
  const levels = new Map<string, NotificationPreferenceLevel>();
  for (const row of queryInBatches<{ user_id: string; level: NotificationPreferenceLevel }, string>(
    sql,
    userIds,
    (placeholders, batch) => ({
      query: `SELECT user_id, level FROM conversation_notification_preferences
               WHERE user_id IN (${placeholders}) AND conversation_id = ?`,
      params: [...batch, conversationId],
    }),
  )) {
    levels.set(row.user_id, row.level);
  }
  const mentioned = readMentionedUserIds(sql, messageId);
  const readStates = readConversationReadStates(sql, conversationId, userIds);
  const threadStates =
    rootMessageId === null
      ? null
      : readThreadReadStates(sql, conversationId, rootMessageId, userIds);

  const markedUnread = listMarkedUnreadAfter(sql, message);
  const wantedBy = userIds.filter((userId) => {
    const thread = threadStates?.get(userId);
    const level = levels.get(userId) ?? defaultNotificationPreference(conversation.kind);
    const wanted =
      level === "all" ||
      (level === "mentions" && (mentioned.has(userId) || thread?.participant === true));
    const readSequence = thread?.readSequence ?? readStates.get(userId)?.readSequence ?? 0;
    return wanted && readSequence < message.sequence && !markedUnread.has(userId);
  });
  const alertsOff = listAlertsOff(sql, wantedBy, nowMs);
  const targets = wantedBy
    .filter((userId) => !alertsOff.has(userId))
    .flatMap((userId) => devices.get(userId)!);
  if (targets.length === 0) {
    return null;
  }
  return {
    keys,
    payload: {
      ...formatMessageAlert(conversation, message),
      tag: messageAlertTag(message.id),
      path: buildMessageTargetPath(conversation, message),
    },
    targets,
  };
}
