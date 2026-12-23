/** Quiet hours and Pause as they are stored: whose they are, and what changes what. */
import type { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import type { QuietHours } from "../../src/shared/api";
import { NO_ALERT_SETTINGS, PAUSE_MAX_AHEAD_MS } from "../../src/shared/quiet-hours";
import {
  changeAlertSettings,
  listAlertsOff,
  readAlertSettings,
  type AlertSettingsChange,
} from "../../src/worker/domain/alert-settings";
import type { DomainSqlStorage } from "../../src/worker/domain/sql-storage";
import { domainSql, openMigrated } from "./support/migrated-sqlite";

const NIGHT = Date.parse("2026-12-23T23:00:00.000Z");
const NOON = Date.parse("2026-12-23T12:00:00.000Z");
const NOW = new Date(NOON).toISOString();
const MORNING = "2026-12-24T07:00:00.000Z";
const quietHours: QuietHours = {
  start: "22:00",
  end: "07:00",
  days: [0, 1, 2, 3, 4, 5, 6],
  timeZone: "UTC",
};

let db: DatabaseSync;
let sql: DomainSqlStorage;

beforeEach(() => {
  db = openMigrated();
  sql = domainSql(db);
  db.exec(`
    INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_test', 'Quiet', '${NOW}', '${NOW}');
    INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
      ('usr_ada', 'ada@example.test', 'ada', 'Ada', 'hash', '${NOW}', '${NOW}'),
      ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash', '${NOW}', '${NOW}'),
      ('usr_old', 'old@example.test', 'old', 'Old', 'hash', '${NOW}', '${NOW}'),
      ('bot_helper', 'bot_helper@bot.invalid', 'helper', 'Helper', '!', '${NOW}', '${NOW}');
    INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
      ('usr_ada', 'wsp_test', 'admin', 'active', '${NOW}', '${NOW}'),
      ('usr_bob', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}'),
      ('usr_old', 'wsp_test', 'member', 'deactivated', '${NOW}', '${NOW}'),
      ('bot_helper', 'wsp_test', 'member', 'active', '${NOW}', '${NOW}');
    INSERT INTO bots (id, created_by, token_hash, created_at)
      VALUES ('bot_helper', 'usr_ada', '${"k".repeat(64)}', '${NOW}');`);
});

const change = (wanted: AlertSettingsChange, nowMs = NOON, userId = "usr_bob") =>
  changeAlertSettings(sql, { userId, change: wanted }, nowMs);
const pause = (until: string, nowMs = NOON) => change({ kind: "pause", until }, nowMs);
const bobs = () => readAlertSettings(sql, "usr_bob");
const off = (nowMs: number) => [...listAlertsOff(sql, ["usr_ada", "usr_bob"], nowMs)];

describe("the stored settings", () => {
  it("hold one Member's Quiet hours, and nobody else's alerts", () => {
    expect(bobs()).toEqual(NO_ALERT_SETTINGS);
    expect(change({ kind: "quiet_hours", quietHours })).toEqual({
      status: "ok",
      alertSettings: { ...NO_ALERT_SETTINGS, quietHours },
    });
    expect(bobs().quietHours).toEqual(quietHours);
    expect(off(NIGHT)).toEqual(["usr_bob"]);
    expect(off(NOON)).toEqual([]);
    expect(change({ kind: "quiet_hours", quietHours: null }).status).toBe("ok");
    expect(off(NIGHT)).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM alert_settings").get()).toEqual({ n: 0 });
  });

  it("hold a Pause beside Quiet hours, and turning alerts on ends it", () => {
    const until = "2026-12-23T13:00:00.000Z";
    change({ kind: "quiet_hours", quietHours });
    pause(until);
    expect(bobs()).toEqual({ quietHours, pausedUntil: until, alertsOnUntil: null });
    expect(off(NOON)).toEqual(["usr_bob"]);
    change({ kind: "alerts_on" });
    expect(bobs()).toEqual({ ...NO_ALERT_SETTINGS, quietHours });
    expect(off(NOON)).toEqual([]);
  });

  it("turn alerts on during Quiet hours until those end, or until a new choice", () => {
    change({ kind: "quiet_hours", quietHours });
    change({ kind: "alerts_on" }, NIGHT);
    expect(bobs().alertsOnUntil).toBe(MORNING);
    expect(off(NIGHT)).toEqual([]);
    expect(off(NIGHT + 24 * 3_600_000)).toEqual(["usr_bob"]);
    change({ kind: "quiet_hours", quietHours }, NIGHT);
    expect(off(NIGHT)).toEqual(["usr_bob"]);
  });

  it("refuse a Pause in the past or too far ahead", () => {
    expect(pause(NOW).status).toBe("invalid_end");
    const ahead = (ms: number) => pause(new Date(NOON + PAUSE_MAX_AHEAD_MS + ms).toISOString()).status;
    expect(ahead(1)).toBe("invalid_end");
    expect(ahead(0)).toBe("ok");
  });

  it("are not for bots or deactivated Members", () => {
    for (const userId of ["bot_helper", "usr_old", "usr_nobody"]) {
      expect(change({ kind: "quiet_hours", quietHours }, NOON, userId).status).toBe("forbidden");
    }
    expect(() =>
      db.exec(`INSERT INTO alert_settings (user_id, updated_at) VALUES ('bot_helper', '${NOW}')`),
    ).toThrow(/bot/);
  });
});
