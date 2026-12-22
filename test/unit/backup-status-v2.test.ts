import { describe, expect, it } from "vitest";

import { planDestinations } from "../../scripts/lib/backup-run.mjs";
import {
  FAILURE_CODES,
  FAILURE_HINTS,
  MAX_STATUS_DESTINATIONS,
  STATUS_MAX_BYTES,
  attemptedInLatestRun,
  buildStatus,
  parseStatus,
  parseStatusValue,
  recordDrillRun,
  type BackupStatus,
  type LocalAttempt,
} from "../../scripts/lib/backup-status.mjs";

const earlier = "2026-12-12T03:00:10.000Z";
const now = "2026-12-13T03:00:10.000Z";
const local: LocalAttempt = { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "online", outageMs: 0 };
const ok = (id: string) => ({ id, outcome: "ok" as const, snapshotId: "nightly-2026-12-12", bytes: 2, durationMs: 1, resticSnapshot: "a".repeat(64), verifiedAt: earlier });
const ids = (count: number, prefix = "D") => Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(15, "0")}`);

/** A version 1 file as the previous release wrote it: no run, no local.onlineFallback. */
const VERSION_1 = {
  schemaVersion: 1,
  updatedAt: earlier,
  local: { lastAttemptAt: earlier, lastOutcome: "ok", failureCode: null, lastSuccessAt: earlier, snapshotId: "nightly-2026-12-12", bytes: 7, durationMs: 3, mode: "quiesced", outageMs: 900 },
  destinations: {
    NAS: { lastAttemptAt: earlier, lastOutcome: "ok", failureCode: null, lastSuccessAt: earlier, snapshotId: "nightly-2026-12-12", bytes: 2, durationMs: 1, resticSnapshot: "abcdef12", lastVerifiedAt: earlier },
  },
  drills: { NAS: { lastRunAt: earlier, lastOutcome: "ok", failureCode: null, lastPassedAt: earlier, lastPassedSnapshotId: "nightly-2026-12-12" } },
};

describe("status.json version 2", () => {
  it("reads a version 1 file and carries its history into the next run", () => {
    const previous = parseStatus(JSON.stringify(VERSION_1));
    expect(previous).toMatchObject({ schemaVersion: 2, run: { problems: [] }, local: { onlineFallback: null } });
    const next = buildStatus({ previous, now, local: { outcome: "failed", failureCode: "copy_failed", durationMs: 1 }, attempts: [], configuredIds: ["NAS"] });
    expect(next.local).toMatchObject({ lastSuccessAt: earlier, snapshotId: "nightly-2026-12-12", bytes: 7 });
    expect(next.destinations.NAS).toEqual(VERSION_1.destinations.NAS);
    expect(next.drills).toEqual(VERSION_1.drills);
    // The Worker takes the current version only.
    expect(parseStatusValue(VERSION_1)).toBeNull();
  });

  it("does not carry a version 1 failure's snapshot id, which may not be the last success's", () => {
    const failed = { ...VERSION_1, local: { ...VERSION_1.local, lastOutcome: "failed", failureCode: "unknown", snapshotId: "nightly-2026-12-13" } };
    expect(parseStatus(JSON.stringify(failed))!.local).toMatchObject({ lastSuccessAt: earlier, snapshotId: null, bytes: null, savedSnapshot: null });
  });

  it("keeps a version 1 file that named more destinations than version 2 holds, latest successes first", () => {
    const many = ids(MAX_STATUS_DESTINATIONS + 4);
    const entry = VERSION_1.destinations.NAS;
    const destinations = Object.fromEntries(many.map((id, index) => [id, { ...entry, lastSuccessAt: index < 4 ? null : earlier }]));
    const read = parseStatus(JSON.stringify({ ...VERSION_1, destinations }));
    expect(Object.keys(read!.destinations).sort()).toEqual(many.slice(4));
  });

  it("keeps a version 1 file's newest drills, and says what a cap left out", () => {
    const many = ids(MAX_STATUS_DESTINATIONS + 2);
    const drills = Object.fromEntries(many.map((id, index) => [id, { ...VERSION_1.drills.NAS, lastRunAt: `2026-12-12T03:00:${String(index).padStart(2, "0")}.000Z` }]));
    const dropped: unknown[] = [];
    const onDropped = (kind: string, left: string[]) => dropped.push([kind, [...left].sort()]);
    const read = parseStatus(JSON.stringify({ ...VERSION_1, drills }), onDropped)!;
    expect(Object.keys(read.drills!).sort()).toEqual(many.slice(2));
    recordDrillRun({ previous: read, now, id: "NEW", outcome: "ok", onDropped });
    buildStatus({ previous: null, now, local, attempts: [], configuredIds: many, onDropped });
    expect(dropped).toEqual([["drills", many.slice(0, 2)], ["drills", [many[2]]], ["destinations", many.slice(-2)]]);
  });

  it("records run problems once each, and refuses one that is not in the table", () => {
    const status = buildStatus({ previous: null, now, local, attempts: [], configuredIds: [], problems: ["ping_url_invalid", "settings_invalid", "ping_url_invalid"] });
    expect(status.run).toEqual({ problems: ["ping_url_invalid", "settings_invalid"] });
    expect(parseStatus(JSON.stringify(status))).toEqual(status);
    for (const problems of [["made_up"], ["ping_url_invalid", "ping_url_invalid"], "ping_url_invalid", [7]]) {
      expect(parseStatus(JSON.stringify({ ...status, run: { problems } })), JSON.stringify(problems)).toBeNull();
    }
    // The next run with no problem clears them: they describe one run.
    expect(buildStatus({ previous: status, now, local, attempts: [], configuredIds: [] }).run.problems).toEqual([]);
    // A drill records its outcome and leaves the last run's problems.
    expect(recordDrillRun({ previous: status, now, id: "NAS", outcome: "ok" })!.run).toEqual(status.run);
  });

  it("shows a destination the latest run could not name as not attempted, with its history", () => {
    const previous = buildStatus({ previous: null, now: earlier, local, attempts: [ok("NAS")], configuredIds: ["NAS"] });
    const planned = planDestinations({ ok: false, problems: ["CONFAB_DESTINATIONS has an ID that is not allowed"], namedIds: [] }, { snapshotId: "nightly-2026-12-13", previousIds: ["NAS"] });
    const next = buildStatus({ previous, now, local, attempts: planned.refused, configuredIds: planned.configuredIds, problems: ["settings_invalid"] });
    expect(next.destinations.NAS).toEqual(previous.destinations.NAS);
    expect(next.run.problems).toEqual(["settings_invalid"]);
    expect(attemptedInLatestRun(next, next.destinations.NAS!)).toBe(false);
    expect(attemptedInLatestRun(next, next.local)).toBe(true);
    expect(attemptedInLatestRun(previous, previous.destinations.NAS!)).toBe(true);
  });

  it("holds at most MAX_STATUS_DESTINATIONS, keeping the named IDs that have a history", () => {
    const previousIds = ids(MAX_STATUS_DESTINATIONS, "P");
    const named = [...ids(30, "N"), previousIds[5]!];
    const planned = planDestinations({ ok: false, problems: ["too many"], namedIds: named }, { snapshotId: "nightly-2026-12-13", previousIds });
    const status = buildStatus({ previous: null, now, local, attempts: planned.refused, configuredIds: planned.configuredIds });
    expect(Object.keys(status.destinations)).toContain(previousIds[5]);
    expect(Object.keys(status.destinations)).toHaveLength(MAX_STATUS_DESTINATIONS);
    expect(parseStatus(JSON.stringify(status))).toEqual(status);
    const tooMany = Object.fromEntries(ids(MAX_STATUS_DESTINATIONS + 1).map((id) => [id, status.destinations[named[0]!]]));
    expect(parseStatusValue({ ...status, destinations: tooMany })).toBeNull();
  });

  it("keeps the newest drills when more IDs were drilled than the file holds", () => {
    let status: BackupStatus = buildStatus({ previous: null, now: earlier, local, attempts: [], configuredIds: [] });
    const drilled = ids(MAX_STATUS_DESTINATIONS + 1);
    for (const [index, id] of drilled.entries()) {
      status = recordDrillRun({ previous: status, now: `2026-12-14T03:00:${String(index).padStart(2, "0")}.000Z`, id, outcome: "ok" })!;
    }
    expect(Object.keys(status.drills!).sort()).toEqual(drilled.slice(1));
    expect(parseStatus(JSON.stringify(status))).toEqual(status);
  });

  it("fits the largest file the scripts can write, as written, under STATUS_MAX_BYTES", () => {
    const all = ids(MAX_STATUS_DESTINATIONS);
    const huge = Number.MAX_SAFE_INTEGER;
    let status: BackupStatus = buildStatus({
      previous: null,
      now: earlier,
      local: { ...local, bytes: huge, durationMs: huge, outageMs: huge, onlineFallback: "online_budget_exceeded" },
      attempts: all.map((id) => ({ ...ok(id), bytes: huge, durationMs: huge })),
      configuredIds: all,
      problems: ["ping_url_invalid", "settings_invalid"],
    });
    status = buildStatus({
      previous: status,
      now,
      local: { outcome: "failed", failureCode: "online_budget_exceeded", durationMs: huge, onlineFallback: "online_budget_exceeded", committed: { snapshotId: "nightly-2026-12-13", bytes: huge } },
      attempts: all.map((id) => ({ id, outcome: "failed" as const, failureCode: "repository_unreachable" as const, snapshotId: "nightly-2026-12-13", durationMs: huge, verifiedAt: now })),
      configuredIds: all,
      problems: ["ping_url_invalid", "settings_invalid"],
    });
    for (const id of all) {
      status = recordDrillRun({ previous: status, now, id, outcome: "ok", snapshotId: "nightly-2026-12-13" })!;
      status = recordDrillRun({ previous: status, now, id, outcome: "failed", failureCode: "online_budget_exceeded" })!;
    }
    const written = `${JSON.stringify(status, null, 2)}\n`;
    expect(parseStatus(written)).toEqual(status);
    expect(Buffer.byteLength(written)).toBeGreaterThan(4 * 1024);
    expect(Buffer.byteLength(written)).toBeLessThanOrEqual(STATUS_MAX_BYTES);
  });

  it("has an operator's hint for exactly the codes in the table", () => {
    expect(Object.keys(FAILURE_HINTS).sort()).toEqual([...FAILURE_CODES].sort());
  });
});
