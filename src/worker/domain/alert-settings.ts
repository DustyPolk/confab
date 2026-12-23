/**
 * Each Member's Quiet hours and Pause. They are private: only the Member's own
 * routes, their opening answer, and an event to their own tabs carry them. The
 * push plans read them, and tell nobody. A trigger of Migration 45 keeps them
 * from bots.
 *
 * The caller counts the rate limit and runs these inside one transaction.
 */
import type { AlertSettings } from "../../shared/api";
import { isBot } from "../../shared/bots";
import { NO_ALERT_SETTINGS, PAUSE_MAX_AHEAD_MS, alertsOffUntil } from "../../shared/quiet-hours";
import { isActiveMember } from "./auth";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

type AlertSettingsRow = {
  user_id: string;
  quiet_start: string | null;
  quiet_end: string | null;
  quiet_days: string | null;
  time_zone: string | null;
  paused_until: string | null;
  alerts_on_until: string | null;
};

const toAlertSettings = (row: AlertSettingsRow): AlertSettings => ({
  quietHours:
    row.quiet_start === null
      ? null
      : {
          start: row.quiet_start,
          end: row.quiet_end!,
          days: Array.from(row.quiet_days!, Number),
          timeZone: row.time_zone!,
        },
  pausedUntil: row.paused_until,
  alertsOnUntil: row.alerts_on_until,
});

/** The settings of those of these Members who have any. */
function readSettings(
  sql: DomainSqlStorage,
  userIds: readonly string[],
): Map<string, AlertSettings> {
  const rows = queryInBatches<AlertSettingsRow, string>(sql, userIds, (placeholders, batch) => ({
    query: `SELECT user_id, quiet_start, quiet_end, quiet_days, time_zone, paused_until, alerts_on_until
              FROM alert_settings WHERE user_id IN (${placeholders})`,
    params: batch,
  }));
  return new Map(rows.map((row) => [row.user_id, toAlertSettings(row)]));
}

export const readAlertSettings = (sql: DomainSqlStorage, userId: string): AlertSettings =>
  readSettings(sql, [userId]).get(userId) ?? NO_ALERT_SETTINGS;

/** Those of these Members whose alerts are off at this moment. */
export function listAlertsOff(
  sql: DomainSqlStorage,
  userIds: readonly string[],
  nowMs: number,
): Set<string> {
  const off = new Set<string>();
  for (const [userId, settings] of readSettings(sql, userIds)) {
    if (alertsOffUntil(settings, nowMs) !== null) {
      off.add(userId);
    }
  }
  return off;
}

export type AlertSettingsChange =
  | { readonly kind: "quiet_hours"; readonly quietHours: AlertSettings["quietHours"] }
  | { readonly kind: "pause"; readonly until: string }
  /** Ends a Pause. During Quiet hours, alerts stay on until those end. */
  | { readonly kind: "alerts_on" };

export type ChangeAlertSettingsResult =
  | { status: "ok"; alertSettings: AlertSettings }
  | { status: "invalid_end" }
  | { status: "forbidden" };

function changed(
  { quietHours, pausedUntil }: AlertSettings,
  change: AlertSettingsChange,
  nowMs: number,
): AlertSettings {
  switch (change.kind) {
    case "quiet_hours":
      return { quietHours: change.quietHours, pausedUntil, alertsOnUntil: null };
    case "pause":
      return { quietHours, pausedUntil: change.until, alertsOnUntil: null };
    case "alerts_on": {
      const quietUntil = alertsOffUntil({ ...NO_ALERT_SETTINGS, quietHours }, nowMs);
      return {
        quietHours,
        pausedUntil: null,
        alertsOnUntil: quietUntil === null ? null : new Date(quietUntil).toISOString(),
      };
    }
  }
}

/** Changes the acting Member's own. */
export function changeAlertSettings(
  sql: DomainSqlStorage,
  { userId, change }: { userId: string; change: AlertSettingsChange },
  nowMs: number,
): ChangeAlertSettingsResult {
  if (isBot(userId) || !isActiveMember(sql, userId)) {
    return { status: "forbidden" };
  }
  if (change.kind === "pause") {
    const aheadMs = Date.parse(change.until) - nowMs;
    if (aheadMs <= 0 || aheadMs > PAUSE_MAX_AHEAD_MS) {
      return { status: "invalid_end" };
    }
  }
  const alertSettings = changed(readAlertSettings(sql, userId), change, nowMs);
  const { quietHours, pausedUntil, alertsOnUntil } = alertSettings;
  if (quietHours === null && pausedUntil === null && alertsOnUntil === null) {
    sql.exec("DELETE FROM alert_settings WHERE user_id = ?", userId);
    return { status: "ok", alertSettings };
  }
  sql.exec(
    `INSERT INTO alert_settings
       (user_id, quiet_start, quiet_end, quiet_days, time_zone, paused_until, alerts_on_until, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end,
       quiet_days = excluded.quiet_days, time_zone = excluded.time_zone,
       paused_until = excluded.paused_until, alerts_on_until = excluded.alerts_on_until,
       updated_at = excluded.updated_at`,
    userId,
    quietHours?.start ?? null,
    quietHours?.end ?? null,
    quietHours?.days.join("") ?? null,
    quietHours?.timeZone ?? null,
    pausedUntil,
    alertsOnUntil,
    new Date(nowMs).toISOString(),
  );
  return { status: "ok", alertSettings };
}
