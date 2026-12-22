import { describe, expect, it } from "vitest";

import { FAILURE_CODES, RUN_PROBLEM_CODES, type BackupStatus } from "../../src/shared/backup-status";
import { FAILURE_WORDS, RUN_PROBLEM_WORDS, backupNotices, formatAge, formatBackupSize, formatDuration } from "../../src/web/backup-status-view";

const AT = "2026-12-20T03:00:00.000Z";
const after = (hours: number) => new Date(Date.parse(AT) + hours * 3_600_000).toISOString();

const OK: BackupStatus = {
  schemaVersion: 2,
  updatedAt: AT,
  run: { problems: [] },
  local: { lastAttemptAt: AT, lastOutcome: "ok", failureCode: null, lastSuccessAt: AT, snapshotId: "nightly-2026-12-20", bytes: 1, durationMs: 1, mode: "online", outageMs: 0, onlineFallback: null, savedSnapshot: null },
  destinations: {
    NAS: { lastAttemptAt: AT, lastOutcome: "ok", failureCode: null, lastSuccessAt: AT, snapshotId: "nightly-2026-12-20", bytes: 1, durationMs: 1, resticSnapshot: "abcdef12", lastVerifiedAt: AT },
  },
};

const titles = (status: BackupStatus, now = after(1)) => backupNotices(status, now).map((notice) => `${notice.tone}: ${notice.title}`);

describe("backup status view", () => {
  it("has plain words for exactly the codes in the table", () => {
    expect(Object.keys(FAILURE_WORDS).sort()).toEqual([...FAILURE_CODES].sort());
    expect(Object.keys(RUN_PROBLEM_WORDS).sort()).toEqual([...RUN_PROBLEM_CODES].sort());
  });

  it("is healthy up to 36 hours and stale after", () => {
    expect(titles(OK, after(36))).toEqual(["success: Backups are up to date."]);
    expect(titles(OK, after(36.01))).toEqual(["warning: The last successful backup was 36 hours ago."]);
  });

  it("warns about a last success well ahead of the server's clock, and takes a few minutes for a clock difference", () => {
    const seconds = (value: number) => new Date(Date.parse(AT) - value * 1000).toISOString();
    expect(titles(OK, seconds(300))).toEqual(["success: Backups are up to date."]);
    expect(titles(OK, seconds(301))).toEqual(["warning: The last successful backup is dated in the future."]);
    expect(formatAge(AT, seconds(300))).toBe("just now");
    expect(formatAge(AT, seconds(301))).toBe("in the future");
  });

  it("puts failures first, then staleness, run problems, skipped destinations, and the fallback", () => {
    const status: BackupStatus = {
      ...OK,
      updatedAt: after(48),
      run: { problems: ["settings_invalid"] },
      local: { ...OK.local, lastAttemptAt: after(48), lastOutcome: "failed", failureCode: "copy_failed", onlineFallback: "online_impossible" },
      drills: { NAS: { lastRunAt: after(48), lastOutcome: "failed", failureCode: "download_failed", lastPassedAt: null, lastPassedSnapshotId: null } },
    };
    expect(titles(status, after(49))).toEqual([
      "error: The last backup failed.",
      "error: The restore test of destination NAS failed.",
      "warning: The last successful backup was 2 days ago.",
      "warning: The latest run had a problem.",
      "warning: Not attempted in the latest run: NAS.",
      "warning: The backup also could not be taken while chat was running.",
    ]);
  });

  it("says a snapshot was saved when only a later step failed, and dates it apart from the last success", () => {
    const savedSnapshot = { savedAt: after(48), snapshotId: "nightly-2026-12-22", bytes: 9 };
    const status: BackupStatus = { ...OK, updatedAt: after(48), destinations: {}, local: { ...OK.local, lastAttemptAt: after(48), lastOutcome: "failed", failureCode: "unknown", savedSnapshot } };
    const [error, stale] = backupNotices(status, after(49));
    expect(error!.title).toBe("The last backup saved a snapshot, but a later step failed.");
    expect(stale).toEqual({
      tone: "warning",
      title: "The last successful backup was 2 days ago.",
      detail: "Snapshot nightly-2026-12-22 was saved 1 hour ago, by a run that then failed. Ask whoever runs the server to fix what failed.",
    });
    const never = backupNotices({ ...status, local: { ...status.local, lastSuccessAt: null, snapshotId: null, bytes: null } }, after(49));
    expect(never.map((notice) => notice.detail).join(" ")).not.toContain("nothing to restore from");
    // A later run that saves nothing failed whole.
    expect(titles({ ...status, updatedAt: after(72), local: { ...status.local, lastAttemptAt: after(72), lastOutcome: "failed", failureCode: "copy_failed" } }, after(73))[0]).toBe("error: The last backup failed.");
  });

  it("says without alarm that backups are on this server only when the report names no destination", () => {
    const only: BackupStatus = { ...OK, destinations: {} };
    expect(titles(only)).toEqual(["success: Backups are up to date.", "neutral: Backups are kept on this server only."]);
    expect(titles(OK)).toEqual(["success: Backups are up to date."]);
    // With no backup at all, none is kept anywhere.
    const never: BackupStatus = { ...only, local: { ...OK.local, lastOutcome: "failed", failureCode: "copy_failed", lastSuccessAt: null, snapshotId: null, bytes: null } };
    expect(titles(never)).toEqual(["error: The last backup failed.", "warning: No backup has succeeded yet."]);
  });

  it("says chat was stopped when a run fell back and succeeded", () => {
    const status: BackupStatus = { ...OK, local: { ...OK.local, mode: "quiesced", outageMs: 4200, onlineFallback: "reference_missing" } };
    expect(titles(status)).toEqual(["warning: The backup succeeded, but chat was stopped for 4 seconds to take it."]);
  });

  it("reports a failed destination of the latest run", () => {
    const status: BackupStatus = { ...OK, destinations: { NAS: { ...OK.destinations.NAS!, lastOutcome: "failed", failureCode: "auth_failed" } } };
    expect(titles(status)).toEqual(["error: The copy to destination NAS failed."]);
  });

  it("formats ages, sizes, and durations", () => {
    expect(formatAge(AT, after(0.5))).toBe("30 minutes ago");
    expect(formatAge(AT, after(47))).toBe("47 hours ago");
    expect(formatAge(AT, after(72))).toBe("3 days ago");
    expect([0, 1023, 1024, 5 * 1024 ** 3].map(formatBackupSize)).toEqual(["0 B", "1023 B", "1.0 KB", "5.0 GB"]);
    expect([900, 4200, 600_000].map(formatDuration)).toEqual(["900 ms", "4 seconds", "10 minutes"]);
  });
});
