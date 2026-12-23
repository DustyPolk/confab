import { describe, expect, it } from "vitest";

import { SNAPSHOT_SCHEMA_VERSION, promoteManifestToWeekly, validateManifest } from "../../scripts/lib/backup.mjs";
import { sampleManifest, sampleManifestV1, sampleOnlineManifest, type Json } from "./support/sample-manifest";

// The manifest `capture` union (schema version 2): what a quiesced and an online
// snapshot each record, and what no manifest may claim.
const problemsOf = (manifest: Json) => validateManifest(manifest).problems;

describe("manifest schema versions", () => {
  it("writes version 2 and still reads the version 1 a released backup wrote", () => {
    expect(SNAPSHOT_SCHEMA_VERSION).toBe(2);
    expect(validateManifest(sampleManifest())).toEqual({ ok: true, problems: [] });
    expect(validateManifest(sampleManifestV1())).toEqual({ ok: true, problems: [] });
    expect(validateManifest(sampleOnlineManifest())).toEqual({ ok: true, problems: [] });
  });

  it("refuses a version 1 manifest with capture, and a version 2 manifest with quiescence", () => {
    const v1 = sampleManifestV1();
    v1.capture = sampleManifest().capture;
    expect(problemsOf(v1).join("\n")).toMatch(/version 1 manifest must not have capture/);
    const v2 = sampleManifest();
    v2.quiescence = sampleManifestV1().quiescence;
    expect(problemsOf(v2).join("\n")).toMatch(/version 2 manifest must not have quiescence/);
    const bare = sampleManifest();
    delete bare.capture;
    expect(problemsOf(bare).join("\n")).toMatch(/capture must be an object/);
  });

  it("refuses an unknown version", () => {
    for (const version of [0, 3, "2", null]) {
      const manifest = sampleManifest();
      manifest.schemaVersion = version;
      expect(problemsOf(manifest).join("\n")).toMatch(/schemaVersion must be 1 or 2/);
    }
  });

  it("promotes a version 2 nightly with its capture unchanged", () => {
    const nightly = sampleOnlineManifest();
    const weekly = promoteManifestToWeekly(nightly, { promotedAt: "2026-12-14T03:05:00.000Z" });
    expect(weekly.capture).toEqual(nightly.capture);
    expect(weekly.schemaVersion).toBe(2);
  });
});

describe("a quiesced capture", () => {
  it.each([
    ["an online field", (c: Json) => (c.contractVersion = 1)],
    ["no maintenance window", (c: Json) => delete c.maintenanceWindowMs],
    ["a stop that did not happen", (c: Json) => (c.workerdStopped = false)],
    ["a stop that was not graceful", (c: Json) => (c.stopExitCode = 137)],
    ["a WAL file", (c: Json) => (c.sqliteWalFiles = 1)],
    ["an unknown mode", (c: Json) => (c.mode = "paused")],
  ])("refuses %s", (_label, mutate) => {
    const manifest = sampleManifest();
    mutate(manifest.capture);
    expect(validateManifest(manifest).ok).toBe(false);
  });
});

describe("an online capture", () => {
  it.each([
    ["a stop it never made", (c: Json) => (c.workerdStopped = true)],
    ["no contract version", (c: Json) => delete c.contractVersion],
    ["a contract version this script does not know", (c: Json) => (c.contractVersion = 3)],
    ["a zero grace", (c: Json) => (c.r2DeleteGraceSeconds = 0)],
    ["a live grace that is not a number", (c: Json) => (c.liveGraceSecondsAfterCopy = "21600")],
    ["a start that is not a timestamp", (c: Json) => (c.sqliteSnapshotStartedAt = "now")],
    ["a copy that outlasted its budget", (c: Json) => (c.copyElapsedMs = c.budgetSeconds * 1000 + 1)],
    ["a copy as long as the snapshot's grace", (c: Json) => ((c.r2DeleteGraceSeconds = 3), (c.copyElapsedMs = 3000))],
    ["a copy as long as the grace read again afterwards", (c: Json) => ((c.liveGraceSecondsAfterCopy = 3), (c.copyElapsedMs = 3000))],
    ["no databases", (c: Json) => (c.sqliteFiles = [])],
    ["a database whose check did not pass", (c: Json) => (c.sqliteFiles[0].integrityCheck = "failed")],
    ["a negative object count", (c: Json) => (c.objects.optionalMissing = -1)],
    ["an object count that is missing", (c: Json) => delete c.objects.requiredMissingLegacy],
    ["a SHM file", (c: Json) => (c.sqliteShmFiles = 1)],
    ["a field of no mode", (c: Json) => (c.extra = true)],
  ])("refuses %s", (_label, mutate) => {
    const manifest = sampleOnlineManifest();
    mutate(manifest.capture);
    expect(validateManifest(manifest).ok).toBe(false);
  });

  it("accepts a copy one millisecond short of the smaller grace", () => {
    const manifest = sampleOnlineManifest();
    Object.assign(manifest.capture, { r2DeleteGraceSeconds: 100, liveGraceSecondsAfterCopy: 4, copyElapsedMs: 3999, budgetSeconds: 3600 });
    expect(validateManifest(manifest).ok).toBe(true);
  });

  it("refuses a database in the data that the capture does not list, and one it lists that is not there", () => {
    const unlisted = sampleOnlineManifest();
    unlisted.capture.sqliteFiles.pop();
    expect(problemsOf(unlisted).join("\n")).toMatch(/workspace\.sqlite.*does not list as checked/);
    const phantom = sampleOnlineManifest();
    phantom.capture.sqliteFiles.push({ path: "confab-Workspace/ghost.sqlite", integrityCheck: "ok" });
    expect(problemsOf(phantom).join("\n")).toMatch(/ghost\.sqlite.*data\.files does not hold/);
  });
});
