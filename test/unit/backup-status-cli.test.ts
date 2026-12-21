import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RUN_PROBLEM_HINTS, RUN_PROBLEM_CODES, buildStatus, formatStatus, recordDrillRun } from "../../scripts/lib/backup-status.mjs";

const earlier = "2026-12-18T03:00:10.000Z";
const now = "2026-12-20T03:00:10.000Z";

function sample() {
  const first = buildStatus({
    previous: null,
    now: earlier,
    local: { outcome: "ok", snapshotId: "nightly-2026-12-18", bytes: 4096, durationMs: 1, mode: "quiesced", outageMs: 900, onlineFallback: "online_impossible" },
    attempts: [{ id: "NAS", outcome: "ok", snapshotId: "nightly-2026-12-18", bytes: 1, durationMs: 1, resticSnapshot: "abcdef12", verifiedAt: earlier }],
    configuredIds: ["NAS"],
  });
  const next = buildStatus({ previous: first, now, local: { outcome: "failed", failureCode: "copy_failed", durationMs: 1 }, attempts: [], configuredIds: ["NAS"], problems: ["settings_invalid"] });
  return recordDrillRun({ previous: next, now, id: "NAS", outcome: "failed", failureCode: "download_failed" })!;
}

describe("backup:status", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "confab-backup-status-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const run = () => spawnSync(process.execPath, ["scripts/backup-status.mjs"], { encoding: "utf8", env: { ...process.env, CONFAB_BACKUP_DIR: tmp } });

  it("says in words what failed, what was not attempted, and that the last success is old", () => {
    const text = formatStatus(sample(), Date.parse("2026-12-20T04:00:10.000Z"));
    expect(text).toContain("Problem with the run, settings_invalid: a backup setting is not valid");
    expect(text).toContain("WARNING: no local backup has succeeded in the last 36 hours.");
    expect(text).toContain("Local snapshot: FAILED, copy_failed:");
    expect(text).toContain("last success:  2026-12-18T03:00:10.000Z (2 days ago), nightly-2026-12-18, 4096 bytes");
    expect(text).toContain("Destination NAS: NOT ATTEMPTED in the latest run; its last attempt: ok");
    expect(text).toContain("restore drill: FAILED, download_failed:");
    expect(text).toContain("drill passed:  never");
  });

  it("names a snapshot saved before a later step failed with its own time, never beside the last success", () => {
    const status = buildStatus({
      previous: sample(),
      now,
      local: { outcome: "failed", failureCode: "unknown", durationMs: 1, committed: { snapshotId: "nightly-2026-12-20", bytes: 5000 } },
      attempts: [],
      configuredIds: ["NAS"],
    });
    const text = formatStatus(status, Date.parse("2026-12-20T04:00:10.000Z"));
    expect(text).toContain("Local snapshot: FAILED after saving nightly-2026-12-20, unknown:");
    expect(text).toContain("last success:  2026-12-18T03:00:10.000Z (2 days ago), nightly-2026-12-18, 4096 bytes");
    expect(text).toContain("saved since:   2026-12-20T03:00:10.000Z (1 h ago), nightly-2026-12-20, 5000 bytes, by a run that then failed");
    expect(text).toContain("WARNING: no local backup has succeeded in the last 36 hours. A run that then failed did save nightly-2026-12-20 at 2026-12-20T03:00:10.000Z (1 h ago).");
  });

  it("warns that a last success ahead of the clock has no known age", () => {
    const status = buildStatus({ previous: null, now, local: { outcome: "ok", snapshotId: "nightly-2026-12-20", bytes: 1, durationMs: 1, mode: "online", outageMs: 0 }, attempts: [], configuredIds: [] });
    const text = formatStatus(status, Date.parse(now) - 3 * 3_600_000);
    expect(text).toContain("WARNING: the last local success is dated in the future");
    expect(text).toContain(`last success:  ${now} (3 h ahead of this clock)`);
    expect(formatStatus(status, Date.parse(now) - 60_000)).not.toContain("WARNING");
  });

  it("shows a fallback and a drill of a destination with no upload", () => {
    const status = recordDrillRun({
      previous: buildStatus({ previous: null, now, local: { outcome: "ok", snapshotId: "nightly-2026-12-20", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 900, onlineFallback: "online_impossible" }, attempts: [], configuredIds: [] }),
      now,
      id: "NAS",
      outcome: "ok",
      snapshotId: "nightly-2026-12-20",
    })!;
    const text = formatStatus(status, Date.parse(now));
    expect(text).not.toContain("WARNING");
    expect(text).toContain("method:        quiesced, chat stopped for 900 ms");
    expect(text).toContain("fallback:      not taken online, online_impossible:");
    expect(text).toContain("Destination NAS: no upload recorded");
  });

  it("has a hint for every run problem", () => {
    expect(Object.keys(RUN_PROBLEM_HINTS).sort()).toEqual([...RUN_PROBLEM_CODES].sort());
  });

  it("prints the file, and exits 1 when there is none or it cannot be read as a status", () => {
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("does not exist") });
    fs.writeFileSync(path.join(tmp, "status.json"), "{}");
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("not a status.json") });
    fs.writeFileSync(path.join(tmp, "status.json"), JSON.stringify(sample()));
    expect(run()).toMatchObject({ status: 0, stdout: expect.stringContaining("Destination NAS") });
  });
});
