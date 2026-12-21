import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import { PINNED_IMAGES, validateManifest } from "../../scripts/lib/backup.mjs";
import { BackupFailure, ONLINE_FAILURE_CODES } from "../../scripts/lib/backup-status.mjs";
import {
  captureFromReport,
  checkOnlineStaging,
  fallbackDecision,
  helperDockerArgs,
  interpretHelperResult,
  onlinePhaseLimitMs,
  parseOnlineSettings,
  planCapture,
  runHelperContainer,
  stagingProblems,
  workerdChange,
  workerdIdentity,
} from "../../scripts/lib/online-snapshot.mjs";
import { sampleOnlineManifest } from "./support/sample-manifest";

const REPORT = {
  ok: true,
  contractVersion: 1,
  r2DeleteGraceSeconds: 21600,
  liveGraceSecondsAfterCopy: 21600,
  sqliteSnapshotStartedAt: "2026-12-21T03:00:00.000Z",
  r2CopyFinishedAt: "2026-12-21T03:00:05.000Z",
  copyElapsedMs: 5000,
  budgetSeconds: 3600,
  sqliteFiles: [{ path: "confab-Workspace/a.sqlite", integrityCheck: "ok" }],
  objects: { required: 2, requiredMissingLegacy: 0, optionalCopied: 1, optionalMissing: 0 },
  legacyMissingAttachmentIds: [],
  objectFilesNotCopied: 0,
  fileCount: 4,
  totalBytes: 100,
};
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

describe("the settings that choose the method", () => {
  it("defaults to online with a fallback to stop-and-copy, a one hour budget and the pinned Node image", () => {
    expect(parseOnlineSettings({})).toEqual({
      settings: { mode: "online", fallback: "quiesced", budgetSeconds: 3600, helperImage: PINNED_IMAGES.nodeBuild },
      problems: [],
    });
  });

  it("reads every setting, and the --mode option wins over the environment", () => {
    const parsed = parseOnlineSettings(
      { CONFAB_BACKUP_MODE: "online", CONFAB_BACKUP_ONLINE_FALLBACK: "fail", CONFAB_BACKUP_ONLINE_BUDGET_SECONDS: "120", CONFAB_SNAPSHOT_HELPER_IMAGE: "node:26@sha256:abc" },
      { modeOption: "quiesced" },
    );
    expect(parsed.settings).toEqual({ mode: "quiesced", fallback: "fail", budgetSeconds: 120, helperImage: "node:26@sha256:abc" });
    expect(parsed.problems).toEqual([]);
  });

  it("never lets a wrong value stop the nightly: a bad mode means stop-and-copy, and it says so", () => {
    const parsed = parseOnlineSettings({ CONFAB_BACKUP_MODE: "onlin", CONFAB_BACKUP_ONLINE_FALLBACK: "maybe", CONFAB_BACKUP_ONLINE_BUDGET_SECONDS: "0", CONFAB_SNAPSHOT_HELPER_IMAGE: "has space" });
    expect(parsed.settings).toEqual({ mode: "quiesced", fallback: "quiesced", budgetSeconds: 3600, helperImage: PINNED_IMAGES.nodeBuild });
    expect(parsed.problems).toHaveLength(4);
    expect(parsed.problems[0]).toMatch(/CONFAB_BACKUP_MODE/);
  });

  it("refuses a budget with a unit, a sign, a fraction, or a size past a day", () => {
    for (const value of ["1h", "-5", "1.5", "86401", "1e3", " "]) {
      const parsed = parseOnlineSettings({ CONFAB_BACKUP_ONLINE_BUDGET_SECONDS: value });
      expect(parsed.settings.budgetSeconds).toBe(3600);
    }
  });
});

describe("whether the online method is tried", () => {
  it("tries online only with workerd running and /data idle or holding a finished restore's leftovers", () => {
    expect(planCapture({ mode: "online", workerdRunning: true, restoreState: "idle" })).toEqual({ online: true });
    expect(planCapture({ mode: "online", workerdRunning: true, restoreState: "leftover" })).toEqual({ online: true });
  });

  it("declines, saying why, for every other state of an interrupted restore", () => {
    for (const restoreState of ["split", "partial", "swapped", "legacy", "undoing", "unknown"]) {
      const plan = planCapture({ mode: "online", workerdRunning: true, restoreState });
      expect(plan).toMatchObject({ online: false, code: "online_impossible" });
    }
  });

  it("declines without a code when it was not asked for or workerd is stopped", () => {
    expect(planCapture({ mode: "quiesced", workerdRunning: true, restoreState: "idle" })).toMatchObject({ online: false, code: null });
    expect(planCapture({ mode: "online", workerdRunning: false, restoreState: "idle" })).toMatchObject({ online: false, code: null });
  });

  it("falls back unless the operator chose online only, and never falls back from a signal", () => {
    expect(fallbackDecision({ fallback: "quiesced", code: "online_impossible", interrupted: false })).toBe("quiesced");
    expect(fallbackDecision({ fallback: "fail", code: "online_impossible", interrupted: false })).toBe("fail");
    expect(fallbackDecision({ fallback: "quiesced", code: "online_impossible", interrupted: true })).toBe("interrupted");
  });
});

