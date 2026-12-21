import { describe, expect, it } from "vitest";

import { BackupFailure, buildStatus, localFailureCode, parseStatus, pingUrlFor, recordVerification } from "../../scripts/lib/backup-status.mjs";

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
    expect(pruneFailed.local).toMatchObject({ lastOutcome: "failed", failureCode: "unknown", lastSuccessAt: earlier, snapshotId: "nightly-2026-12-13", bytes: 9 });
    expect(parseStatus(JSON.stringify(pruneFailed))).toEqual(pruneFailed);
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

  it("records a passed restore drill as the destination's lastVerifiedAt and changes nothing else", () => {
    const base = buildStatus({
      previous: null,
      now: earlier,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      attempts: [{ id: "A", outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 4, resticSnapshot: "abc", verifiedAt: null }],
      configuredIds: ["A", "B"],
    });
    const next = recordVerification({ previous: base, now, id: "A" });
    expect(next).toEqual({ ...base, destinations: { ...base.destinations, A: { ...base.destinations.A, lastVerifiedAt: now } } });
    expect(next!.updatedAt).toBe(earlier);
    expect(parseStatus(JSON.stringify(next))).toEqual(next);
    expect(base.destinations.A!.lastVerifiedAt).toBeNull();
    expect(recordVerification({ previous: base, now, id: "NOPE" })).toBeNull();
    expect(recordVerification({ previous: null, now, id: "A" })).toBeNull();
  });

  it("refuses a status.json that is not exactly the shape", () => {
    const good = buildStatus({ previous: null, now, local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 }, attempts: [], configuredIds: [] });
    expect(parseStatus(JSON.stringify(good))).not.toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, failureCode: "copy_failed" } }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, lastOutcome: "failed" } }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, lastOutcome: "failed", failureCode: "copy_failed" } }))).not.toBeNull();
    expect(parseStatus("{")).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, schemaVersion: 2 }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, destinations: null }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, failureCode: "free text from restic" } }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, destinations: { "bad id": good.local } }))).toBeNull();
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
