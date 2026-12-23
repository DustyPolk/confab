/**
 * Reminders: the times at which Confab alerts a Member about a Message on
 * their Later list (ADR-0017).
 *
 * A Reminder whose time came is marked as due first, in the transaction that
 * also says whom to alert, and only then is anything sent. So a crash or a
 * repeated alarm can lose an alert, but never sends one twice.
 *
 * Access is checked at that moment. Without it the Reminder is marked all the
 * same and alerts nobody: the entry is hidden, and shows as due if the Member
 * gets back in.
 */
import type { Reminder } from "../../shared/api";
import { formatReminderAlert } from "../../shared/message-alert";
import type { PushPayload } from "../../shared/push";
import type { PushTarget } from "../push/send";
import { checkConversationAccess } from "./conversation-access";
import { hasLaterList } from "./later-list";
import { findMessageById } from "./messages";
import { readAlertConversation, readUserPushTargets } from "./push";
import type { DomainSqlStorage } from "./sql-storage";

/** When the next Reminder comes due, in ms, or null when none is waiting. */
export function nextReminderAtMs(sql: DomainSqlStorage): number | null {
  const { at } = sql
    .exec<{ at: string | null }>(
      "SELECT MIN(remind_at) AS at FROM later_entries WHERE is_due = 0 AND remind_at IS NOT NULL",
    )
    .one();
  return at === null ? null : Date.parse(at);
}

export interface FiredReminder {
  readonly userId: string;
  readonly messageId: string;
  readonly reminder: Reminder;
  readonly alert: PushPayload;
  readonly targets: readonly PushTarget[];
}

/**
 * Marks up to `limit` Reminders whose time has come as due, the longest
 * waiting first, and returns the ones to alert.
 */
export function fireReminders(
  sql: DomainSqlStorage,
  { limit }: { limit: number },
  nowMs: number,
): FiredReminder[] {
  const rows = sql
    .exec<{ user_id: string; message_id: string; remind_at: string }>(
      `SELECT user_id, message_id, remind_at FROM later_entries
        WHERE is_due = 0 AND remind_at <= ?
        ORDER BY remind_at LIMIT ?`,
      new Date(nowMs).toISOString(),
      limit,
    )
    .toArray();
  return rows.flatMap(({ user_id: userId, message_id: messageId, remind_at: at }): FiredReminder[] => {
    sql.exec(
      "UPDATE later_entries SET is_due = 1 WHERE user_id = ? AND message_id = ?",
      userId,
      messageId,
    );
    const alert = hasLaterList(sql, userId) ? buildAlert(sql, userId, messageId, at) : null;
    return alert === null
      ? []
      : [
          {
            userId,
            messageId,
            reminder: { at, due: true },
            alert,
            targets: readUserPushTargets(sql, [userId], nowMs).get(userId) ?? [],
          },
        ];
  });
}

/** What the Reminder says, or null when the Member can't open the Message now. */
function buildAlert(
  sql: DomainSqlStorage,
  userId: string,
  messageId: string,
  at: string,
): PushPayload | null {
  const message = findMessageById(sql, messageId, userId);
  if (
    message === null ||
    message.deletedAt !== null ||
    checkConversationAccess(sql, message.conversationId, userId).status !== "allowed"
  ) {
    return null;
  }
  const conversation = readAlertConversation(sql, message.conversationId);
  if (conversation === null) {
    return null;
  }
  const rootSequence =
    message.rootMessageId === null
      ? null
      : Number(
          sql
            .exec<{ sequence: number }>(
              "SELECT sequence FROM messages WHERE id = ?",
              message.rootMessageId,
            )
            .one().sequence,
        );
  return formatReminderAlert(conversation, message, { at, rootSequence });
}