describe("workerd must be the same run before and after", () => {
  const info = (overrides: Record<string, unknown> = {}) => ({ Id: "abc", RestartCount: 0, State: { Running: true, StartedAt: "2026-12-21T00:00:00Z" }, ...overrides });

  it("accepts an unchanged container", () => {
    expect(workerdChange(workerdIdentity(info()), workerdIdentity(info()))).toBeNull();
  });

  it("names a restart, a replaced container, a restart count change, and a stopped container", () => {
    const before = workerdIdentity(info());
    expect(workerdChange(before, workerdIdentity(info({ State: { Running: true, StartedAt: "2026-12-21T00:00:09Z" } })))).toMatch(/restarted/);
    expect(workerdChange(before, workerdIdentity(info({ Id: "def" })))).toMatch(/replaced/);
    expect(workerdChange(before, workerdIdentity(info({ RestartCount: 1 })))).toMatch(/restarted/);
    expect(workerdChange(before, workerdIdentity(info({ State: { Running: false, StartedAt: "2026-12-21T00:00:00Z" } })))).toMatch(/not running/);
  });
});

describe("the helper container's command line", () => {
  const args = helperDockerArgs({
    name: "confab-online-snapshot-abc",
    dataMount: { type: "volume", name: "confab_data" },
    sqliteDir: "confab-Workspace",
    outDir: "/var/backups/confab/.staging/data",
    helperImage: PINNED_IMAGES.nodeBuild,
    helperScript: "/opt/confab/scripts/online-snapshot-helper.mjs",
    config: { budgetSeconds: 60 },
  });
  const text = args.join(" ");

  it("has no network, no capabilities, a read-only root, workerd's account, and a bounded process count", () => {
    for (const fragment of ["--network none", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--user 65532:65532", "--pids-limit 64", "--pull never", "--rm"]) {
      expect(text).toContain(fragment);
    }
    expect(args).not.toContain("--privileged");
    expect(args).not.toContain("--cap-add");
  });

  it("mounts /data read-only and only the SQLite directory writable", () => {
    expect(args).toContain("type=volume,source=confab_data,target=/data,volume-nocopy,readonly");
    expect(args).toContain("type=volume,source=confab_data,target=/data/confab-Workspace,volume-subpath=confab-Workspace,volume-nocopy");
    expect(args.filter((value) => value.includes("target=/data"))).toHaveLength(2);
  });

  it("mounts a bind-mounted data directory the same way", () => {
    const bind = helperDockerArgs({
      name: "n", dataMount: { type: "bind", hostPath: "/srv/confab-data" }, sqliteDir: "confab-Workspace", outDir: "/o", helperImage: "img", helperScript: "/s.mjs", config: {},
    });
    expect(bind).toContain("/srv/confab-data:/data:ro");
    expect(bind).toContain("/srv/confab-data/confab-Workspace:/data/confab-Workspace");
  });

  it("is labelled like every data helper, named, and carries no secret", () => {
    expect(text).toContain("--label org.confab.data-helper=");
    expect(text).toContain("--name confab-online-snapshot-abc");
    expect(text).not.toMatch(/SECRET|PASSWORD|TOKEN|KEY=/i);
  });

  it("refuses a path that could add a mount option", () => {
    expect(() => helperDockerArgs({ name: "n", dataMount: { type: "volume", name: "v" }, sqliteDir: "w", outDir: "/o,readonly", helperImage: "i", config: {} })).toThrow(/absolute path/);
  });
});

function fakeSpawn() {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  return { child, spawnProcess: () => child };
}

describe("running the helper container", () => {
  it("returns what it printed and does not remove a container that exited by itself", async () => {
    const { child, spawnProcess } = fakeSpawn();
    const removed: string[] = [];
    const pending = runHelperContainer({ args: [], name: "c1", timeoutMs: 5000, spawnProcess, removeContainerNamed: (name: string) => void removed.push(name) });
    child.stdout.write(line(REPORT));
    child.emit("close", 0);
    const result = await pending;
    expect(result).toMatchObject({ exitCode: 0, stoppedBy: null });
    expect(removed).toEqual([]);
  });

  it("removes the container by name at the timeout", async () => {
    const { child, spawnProcess } = fakeSpawn();
    const removed: string[] = [];
    const pending = runHelperContainer({ args: [], name: "c2", timeoutMs: 10, spawnProcess, removeContainerNamed: (name: string) => void removed.push(name) });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(removed).toEqual(["c2"]);
    child.emit("close", 137);
    expect(await pending).toMatchObject({ stoppedBy: "timeout" });
    expect(removed).toContain("c2");
  });

  it("removes the container by name when the signal aborts, in the middle of the run", async () => {
    const { child, spawnProcess } = fakeSpawn();
    const removed: string[] = [];
    const controller = new AbortController();
    const pending = runHelperContainer({ args: [], name: "c3", timeoutMs: 60_000, signal: controller.signal, spawnProcess, removeContainerNamed: (name: string) => void removed.push(name) });
    controller.abort();
    expect(removed).toEqual(["c3"]);
    child.emit("close", 137);
    expect(await pending).toMatchObject({ stoppedBy: "signal" });
    expect(removed).toContain("c3");
  });

  it("removes the container when the docker client ends without an exit code", async () => {
    const { child, spawnProcess } = fakeSpawn();
    const removed: string[] = [];
    const pending = runHelperContainer({ args: [], name: "c4", timeoutMs: 60_000, spawnProcess, removeContainerNamed: (name: string) => void removed.push(name) });
    child.emit("close", null);
    await pending;
    expect(removed).toEqual(["c4"]);
  });

  it("stops a helper that prints more than a report can be", async () => {
    const { child, spawnProcess } = fakeSpawn();
    const removed: string[] = [];
    const pending = runHelperContainer({ args: [], name: "c5", timeoutMs: 60_000, spawnProcess, removeContainerNamed: (name: string) => void removed.push(name) });
    child.stdout.write("x".repeat(1024 * 1024 + 10));
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("close", 137);
    expect(await pending).toMatchObject({ stoppedBy: "output_limit" });
    expect(removed).toContain("c5");
  });
});

describe("reading the helper's report", () => {
  it("accepts a well-formed report", () => {
    expect(interpretHelperResult({ exitCode: 0, stdout: line(REPORT), stoppedBy: null })).toEqual({ ok: true, report: REPORT });
  });

  it("turns a failure into its code and message, and an unknown code into online_impossible", () => {
    const verdict = (code: string) => interpretHelperResult({ exitCode: 0, stdout: line({ ok: false, code, message: "why" }), stoppedBy: null });
    for (const code of ONLINE_FAILURE_CODES) {
      expect(verdict(code)).toEqual({ ok: false, code, message: "why" });
    }
    expect(verdict("copy_failed")).toMatchObject({ ok: false, code: "online_impossible" });
  });

  it("refuses a report from an unknown contract version", () => {
    const verdict = interpretHelperResult({ exitCode: 0, stdout: line({ ...REPORT, contractVersion: 9 }), stoppedBy: null });
    expect(verdict).toMatchObject({ ok: false, code: "online_impossible" });
  });

  it("refuses output that is not a report, a success with a bad exit code, and a malformed field", () => {
    expect(interpretHelperResult({ exitCode: 1, stdout: "", stderr: "boom", stoppedBy: null })).toMatchObject({ ok: false, message: expect.stringContaining("boom") });
    expect(interpretHelperResult({ exitCode: 1, stdout: line(REPORT), stoppedBy: null })).toMatchObject({ ok: false });
    for (const bad of [{ copyElapsedMs: -1 }, { sqliteFiles: [] }, { sqliteFiles: [{ path: "x", integrityCheck: "bad" }] }, { objects: { required: 1 } }, { r2CopyFinishedAt: "yesterday" }, { fileCount: "4" }]) {
      expect(interpretHelperResult({ exitCode: 0, stdout: line({ ...REPORT, ...bad }), stoppedBy: null }).ok).toBe(false);
    }
  });

  it("calls a helper stopped at its timeout a budget failure", () => {
    expect(interpretHelperResult({ exitCode: 137, stdout: "", stoppedBy: "timeout" })).toMatchObject({ ok: false, code: "online_budget_exceeded" });
  });

  it("prints nothing from a helper that could make a terminal act", () => {
    const verdict = interpretHelperResult({ exitCode: 0, stdout: line({ ok: false, code: "online_impossible", message: "\u001b]0;pwned\u0007 done" }), stoppedBy: null });
    expect(verdict.ok).toBe(false);
    expect((verdict as { message: string }).message).not.toMatch(/\u001b/);
  });
});

describe("the manifest capture", () => {
  it("builds a capture that validateManifest accepts when the data agrees", () => {
    const manifest = sampleOnlineManifest();
    const capture = captureFromReport({
      ...REPORT,
      sqliteFiles: manifest.capture.sqliteFiles,
      objects: manifest.capture.objects,
    });
    expect(capture).toMatchObject({ mode: "online", sqliteWalFiles: 0, sqliteShmFiles: 0 });
    expect(validateManifest({ ...manifest, capture }).problems).toEqual([]);
  });

  it("compares the staging tree with the report", () => {
    const dataManifest = { fileCount: 4, totalBytes: 100, topLevel: ["confab-Workspace", "r2"], files: [{ path: "confab-Workspace/a.sqlite", size: 1, sha256: "" }] };
    const layout = { sqliteDir: "confab-Workspace", r2Dir: "r2" };
    expect(stagingProblems({ report: REPORT, dataManifest, workerLayout: layout })).toEqual([]);
    expect(stagingProblems({ report: REPORT, dataManifest: { ...dataManifest, fileCount: 5 }, workerLayout: layout })).toHaveLength(1);
    expect(stagingProblems({ report: REPORT, dataManifest: { ...dataManifest, topLevel: ["r2", "surprise"] }, workerLayout: layout })).toHaveLength(1);
    expect(stagingProblems({ report: REPORT, dataManifest: { ...dataManifest, files: [{ path: "confab-Workspace/b.sqlite", size: 1, sha256: "" }] }, workerLayout: layout })).toHaveLength(1);
  });
});

describe("judging the helper's staging tree inside the online attempt", () => {
  const layout = { name: "confab", durableObjectClass: "Workspace", sqliteDir: "confab-Workspace", r2Dir: "r2", r2Binding: "FILES" };

  /** A staging tree that holds what REPORT says: four files, 100 bytes, one database. */
  function stagingTree(extra: Record<string, string> = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "online-staging-"));
    const files = { "confab-Workspace/a.sqlite": "d".repeat(40), "r2/lock": "", "r2/objects/o1": "m".repeat(30), "r2/blobs/b1": "b".repeat(30), ...extra };
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dataDir, file)), { recursive: true });
      fs.writeFileSync(path.join(dataDir, file), text);
    }
    return dataDir;
  }
  function failureOf(run: () => unknown) {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(BackupFailure);
      return error as BackupFailure;
    }
    throw new Error("expected the staging tree to be refused");
  }

  it("returns the data manifest of a tree that matches the report and a capture the manifest accepts", () => {
    const dataDir = stagingTree();
    const dataManifest = checkOnlineStaging({ report: REPORT, capture: captureFromReport(REPORT), dataDir, workerLayout: layout });
    expect(dataManifest).toMatchObject({ fileCount: 4, totalBytes: 100, topLevel: ["confab-Workspace", "r2"] });
    fs.rmSync(dataDir, { recursive: true });
  });

  it.each([
    ["a file the report does not count", { "r2/blobs/b2": "" }, REPORT],
    ["a write-ahead log", { "confab-Workspace/a.sqlite-wal": "" }, { ...REPORT, fileCount: 5 }],
    ["a copy that outlasted the budget it reports", {}, { ...REPORT, budgetSeconds: 4, copyElapsedMs: 4500 }],
  ])("refuses %s as online_check_failed, a code the run falls back from", (_case, extra, report) => {
    const dataDir = stagingTree(extra);
    const failure = failureOf(() => checkOnlineStaging({ report, capture: captureFromReport(report), dataDir, workerLayout: layout }));
    expect(failure.failureCode).toBe("online_check_failed");
    fs.rmSync(dataDir, { recursive: true });
  });
});

describe("the time the online attempt adds to the unit's limits", () => {
  it("counts the image check, the budget and a margin, and nothing when the mode is quiesced", () => {
    const online = parseOnlineSettings({}).settings;
    expect(onlinePhaseLimitMs(online)).toBe(11 * 60_000 + 3600 * 1000 + 2 * 60_000);
    expect(onlinePhaseLimitMs({ ...online, mode: "quiesced" })).toBe(0);
    expect(onlinePhaseLimitMs({ ...online, budgetSeconds: 60 })).toBe(11 * 60_000 + 60_000 + 2 * 60_000);
  });
});
