/**
 * Custom statuses: at most one for each active Member, set only by themselves
 * and shown to everyone in the Workspace. Nothing runs when one ends: each read
 * leaves out what has ended. Triggers of Migration 44 keep them from bots, and
 * remove one when its Member is deactivated.
 *
 * The caller counts the rate limit and runs these inside one transaction.
 */
import type { CustomStatus, CustomStatusListResponse } from "../../shared/api";
import { isBot } from "../../shared/bots";
import { CUSTOM_STATUS_MAX_AHEAD_MS } from "../../shared/custom-status";
import { isActiveMember, readUserIdentity, type SessionIdentity } from "./auth";
import type { DomainSqlStorage } from "./sql-storage";

type CustomStatusRow = { emoji: string | null; text: string; ends_at: string | null };

const toCustomStatus = (row: CustomStatusRow): CustomStatus => ({
  emoji: row.emoji,
  text: row.text,
  endsAt: row.ends_at,
});

/** The Custom status of one User, or null when there is none now. */
export function readCustomStatus(
  sql: DomainSqlStorage,
  userId: string,
  nowMs: number,
): CustomStatus | null {
  const row = sql
    .exec<CustomStatusRow>(
      `SELECT emoji, text, ends_at FROM custom_statuses
        WHERE user_id = ? AND (ends_at IS NULL OR ends_at > ?)`,
      userId,
      new Date(nowMs).toISOString(),
    )
    .toArray()[0];
  return row === undefined ? null : toCustomStatus(row);
}

export type ListCustomStatusesResult =
  | ({ status: "ok" } & CustomStatusListResponse)
  | { status: "forbidden" };

/** Everyone's in the Workspace. */
export function listCustomStatuses(
  sql: DomainSqlStorage,
  actingUserId: string,
  nowMs: number,
): ListCustomStatusesResult {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const customStatuses = sql
    .exec<{ user_id: string } & CustomStatusRow>(
      `SELECT user_id, emoji, text, ends_at FROM custom_statuses
        WHERE ends_at IS NULL OR ends_at > ?
        ORDER BY user_id`,
      new Date(nowMs).toISOString(),
    )
    .toArray()
    .map((row) => ({ userId: row.user_id, customStatus: toCustomStatus(row) }));
  return { status: "ok", customStatuses };
}

/** The active Member whose own it is; null for a bot, or without an active Membership. */
const readOwner = (sql: DomainSqlStorage, userId: string): SessionIdentity | null =>
  isBot(userId) || !isActiveMember(sql, userId) ? null : readUserIdentity(sql, userId);

export type SetCustomStatusResult =
  | { status: "ok"; identity: SessionIdentity }
  | { status: "invalid_end" }
  | { status: "forbidden" };

/** Sets the acting Member's own, in place of the one before. */
export function setCustomStatus(
  sql: DomainSqlStorage,
  { userId, customStatus }: { userId: string; customStatus: CustomStatus },
  nowMs: number,
): SetCustomStatusResult {
  const identity = readOwner(sql, userId);
  if (identity === null) {
    return { status: "forbidden" };
  }
  const { emoji, text, endsAt } = customStatus;
  const aheadMs = endsAt === null ? null : Date.parse(endsAt) - nowMs;
  if (aheadMs !== null && (aheadMs <= 0 || aheadMs > CUSTOM_STATUS_MAX_AHEAD_MS)) {
    return { status: "invalid_end" };
  }
  const now = new Date(nowMs).toISOString();
  // Nobody can see an ended one any more, so none is kept for long.
  sql.exec("DELETE FROM custom_statuses WHERE ends_at <= ?", now);
  sql.exec(
    `INSERT INTO custom_statuses (user_id, emoji, text, ends_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       emoji = excluded.emoji, text = excluded.text,
       ends_at = excluded.ends_at, updated_at = excluded.updated_at`,
    userId,
    emoji,
    text,
    endsAt,
    now,
  );
  return { status: "ok", identity };
}

export type ClearCustomStatusResult =
  | { status: "ok"; identity: SessionIdentity; changed: boolean }
  | { status: "forbidden" };

/** Clears the acting Member's own. Clearing none is no error. */
export function clearCustomStatus(
  sql: DomainSqlStorage,
  userId: string,
  nowMs: number,
): ClearCustomStatusResult {
  const identity = readOwner(sql, userId);
  if (identity === null) {
    return { status: "forbidden" };
  }
  const changed = readCustomStatus(sql, userId, nowMs) !== null;
  sql.exec("DELETE FROM custom_statuses WHERE user_id = ?", userId);
  return { status: "ok", identity, changed };
}
