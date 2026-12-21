import { describe, expect, it } from "vitest";

import { BackupFailure, FAILURE_HINTS, ONLINE_FAILURE_CODES, buildStatus, localFailureCode, parseStatus, pingUrlFor, recordDrillRun, savedInLatestRun } from "../../scripts/lib/backup-status.mjs";

describe("status.json", () => {
  const now = "2026-12-13T03:00:10.000Z";
  const earlier = "2026-12-12T03:00:10.000Z";

  it("records a successful run and round-trips through the parser", () => {
    const status = buildStatus({
      previous: null,
      now,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 100, durationMs: 5, mode: "quiesced", outageMs: 2000 },
      attempts: [{ id: "OFFSITE", outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 10, durationMs: 9, resticSnapshot: "abcdef12", verifiedAt: now }],
      configuredIds: ["OFFSITE"],
    });
    expect(status.local).toMatchObject({ lastOutcome: "ok", lastSuccessAt: now, failureCode: null, mode: "quiesced", outageMs: 2000 });
    expect(status.destinations.OFFSITE).toMatchObject({ lastSuccessAt: now, resticSnapshot: "abcdef12", lastVerifiedAt: now });
    expect(parseStatus(JSON.stringify(status))).toEqual(status);
  });

  it("keeps the last success visible through a failure, and an unattempted destination as it was", () => {
    const good = buildStatus({
      previous: null,
      now: earlier,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      attempts: [
        { id: "A", outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 2, durationMs: 1, resticSnapshot: "11111111", verifiedAt: earlier },
        { id: "B", outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 2, durationMs: 1, resticSnapshot: "22222222", verifiedAt: earlier },
      ],
      configuredIds: ["A", "B", "GONE"],
    });
    const next = buildStatus({
      previous: good,
      now,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      attempts: [{ id: "A", outcome: "failed", failureCode: "repository_unreachable", snapshotId: "nightly-2026-12-13", durationMs: 40, verifiedAt: null }],
      configuredIds: ["A", "B"],
    });
    expect(next.destinations.A).toMatchObject({
      lastAttemptAt: now, lastOutcome: "failed", failureCode: "repository_unreachable", lastSuccessAt: earlier, snapshotId: "nightly-2026-12-12", resticSnapshot: "11111111", lastVerifiedAt: earlier,
    });
    expect(next.destinations.B).toEqual(good.destinations.B);
    expect(Object.keys(next.destinations)).toEqual(["A", "B"]);
  });

  it("carries a local failure's code and the previous success", () => {
    const first = buildStatus({ previous: null, now: earlier, local: { outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 5, durationMs: 1, mode: "quiesced", outageMs: 7 }, attempts: [], configuredIds: [] });
    const failed = buildStatus({ previous: first, now, local: { outcome: "failed", failureCode: "copy_failed", durationMs: 3 }, attempts: [], configuredIds: [] });
    expect(failed.local).toMatchObject({ lastOutcome: "failed", failureCode: "copy_failed", lastSuccessAt: earlier, snapshotId: "nightly-2026-12-12", bytes: 5, outageMs: 7 });
  });

  it("names this run's committed snapshot when a local step after the commit failed", () => {
    const first = buildStatus({ previous: null, now: earlier, local: { outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 5, durationMs: 1, mode: "quiesced", outageMs: 7 }, attempts: [], configuredIds: [] });
    const pruneFailed = buildStatus({
      previous: first,
      now,
      local: { outcome: "failed", failureCode: "unknown", durationMs: 3, committed: { snapshotId: "nightly-2026-12-13", bytes: 9 } },
      attempts: [],
      configuredIds: [],
    });
    // The last success keeps its own time, id, and size; the newer snapshot is named with its own.
    expect(pruneFailed.local).toMatchObject({
      lastOutcome: "failed", failureCode: "unknown", lastSuccessAt: earlier, snapshotId: "nightly-2026-12-12", bytes: 5,
      savedSnapshot: { savedAt: now, snapshotId: "nightly-2026-12-13", bytes: 9 },
    });
    expect(savedInLatestRun(pruneFailed.local)).toEqual(pruneFailed.local.savedSnapshot);
    expect(parseStatus(JSON.stringify(pruneFailed))).toEqual(pruneFailed);

    // It stays named through a run that saves nothing, and a success replaces it.
    const later = "2026-12-14T03:00:10.000Z";
    const copyFailed = buildStatus({ previous: pruneFailed, now: later, local: { outcome: "failed", failureCode: "copy_failed", durationMs: 3 }, attempts: [], configuredIds: [] });
    expect(copyFailed.local.savedSnapshot).toEqual(pruneFailed.local.savedSnapshot);
    expect(savedInLatestRun(copyFailed.local)).toBeNull();
    const ok = buildStatus({ previous: copyFailed, now: later, local: { outcome: "ok", snapshotId: "nightly-2026-12-14", bytes: 6, durationMs: 1, mode: "online", outageMs: 0 }, attempts: [], configuredIds: [] });
    expect(ok.local).toMatchObject({ lastSuccessAt: later, snapshotId: "nightly-2026-12-14", savedSnapshot: null });
  });

  it("keeps the read-back time of an attempt that verified and then failed retention", () => {
    const status = buildStatus({
      previous: null,
      now,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      attempts: [{ id: "A", outcome: "failed", failureCode: "retention_failed", snapshotId: "nightly-2026-12-13", durationMs: 4, verifiedAt: now }],
      configuredIds: ["A"],
    });
    expect(status.destinations.A).toMatchObject({ lastOutcome: "failed", failureCode: "retention_failed", lastVerifiedAt: now, lastSuccessAt: null, resticSnapshot: null });
  });

  it("records a restore drill under drills, keeps the last pass through a failure, and changes nothing else", () => {
    const base = buildStatus({
      previous: null,
      now: earlier,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      attempts: [{ id: "A", outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 4, resticSnapshot: "abc01234", verifiedAt: null }],
      configuredIds: ["A", "B"],
    });
    const passed = recordDrillRun({ previous: base, now, id: "A", outcome: "ok", snapshotId: "nightly-2026-12-13" });
    expect(passed).toEqual({
      ...base,
      drills: { A: { lastRunAt: now, lastOutcome: "ok", failureCode: null, lastPassedAt: now, lastPassedSnapshotId: "nightly-2026-12-13" } },
    });
    expect(passed!.updatedAt).toBe(earlier);
    expect(passed!.destinations.A!.lastVerifiedAt).toBeNull();
    expect(parseStatus(JSON.stringify(passed))).toEqual(passed);

    const later = "2026-12-21T05:00:00.000Z";
    const failed = recordDrillRun({ previous: passed, now: later, id: "A", outcome: "failed", failureCode: "download_failed" });
    expect(failed!.drills!.A).toEqual({ lastRunAt: later, lastOutcome: "failed", failureCode: "download_failed", lastPassedAt: now, lastPassedSnapshotId: "nightly-2026-12-13" });
    expect(parseStatus(JSON.stringify(failed))).toEqual(failed);
    expect(recordDrillRun({ previous: base, now, id: "B", outcome: "failed", failureCode: "not a code" })!.drills!.B!.failureCode).toBe("unknown");
    expect(recordDrillRun({ previous: null, now, id: "A", outcome: "ok" })).toBeNull();

    // The next backup keeps the drill record of every destination it still lists, and drops the rest.
    const next = buildStatus({ previous: failed, now: later, local: { outcome: "ok", snapshotId: "nightly-2026-12-14", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 }, attempts: [], configuredIds: ["A"] });
    expect(next.drills).toEqual(failed!.drills);
    expect(buildStatus({ previous: failed, now: later, local: { outcome: "ok", snapshotId: "nightly-2026-12-14", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 }, attempts: [], configuredIds: ["B"] }).drills).toBeUndefined();
  });

  it("writes a duration a clock set back made negative as 0, so the parser takes the file and the history survives", () => {
    const status = buildStatus({
      previous: null,
      now,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: -3_599_000, mode: "quiesced", outageMs: -3_600_000 },
      attempts: [
        { id: "A", outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 2, durationMs: -5, resticSnapshot: "abcdef12", verifiedAt: now },
        { id: "B", outcome: "failed", failureCode: "upload_failed", snapshotId: "nightly-2026-12-13", durationMs: -5.5, verifiedAt: null },
      ],
      configuredIds: ["A", "B"],
    });
    expect([status.local.durationMs, status.local.outageMs, status.destinations.A!.durationMs, status.destinations.B!.durationMs]).toEqual([0, 0, 0, 0]);
    expect(parseStatus(JSON.stringify(status))).toEqual(status);
  });

  it("refuses a drills record that is not exactly the shape", () => {
    const good = recordDrillRun({
      previous: buildStatus({ previous: null, now, local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 }, attempts: [], configuredIds: [] }),
      now,
      id: "A",
      outcome: "failed",
      failureCode: "manifest_invalid",
    })!;
    expect(parseStatus(JSON.stringify(good))).toEqual(good);
    const bad = (drill: unknown) => parseStatus(JSON.stringify({ ...good, drills: { A: drill } }));
    expect(bad({ ...good.drills!.A, failureCode: "made_up" })).toBeNull();
    expect(bad({ ...good.drills!.A, lastOutcome: "ok" })).toBeNull();
    expect(bad({ ...good.drills!.A, lastRunAt: "yesterday" })).toBeNull();
    expect(bad({ ...good.drills!.A, lastPassedAt: 5 })).toBeNull();
    expect(bad({ ...good.drills!.A, lastPassedSnapshotId: "x".repeat(200) })).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, drills: { "lower case": good.drills!.A } }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, drills: [] }))).toBeNull();
  });

  it("refuses a status.json that is not exactly the shape", () => {
    const good = buildStatus({ previous: null, now, local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 }, attempts: [], configuredIds: [] });
    expect(parseStatus(JSON.stringify(good))).not.toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, failureCode: "copy_failed" } }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, lastOutcome: "failed" } }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, lastOutcome: "failed", failureCode: "copy_failed" } }))).not.toBeNull();
    expect(parseStatus("{")).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, schemaVersion: 3 }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, destinations: null }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, failureCode: "free text from restic" } }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, destinations: { "bad id": good.local } }))).toBeNull();
  });

  it("records why a run was not captured online, and reads a file that has no such field", () => {
    const ok = { outcome: "ok" as const, snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced" as const, outageMs: 1 };
    const fellBack = buildStatus({ previous: null, now, local: { ...ok, onlineFallback: "reference_missing" }, attempts: [], configuredIds: [] });
    expect(fellBack.local).toMatchObject({ lastOutcome: "ok", mode: "quiesced", onlineFallback: "reference_missing" });
    expect(parseStatus(JSON.stringify(fellBack))).toEqual(fellBack);
    // The next run that is not a fallback clears it: the field says what this run did, not history.
    expect(buildStatus({ previous: fellBack, now, local: { ...ok, mode: "online" }, attempts: [], configuredIds: [] }).local.onlineFallback).toBeNull();
    const failedOnline = buildStatus({ previous: null, now, local: { outcome: "failed", failureCode: "online_impossible", durationMs: 1, onlineFallback: "online_impossible" }, attempts: [], configuredIds: [] });
    expect(parseStatus(JSON.stringify(failedOnline))).toEqual(failedOnline);
    // A version 1 file from before online snapshots has no such field.
    const { onlineFallback: _dropped, savedSnapshot: _saved, ...older } = fellBack.local;
    const { run: _run, ...rest } = fellBack;
    expect(parseStatus(JSON.stringify({ ...rest, schemaVersion: 1, local: older }))?.local.onlineFallback).toBeNull();
    expect(parseStatus(JSON.stringify({ ...fellBack, local: older }))).toBeNull();
    for (const bad of ["copy_failed", "made_up", 7]) {
      expect(parseStatus(JSON.stringify({ ...fellBack, local: { ...fellBack.local, onlineFallback: bad } }))).toBeNull();
    }
  });

  it("gives every failure code a hint, and the online codes name the setting that changes them", () => {
    for (const code of ONLINE_FAILURE_CODES) {
      expect(FAILURE_HINTS[code].length, code).toBeGreaterThan(20);
    }
    expect(FAILURE_HINTS.online_budget_exceeded).toMatch(/CONFAB_BACKUP_ONLINE_BUDGET_SECONDS/);
    expect(FAILURE_HINTS.online_impossible).toMatch(/CONFAB_BACKUP_ONLINE_FALLBACK/);
  });

  it("builds the ping URL for success and failure", () => {
    expect(pingUrlFor("https://ping.example.com/abc", "ok")).toBe("https://ping.example.com/abc");
    expect(pingUrlFor("https://ping.example.com/abc/?x=1", "failed")).toBe("https://ping.example.com/abc/fail?x=1");
  });
});

describe("localFailureCode", () => {
  it("keeps a tagged failure's code before and after the commit", () => {
    expect(localFailureCode(new BackupFailure("stop_failed", "x"), { committed: false })).toBe("stop_failed");
    expect(localFailureCode(new BackupFailure("commit_failed", "x"), { committed: true })).toBe("commit_failed");
  });

  it("maps an untagged failure to copy_failed before the commit and unknown after it", () => {
    expect(localFailureCode(new Error("disk full"), { committed: false })).toBe("copy_failed");
    expect(localFailureCode(new Error("weekly promotion failed"), { committed: true })).toBe("unknown");
  });
});

describe("the online code a failed run records", () => {
  it("is the failure's own code when that is an online code, and none for any other code until the run sets it", () => {
    expect(new BackupFailure("reference_missing", "x").onlineFallback).toBe("reference_missing");
    expect(new BackupFailure("copy_failed", "x").onlineFallback).toBeNull();
  });
});
