import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  STOP_SIGNALS,
  loadDestinationSettings,
  localPhaseLimitMs,
  locateDataRoots,
  planDestinations,
  recordDrill,
  recordStatus,
  reportRun,
  signalExitCode,
  uploadAll,
  withBackupLock,
  type LoadedSettings,
} from "../../scripts/lib/backup-run.mjs";
import { parseStatus, type BackupStatus } from "../../scripts/lib/backup-status.mjs";
import { parseDestinations, type Destination } from "../../scripts/lib/destination-config.mjs";
import { parseOnlineSettings } from "../../scripts/lib/online-snapshot.mjs";
import { DRILL_YIELD_WAIT_MS, realOrResolved, run as runCommand } from "../../scripts/lib/ops.mjs";
import { IMAGE_CHECK_LIMIT_MS, ensureResticImage, loadSecrets, runRestic, type ResticRunOptions } from "../../scripts/lib/restic.mjs";
import type { ResticRunResult } from "../../scripts/lib/restic-commands.mjs";
import { settleDrill } from "../../scripts/lib/restore-drill.mjs";

const IMAGE = `restic/restic:0.20.0@sha256:${"a".repeat(64)}`;
const logger = { info: () => {}, warn: () => {}, error: () => {} };

let tmp = "";
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "confab-backup-run-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function destinations(ids: string[]): Destination[] {
  const env: Record<string, string> = { CONFAB_DESTINATIONS: ids.join(",") };
  for (const id of ids) {
    env[`CONFAB_DEST_${id}_REPOSITORY`] = `/mnt/${id.toLowerCase()}`;
    env[`CONFAB_DEST_${id}_PASSWORD_FILE`] = "/etc/confab/pw";
  }
  const parsed = parseDestinations(env, { defaultResticImage: IMAGE });
  if (!parsed.ok || parsed.rejected.length > 0) {
    throw new Error("test destinations are invalid");
  }
  return parsed.settings.destinations;
}

function parseDestinationsOk(env: Record<string, string>): Destination[] {
  const parsed = parseDestinations(env, { defaultResticImage: IMAGE });
  if (!parsed.ok || parsed.rejected.length > 0) {
    throw new Error("test destinations are invalid");
  }
  return parsed.settings.destinations;
}

/** Starts `node -e script` in place of the docker client, so the real process handling runs without Docker. */
function fakeDocker(script: string) {
  return ((_command: string, _args: readonly string[], options: object) => spawn(process.execPath, ["-e", script], options)) as unknown as typeof spawn;
}

/**
 * The same, for a process that is sent a signal: returns once the script has set its handler and so can take one.
 * On a busy machine Node needs longer to start than any time a test could give it. The timeout only starts afterwards.
 */
function readyDocker(script: string) {
  return ((command: string, args: readonly string[], options: object) => {
    const ready = path.join(tmp, "ready");
    const child = fakeDocker(`${script}; require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");`)(command, args, options);
    const deadline = Date.now() + 20_000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) throw new Error("the fake docker did not start");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    return child;
  }) as unknown as typeof spawn;
}

const EXITS_ON_SIGTERM = `process.on("SIGTERM", () => process.exit(130)); setInterval(() => {}, 1000)`;
const IGNORES_SIGTERM = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)`;

function run(script: string, extra: Partial<Parameters<typeof runRestic>[0]> = {}) {
  const removed: string[] = [];
  const lines: string[] = [];
  const [destination] = destinations(["NAS"]);
  const started = Date.now();
  const result = runRestic({
    destination: destination!,
    resticArgs: ["--json", "cat", "config"],
    image: IMAGE,
    cacheDir: "/var/backups/confab/.restic-cache/NAS",
    credentials: null,
    timeoutMs: 30_000,
    onLine: (line) => lines.push(line),
    spawnProcess: fakeDocker(script),
    removeContainerNamed: (name) => removed.push(name),
    stopGraceMs: 300,
    ...extra,
  });
  return result.then((value) => ({ result: value, removed, lines, elapsedMs: Date.now() - started }));
}

describe("runRestic process handling", () => {
  it("passes stdout to the reader a line at a time and leaves a finished container to --rm", async () => {
    const { result, removed, lines } = await run(`process.stdout.write('{"a":1}\\n{"b"'); setTimeout(() => process.stdout.write(':2}\\n'), 20);`);
    expect(result).toEqual({ exitCode: 0, stoppedBy: null, failureHint: null });
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(removed).toEqual([]);
  });

  it("reads a failure hint from stderr only when the run failed", async () => {
    const failed = await run(`process.stderr.write("dial tcp 10.0.0.1:443: connect: connection refused\\n"); process.exit(1);`);
    expect(failed.result).toEqual({ exitCode: 1, stoppedBy: null, failureHint: "network" });
    const ok = await run(`process.stderr.write("dial tcp 10.0.0.1:443: connect: connection refused\\n");`);
    expect(ok.result.failureHint).toBeNull();
  });

  it("stops a run at its timeout with SIGTERM and removes its container by name", async () => {
    const { result, removed, elapsedMs } = await run("", { timeoutMs: 200, spawnProcess: readyDocker(EXITS_ON_SIGTERM) });
    expect(result).toMatchObject({ exitCode: 130, stoppedBy: "timeout" });
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatch(/^confab-restic-[0-9a-f]{12}$/);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("stops a run when its signal aborts", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort("SIGTERM"), 10);
    const { result, removed } = await run("", { signal: controller.signal, spawnProcess: readyDocker(EXITS_ON_SIGTERM) });
    expect(result).toMatchObject({ exitCode: 130, stoppedBy: "signal" });
    expect(removed).toHaveLength(1);
  });

  it("stops a run whose reader answers false, and reports it as stopped by the output limit", async () => {
    const seen: string[] = [];
    const { result, removed, elapsedMs } = await run(
      `process.on("SIGTERM", () => process.exit(130)); setInterval(() => process.stdout.write("line\\n"), 10);`,
      { onLine: (line) => (seen.push(line), seen.length < 3) },
    );
    expect(result).toMatchObject({ exitCode: 130, stoppedBy: "output_limit" });
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(removed).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("passes a partial line over the per-command limit on instead of holding it", async () => {
    const script = `process.stdout.write("x".repeat(600)); setTimeout(() => process.stdout.write("x".repeat(600)), 30); setTimeout(() => process.stdout.write("\\n"), 90);`;
    const cut = await run(script, { maxLineBytes: 1000 });
    expect(cut.lines).toEqual(["x".repeat(1200), ""]);
    const whole = await run(script);
    expect(whole.lines).toEqual(["x".repeat(1200)]);
  });

  it("mounts the restore directory only when the run asks for it", async () => {
    const argv: string[][] = [];
    const record = ((_command: string, args: readonly string[], options: object) => {
      argv.push([...args]);
      return spawn(process.execPath, ["-e", "0"], options);
    }) as unknown as typeof spawn;
    await run("0", { spawnProcess: record, restoreDir: "/var/backups/confab/.staging-remote-x" });
    await run("0", { spawnProcess: record });
    expect(argv[0]).toContain("type=bind,source=/var/backups/confab/.staging-remote-x,target=/restore");
    expect(argv[1]!.join(" ")).not.toContain("target=/restore");
  });

  it("removes the container and kills the client when SIGTERM is not enough", async () => {
    const { result, removed, elapsedMs } = await run("", { timeoutMs: 100, spawnProcess: readyDocker(IGNORES_SIGTERM) });
    expect(result).toMatchObject({ exitCode: null, stoppedBy: "timeout" });
    expect(removed.length).toBeGreaterThanOrEqual(1);
    expect(elapsedMs).toBeLessThan(5_000);
  });
});

describe("ensureResticImage", () => {
  /** A docker client that answers `image inspect` with `inspectExit` and `pull` with `pullExit`, and records each call. */
  function docker(inspectExit: number, pullExit: number) {
    const calls: string[] = [];
    const spawnProcess = ((_command: string, args: readonly string[], options: object) => {
      calls.push(args[0]!);
      return spawn(process.execPath, ["-e", `process.exit(${args[0] === "pull" ? pullExit : inspectExit})`], options);
    }) as unknown as typeof spawn;
    return { calls, spawnProcess };
  }

  it("does not pull an image that is already there", async () => {
    const fake = docker(0, 1);
    expect(await ensureResticImage({ image: IMAGE, logger, spawnProcess: fake.spawnProcess })).toBe(true);
    expect(fake.calls).toEqual(["image"]);
  });

  it("pulls a missing image and reports whether the pull worked", async () => {
    const pulled = docker(1, 0);
    expect(await ensureResticImage({ image: IMAGE, logger, spawnProcess: pulled.spawnProcess })).toBe(true);
    expect(pulled.calls).toEqual(["image", "pull"]);
    expect(await ensureResticImage({ image: IMAGE, logger, spawnProcess: docker(1, 1).spawnProcess })).toBe(false);
  });
});

describe("withBackupLock", () => {
  it("handles SIGINT, SIGTERM, SIGHUP, and SIGQUIT, and maps each to 128 plus its number", () => {
    expect([...STOP_SIGNALS]).toEqual(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]);
    expect(STOP_SIGNALS.map((name) => signalExitCode(name))).toEqual([130, 143, 129, 131]);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const)("holds the lock, turns %s into an abort and releases the lock", async (name) => {
    const before = process.listenerCount(name);
    const outcome = await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock, signal }) => {
      expect(fs.existsSync(path.join(tmp, ".backup.lock"))).toBe(true);
      expect(lock.held).toBe(true);
      expect(process.listenerCount(name)).toBe(before + 1);
      process.emit(name, name);
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe(name);
      return "done";
    });
    expect(outcome).toEqual({ value: "done", interruptedBy: name });
    expect(fs.existsSync(path.join(tmp, ".backup.lock"))).toBe(false);
    expect(process.listenerCount(name)).toBe(before);
  });

  it("removes the lock file before it takes any signal handler off", async () => {
    const lockFile = path.join(tmp, ".backup.lock");
    const lockPresentAtOff: [string, boolean][] = [];
    const off = process.off.bind(process);
    process.off = ((event: string, listener: (...args: unknown[]) => void) => {
      if ((STOP_SIGNALS as readonly string[]).includes(event)) {
        lockPresentAtOff.push([event, fs.existsSync(lockFile)]);
      }
      return off(event, listener);
    }) as typeof process.off;
    try {
      await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async () => "done");
    } finally {
      process.off = off;
    }
    expect(lockPresentAtOff).toEqual(STOP_SIGNALS.map((name) => [name, false]));
  });

  it("releases the lock when the body throws", async () => {
    await expect(withBackupLock({ backupDir: tmp, purpose: "test", logger }, async () => {
      throw new Error("local failure");
    })).rejects.toThrow("local failure");
    expect(fs.existsSync(path.join(tmp, ".backup.lock"))).toBe(false);
  });

  it("refuses a second holder and says what to check before removing the lock", async () => {
    await withBackupLock({ backupDir: tmp, purpose: "first", logger }, async () => {
      await expect(withBackupLock({ backupDir: tmp, purpose: "second", logger }, async () => "never")).rejects.toThrow(/systemctl status confab-backup.service.*rm /s);
    });
  });
});

describe("recordStatus", () => {
  it("writes status.json only while the lock is held", async () => {
    const local = { outcome: "failed" as const, failureCode: "config_invalid" as const, durationMs: null };
    let released: Parameters<typeof recordStatus>[0]["lock"] | null = null;
    await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock }) => {
      recordStatus({ lock, backupDir: tmp, configuredIds: [], local, attempts: [], logger });
      released = lock;
    });
    expect(JSON.parse(fs.readFileSync(path.join(tmp, "status.json"), "utf8")).local.failureCode).toBe("config_invalid");
    expect(() => recordStatus({ lock: released!, backupDir: tmp, configuredIds: [], local, attempts: [], logger })).toThrow(/only while the backup lock is held/);
  });
});

describe("the status.json writer", () => {
  it("never writes a status its own parser refuses, and keeps the history that is there", async () => {
    const good = { outcome: "ok" as const, snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced" as const, outageMs: 1 };
    const errors: string[] = [];
    const file = path.join(tmp, "status.json");
    await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock }) => {
      recordStatus({ lock, backupDir: tmp, configuredIds: [], local: good, attempts: [], logger });
      const before = fs.readFileSync(file, "utf8");
      recordStatus({ lock, backupDir: tmp, configuredIds: [], local: { ...good, snapshotId: "not a snapshot id" }, attempts: [], logger: { ...logger, error: (line) => errors.push(line) } });
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(errors.join("\n")).toContain("the file keeps the last run's");
      // The clock set back an hour during the run: the file is written and is still readable.
      recordStatus({ lock, backupDir: tmp, configuredIds: [], local: { ...good, durationMs: -3_600_000, outageMs: -1 }, attempts: [], logger });
    });
    expect(parseStatus(fs.readFileSync(file, "utf8"))?.local).toMatchObject({ durationMs: 0, outageMs: 0 });
  });
});

describe("warnDropped", () => {
  it("logs the entries a full status.json leaves out", async () => {
    const warnings: string[] = [];
    const configuredIds = Array.from({ length: 17 }, (_, index) => `D${index}`);
    const local = { outcome: "failed" as const, failureCode: "copy_failed" as const, durationMs: 1 };
    const attempts = configuredIds.map((id) => ({ id, outcome: "failed" as const, failureCode: "config_invalid" as const, snapshotId: "nightly-2026-12-13", durationMs: 0, verifiedAt: null }));
    await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock }) => {
      recordStatus({ lock, backupDir: tmp, configuredIds, local, attempts, logger: { ...logger, warn: (line) => warnings.push(line) } });
    });
    expect(warnings).toEqual(["status.json holds at most 16 destinations, so it leaves out, with their history: D16."]);
  });
});

/** Lets status.json be read and nothing write it, as on a full disk. */
function failWrites(): void {
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    if (String(args[0]).includes("status.json")) {
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    }
    return write(...args);
  });
}
afterEach(() => vi.restoreAllMocks());

describe("reportRun", () => {
  const ok = { outcome: "ok" as const, snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "online" as const, outageMs: 0 };
  const failed = { outcome: "failed" as const, failureCode: "commit_failed" as const, durationMs: 1 };
  const facts = (local: typeof ok | typeof failed) => ({ configuredIds: [], local, attempts: [] });
  type Body = Parameters<typeof reportRun>[1];

  /** Runs `body` as a backup does and returns every status it posted. */
  async function run(body: Body, unrecorded = () => facts(failed)): Promise<{ posted: BackupStatus[]; error: unknown }> {
    const posted: BackupStatus[] = [];
    let error: unknown = null;
    await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock }) => {
      const post = async (status: BackupStatus) => {
        expect(lock.held).toBe(true);
        posted.push(status);
      };
      await reportRun({ lock, backupDir: tmp, logger, unrecorded, post }, body).catch((thrown) => (error = thrown));
    });
    return { posted, error };
  }

  it("posts the failure of a run that could not write status.json, not the success the file still holds", async () => {
    const good = await run(async ({ record }) => record(facts(ok)));
    expect(good.posted.map((status) => status.local.lastOutcome)).toEqual(["ok"]);
    failWrites();
    const { posted, error } = await run(async ({ record }) => {
      record(facts(failed));
      throw new Error("no space");
    });
    expect(String(error)).toContain("no space");
    expect(parseStatus(fs.readFileSync(path.join(tmp, "status.json"), "utf8"))?.local.lastOutcome).toBe("ok");
    expect(posted).toHaveLength(1);
    expect(posted[0]!.local).toMatchObject({ lastOutcome: "failed", failureCode: "commit_failed", lastSuccessAt: good.posted[0]!.updatedAt });
  });

  it("records and posts a run that threw before it recorded anything", async () => {
    await run(async ({ record }) => record(facts(ok)));
    const { posted, error } = await run(async () => {
      throw new Error("unexpected");
    });
    expect(String(error)).toContain("unexpected");
    expect(posted.map((status) => status.local.failureCode)).toEqual(["commit_failed"]);
    expect(parseStatus(fs.readFileSync(path.join(tmp, "status.json"), "utf8"))).toEqual(posted[0]);
  });

  it("fails a run whose status the parser refuses, which would otherwise end well and tell no one", async () => {
    await run(async ({ record }) => record(facts(ok)));
    const before = fs.readFileSync(path.join(tmp, "status.json"), "utf8");
    const bad = { ...ok, snapshotId: "not a snapshot id" };
    const quiet = await run(async ({ record }) => record(facts(bad)));
    expect(quiet.posted).toEqual([]);
    expect(String(quiet.error)).toMatch(/could not be recorded or posted.*A snapshot this run committed is kept/);
    expect(fs.readFileSync(path.join(tmp, "status.json"), "utf8")).toBe(before);
    // A run that failed already keeps its own reason.
    const loud = await run(async ({ record }) => {
      record(facts(bad));
      throw new Error("no space");
    });
    expect(String(loud.error)).toContain("no space");
  });
});

describe("localPhaseLimitMs", () => {
  it("counts the helper image pull before the status post for either capture method, as the documented totals do", () => {
    const config = { healthUrl: "http://localhost/api/health", healthTimeoutMs: 60_000, copyTimeoutMs: 60 * 60_000 };
    const withToken = { CONFAB_BACKUP_STATUS_TOKEN_FILE: "/etc/confab/backup-status.token" };
    const limit = (mode: string, env: Record<string, string>) =>
      localPhaseLimitMs({ config, graceSeconds: 30, settings: parseOnlineSettings({ CONFAB_BACKUP_MODE: mode }).settings, env });
    // An online attempt that falls back because the image could not be pulled leaves a second pull to the post.
    for (const mode of ["online", "quiesced"]) {
      expect(limit(mode, withToken) - limit(mode, {}), mode).toBe(11 * 60_000 + 20_000);
    }
    const totalMinutes = (env: Record<string, string>) => Math.ceil((DRILL_YIELD_WAIT_MS + limit("online", env) + IMAGE_CHECK_LIMIT_MS) / 60_000);
    const guide = fs.readFileSync(path.join(import.meta.dirname, "../../docs/deployment.md"), "utf8");
    expect(guide).toContain(`With the defaults that is ${totalMinutes({})} minutes (${totalMinutes(withToken)} with a status token)`);
  });
});

describe("recordDrill", () => {
  const upload = (id: string) => ({ id, outcome: "ok" as const, snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, resticSnapshot: "abc01234", verifiedAt: null });
  const local = { outcome: "ok" as const, snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced" as const, outageMs: 1 };
  const statusFile = () => path.join(tmp, "status.json");

  it("records a pass and a failure under drills, leaves lastVerifiedAt to the nightly, and says what the last backup uploaded", async () => {
    await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock }) => {
      recordStatus({ lock, backupDir: tmp, configuredIds: ["NAS"], local, attempts: [upload("NAS")], logger });
      const before = JSON.parse(fs.readFileSync(statusFile(), "utf8"));
      expect(recordDrill({ lock, backupDir: tmp, id: "NAS", outcome: "ok", snapshotId: "nightly-2026-12-13", logger })).toMatchObject({ recorded: true, lastUploaded: "nightly-2026-12-13" });
      const passed = JSON.parse(fs.readFileSync(statusFile(), "utf8"));
      expect(passed.drills.NAS).toMatchObject({ lastOutcome: "ok", failureCode: null, lastPassedSnapshotId: "nightly-2026-12-13" });
      const { drills, ...rest } = passed;
      expect(rest).toEqual(before);
      expect(recordDrill({ lock, backupDir: tmp, id: "NAS", outcome: "failed", failureCode: "download_failed", logger }).recorded).toBe(true);
      const failed = JSON.parse(fs.readFileSync(statusFile(), "utf8"));
      expect(failed.drills.NAS).toMatchObject({ lastOutcome: "failed", failureCode: "download_failed", lastPassedAt: passed.drills.NAS.lastPassedAt });
      expect(fs.statSync(statusFile()).mode & 0o777).toBe(0o600);
    });
  });

  it("records a destination the last backup has no entry for, and writes nothing without status.json", async () => {
    await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock }) => {
      expect(recordDrill({ lock, backupDir: tmp, id: "NAS", outcome: "ok", logger })).toEqual({ recorded: false, refused: false, lastUploaded: null, status: null });
      expect(fs.existsSync(statusFile())).toBe(false);
      recordStatus({ lock, backupDir: tmp, configuredIds: ["NAS"], local, attempts: [upload("NAS")], logger });
      expect(recordDrill({ lock, backupDir: tmp, id: "OTHER", outcome: "failed", failureCode: "config_invalid", logger })).toMatchObject({ recorded: true, lastUploaded: null });
      expect(JSON.parse(fs.readFileSync(statusFile(), "utf8")).drills.OTHER.failureCode).toBe("config_invalid");
    });
  });

  it("writes only while the lock is held", async () => {
    let released: Parameters<typeof recordDrill>[0]["lock"] | null = null;
    await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock }) => {
      released = lock;
    });
    expect(() => recordDrill({ lock: released!, backupDir: tmp, id: "NAS", outcome: "ok", logger })).toThrow(/only while the backup lock is held/);
  });
});

describe("settleDrill", () => {
  const local = { outcome: "ok" as const, snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "online" as const, outageMs: 0 };
  type Value = Parameters<typeof settleDrill>[0]["value"];

  async function settle(value: Value): Promise<{ posted: unknown[]; warnings: string[]; error: unknown }> {
    const posted: unknown[] = [];
    const warnings: string[] = [];
    let error: unknown = null;
    await withBackupLock({ backupDir: tmp, purpose: "test", logger }, ({ lock }) =>
      settleDrill({ lock, value, backupDir: tmp, id: "NAS", logger: { ...logger, warn: (line) => warnings.push(line) }, post: async (facts) => posted.push(facts) }).catch((thrown) => (error = thrown)),
    );
    return { posted, warnings, error };
  }
  const record = () =>
    withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock }) => recordStatus({ lock, backupDir: tmp, configuredIds: ["NAS"], local, attempts: [], logger }));

  it("posts a drill that status.json could not hold, as that destination's drill, and leaves the file as it was", async () => {
    const { value: run } = await record();
    const before = fs.readFileSync(path.join(tmp, "status.json"), "utf8");
    failWrites();
    const { posted, warnings, error } = await settle({ ok: false, code: "download_failed", message: "" });
    expect(error).toBeNull();
    expect(posted).toEqual([{ drill: "NAS", status: { ...run, drills: { NAS: expect.objectContaining({ lastOutcome: "failed", failureCode: "download_failed" }) } } }]);
    expect(warnings.join("\n")).toMatch(/Could not write status\.json[^]*outcome was not recorded in status\.json/);
    expect(fs.readFileSync(path.join(tmp, "status.json"), "utf8")).toBe(before);
  });

  it("posts nothing for a drill that gave way or that has no status.json to record on", async () => {
    expect(await settle({ ok: true, value: "nightly-2026-12-13" })).toMatchObject({ posted: [], error: null });
    await record();
    expect((await settle({ ok: false, code: "gave_way", message: "" })).posted).toEqual([]);
  });

  it("fails a drill that passed when the parser refuses its status, and lets one that failed keep its own reason", async () => {
    await record();
    const passed = await settle({ ok: true, value: "not a snapshot id" });
    expect(passed.posted).toEqual([]);
    expect(String(passed.error)).toContain("could not be recorded or posted");
  });
});

describe("uploadAll", () => {
  function snapshotDir() {
    const dir = path.join(tmp, "nightly-2026-12-13");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "manifest.json"), "{}\n");
    return dir;
  }
  const manifest = {
    id: "nightly-2026-12-13",
    schemaVersion: 1,
    createdAt: "2026-12-13T03:00:07.123Z",
    data: { files: [] },
    config: { files: [], renderedCompose: { storage: "config/compose.rendered.json", size: 5 } },
  };

  it("stops the running destination on abort, starts no other, and records both as interrupted", async () => {
    const controller = new AbortController();
    const asked: string[] = [];
    const fake = async (options: ResticRunOptions): Promise<ResticRunResult> => {
      asked.push(options.destination.id);
      setTimeout(() => controller.abort("SIGTERM"), 5);
      await new Promise((resolve) => options.signal?.addEventListener("abort", resolve, { once: true }));
      return { exitCode: 130, stoppedBy: "signal", failureHint: null };
    };
    const settings: LoadedSettings = { destinations: destinations(["ONE", "TWO"]), resticImage: IMAGE, credentials: new Map() };
    const attempts = await uploadAll({
      settings,
      backupDir: tmp,
      snapshot: { dir: snapshotDir(), manifest, mode: "quiesced" },
      projectName: "confab",
      weekday: 1,
      signal: controller.signal,
      logger,
      run: fake,
      ensureImage: async () => true,
    });
    expect(asked).toEqual(["ONE"]);
    expect(attempts).toMatchObject([
      { id: "ONE", outcome: "failed", failureCode: "interrupted" },
      { id: "TWO", outcome: "failed", failureCode: "interrupted" },
    ]);
  });

  it("records every destination as interrupted when the signal comes during the image check", async () => {
    const controller = new AbortController();
    const asked: string[] = [];
    const attempts = await uploadAll({
      settings: { destinations: destinations(["ONE", "TWO"]), resticImage: IMAGE, credentials: new Map() },
      backupDir: tmp,
      snapshot: { dir: snapshotDir(), manifest, mode: "quiesced" },
      projectName: "confab",
      weekday: 1,
      signal: controller.signal,
      logger,
      run: async (options) => {
        asked.push(options.destination.id);
        return { exitCode: 0, stoppedBy: null, failureHint: null };
      },
      ensureImage: async () => {
        controller.abort("SIGHUP");
        return false;
      },
    });
    expect(asked).toEqual([]);
    expect(attempts.map((attempt) => [attempt.id, attempt.outcome === "failed" ? attempt.failureCode : null])).toEqual([
      ["ONE", "interrupted"],
      ["TWO", "interrupted"],
    ]);
  });

  it("fails every destination with image_unavailable, before any probe, when the image cannot be had", async () => {
    const asked: string[] = [];
    const fake = async (options: ResticRunOptions): Promise<ResticRunResult> => {
      asked.push(options.destination.id);
      return { exitCode: 0, stoppedBy: null, failureHint: null };
    };
    const attempts = await uploadAll({
      settings: { destinations: destinations(["ONE", "TWO"]), resticImage: IMAGE, credentials: new Map() },
      backupDir: tmp,
      snapshot: { dir: snapshotDir(), manifest, mode: "quiesced" },
      projectName: "confab",
      weekday: 1,
      signal: new AbortController().signal,
      logger,
      run: fake,
      ensureImage: async () => false,
    });
    expect(asked).toEqual([]);
    expect(attempts.map((attempt) => [attempt.id, attempt.outcome === "failed" ? attempt.failureCode : null])).toEqual([
      ["ONE", "image_unavailable"],
      ["TWO", "image_unavailable"],
    ]);
  });
});

describe("loadDestinationSettings", () => {
  /** A layout of real directories: the backup directory, a checkout, a data volume, and a NAS mount outside them all. */
  function layout() {
    const dirs = { backupDir: path.join(tmp, "backups"), repoRoot: path.join(tmp, "checkout"), volume: path.join(tmp, "volume"), nas: path.join(tmp, "nas") };
    for (const dir of Object.values(dirs)) {
      fs.mkdirSync(dir);
    }
    const secret = (name: string, content: string, mode = 0o600) => {
      const file = path.join(tmp, name);
      fs.writeFileSync(file, content, { mode });
      fs.chmodSync(file, mode);
      return file;
    };
    return { ...dirs, password: secret("pw", "secret\n"), secret };
  }
  function load(dirs: ReturnType<typeof layout>, env: Record<string, string>) {
    return loadDestinationSettings({ config: { backupDir: dirs.backupDir, repoRoot: dirs.repoRoot }, dataMount: { hostPath: dirs.volume }, env });
  }
  function rejectedIds(loaded: ReturnType<typeof load>) {
    if (!loaded.ok) {
      throw new Error(`unexpected global problems: ${loaded.problems.join("; ")}`);
    }
    return { usable: loaded.settings.destinations.map((entry) => entry.id), rejected: loaded.rejected.map((entry) => entry.id), problems: loaded.rejected.flatMap((entry) => entry.problems) };
  }

  it("refuses a local repository inside the live data volume, directly or through a link, including a path not created yet", () => {
    const dirs = layout();
    fs.symlinkSync(dirs.volume, path.join(dirs.nas, "link-to-volume"));
    fs.symlinkSync(dirs.backupDir, path.join(dirs.nas, "link-to-backups"));
    for (const repository of [
      path.join(dirs.volume, "repo"),
      path.join(dirs.nas, "link-to-volume"),
      path.join(dirs.nas, "link-to-volume", "repo"),
      path.join(dirs.nas, "link-to-backups", "sub-not-yet"),
      path.join(dirs.nas, "link-to-backups", "a", "b-not-yet"),
    ]) {
      const result = rejectedIds(load(dirs, { CONFAB_DESTINATIONS: "NAS", CONFAB_DEST_NAS_REPOSITORY: repository, CONFAB_DEST_NAS_PASSWORD_FILE: dirs.password }));
      expect(result.rejected, repository).toEqual(["NAS"]);
      expect(result.problems.join(" "), repository).toContain("inside or around the live data volume");
    }
    const fine = rejectedIds(load(dirs, { CONFAB_DESTINATIONS: "NAS", CONFAB_DEST_NAS_REPOSITORY: path.join(dirs.nas, "restic-not-yet"), CONFAB_DEST_NAS_PASSWORD_FILE: dirs.password }));
    expect(fine).toEqual({ usable: ["NAS"], rejected: [], problems: [] });
  });

  it("with no stack, refuses a repository in Docker's storage root, and reads one destination without the others", () => {
    const dirs = layout();
    const storage = path.join(tmp, "docker-storage");
    fs.mkdirSync(path.join(storage, "volumes"), { recursive: true });
    const env = {
      CONFAB_DESTINATIONS: "NAS,BROKEN",
      CONFAB_DEST_NAS_REPOSITORY: path.join(dirs.nas, "nas-repo"),
      CONFAB_DEST_NAS_PASSWORD_FILE: dirs.password,
      CONFAB_DEST_BROKEN_REPOSITORY: "not a repository",
      CONFAB_DEST_BROKEN_TYPO: "1",
    };
    const loadOnly = (extra: Record<string, string>) =>
      loadDestinationSettings({ config: { backupDir: dirs.backupDir, repoRoot: dirs.repoRoot }, dataMount: null, extraRoots: [storage], env: { ...env, ...extra }, only: "NAS" });
    const fine = loadOnly({});
    expect(fine.ok && fine.settings.destinations.map((entry) => entry.id)).toEqual(["NAS"]);
    for (const repository of [path.join(storage, "volumes", "confab_data", "_data"), storage]) {
      const refused = rejectedIds(loadOnly({ CONFAB_DEST_NAS_REPOSITORY: repository }));
      expect(refused.rejected, repository).toEqual(["NAS"]);
      expect(refused.problems.join(" ")).toContain("inside or around the live data volume");
    }
  });

  it("finds the data volume from the running stack, or Docker's storage when there is none", () => {
    const config = { projectOverride: "confab", composeFile: path.join(tmp, "compose.yaml") };
    const info = { Mounts: [{ Type: "volume", Name: "confab_data", Source: "/var/lib/docker/volumes/confab_data/_data", Destination: "/data" }] };
    expect(locateDataRoots(config, { findContainer: () => ({ info }), dockerRoot: () => "/srv/docker" })).toEqual({
      dataMount: expect.objectContaining({ hostPath: "/var/lib/docker/volumes/confab_data/_data" }),
      extraRoots: ["/srv/docker"],
    });
    expect(locateDataRoots(config, { findContainer: () => null, dockerRoot: () => "/srv/docker" })).toEqual({ dataMount: null, extraRoots: ["/srv/docker"] });
    expect(locateDataRoots(config, { findContainer: () => { throw new Error("two containers"); }, dockerRoot: () => null })).toEqual({ dataMount: null, extraRoots: [] });
    expect(locateDataRoots({ ...config, projectOverride: null }, { findContainer: () => ({ info }), dockerRoot: () => null }).dataMount).toBeNull();
  });

  it("resolves the deepest existing ancestor of a path that does not exist yet", () => {
    const dirs = layout();
    fs.symlinkSync(dirs.backupDir, path.join(dirs.nas, "link"));
    expect(realOrResolved(path.join(dirs.nas, "link", "x", "y"))).toBe(path.join(fs.realpathSync(dirs.backupDir), "x", "y"));
    expect(realOrResolved(path.join(dirs.nas, "missing"))).toBe(path.join(fs.realpathSync(dirs.nas), "missing"));
  });

  it("rejects only the destination whose secret file is wrong; the others stay usable", () => {
    const dirs = layout();
    const loose = dirs.secret("loose", "secret\n", 0o644);
    const env = {
      CONFAB_DESTINATIONS: "ONE,TWO",
      CONFAB_DEST_ONE_REPOSITORY: path.join(dirs.nas, "one"),
      CONFAB_DEST_ONE_PASSWORD_FILE: loose,
      CONFAB_DEST_TWO_REPOSITORY: path.join(dirs.nas, "two"),
      CONFAB_DEST_TWO_PASSWORD_FILE: dirs.password,
    };
    const result = rejectedIds(load(dirs, env));
    expect(result).toEqual({ usable: ["TWO"], rejected: ["ONE"], problems: ["ONE: the password file has mode 0644; it must be 0600 or 0400"] });
  });

  it("names a secret file whose owner changed, so only that destination is skipped", () => {
    const dirs = layout();
    const [destination] = parseDestinationsOk({ CONFAB_DESTINATIONS: "ONE", CONFAB_DEST_ONE_REPOSITORY: path.join(dirs.nas, "one"), CONFAB_DEST_ONE_PASSWORD_FILE: dirs.password });
    expect(loadSecrets(destination!, { uid: process.getuid!() + 1 }).problems).toEqual(["ONE: the password file is not owned by the account that runs the backup"]);
    expect(loadSecrets(destination!).problems).toEqual([]);
  });

  it("refuses a Google credentials file that is not a JSON object, and accepts one that is", () => {
    const dirs = layout();
    const gs = (file: string) => ({
      CONFAB_DESTINATIONS: "GCS",
      CONFAB_DEST_GCS_REPOSITORY: "gs:confab-backups:/prod",
      CONFAB_DEST_GCS_PASSWORD_FILE: dirs.password,
      CONFAB_DEST_GCS_GOOGLE_CREDENTIALS_FILE: file,
    });
    for (const [name, content] of [["text", "not json"], ["array", "[1]"], ["null", "null"], ["string", '"x"']] as const) {
      const result = rejectedIds(load(dirs, gs(dirs.secret(`gcs-${name}`, content))));
      expect(result.problems, name).toEqual([expect.stringMatching(/^GCS: the Google credentials file is not a JSON object/)]);
    }
    expect(rejectedIds(load(dirs, gs(dirs.secret("gcs-ok", '{"type":"service_account"}')))).usable).toEqual(["GCS"]);
  });
});

describe("planDestinations", () => {
  const options = { snapshotId: "nightly-2026-12-20", previousIds: ["OLD"] };
  const settings = { destinations: [] as Destination[], resticImage: IMAGE, credentials: new Map() };

  it("refuses one destination with config_invalid and lets the others upload", () => {
    const [two] = destinations(["TWO"]);
    const planned = planDestinations(
      { ok: true, settings: { ...settings, destinations: [two!] }, rejected: [{ id: "ONE", problems: ["ONE: the password file is empty"] }], namedIds: ["ONE", "TWO"] },
      options,
    );
    expect(planned.settings.destinations.map((entry) => entry.id)).toEqual(["TWO"]);
    expect(planned.refused).toEqual([{ id: "ONE", outcome: "failed", failureCode: "config_invalid", snapshotId: "nightly-2026-12-20", durationMs: 0, verifiedAt: null }]);
    expect(planned.configuredIds).toEqual(["ONE", "TWO"]);
    expect(planned.problems).toHaveLength(1);
    expect(planned.problems[0]).toContain("Destination ONE does not upload this run");
    expect(planned.problems[0]).toContain("ONE: the password file is empty");
  });

  it("uploads nothing on a global problem, refuses every destination it can name, and keeps the last status's others", () => {
    const planned = planDestinations({ ok: false, problems: ["CONFAB_DEST_ONE_KEEP_DAYLY is not a known destination setting"], namedIds: ["ONE", "TWO"] }, options);
    expect(planned.settings.destinations).toEqual([]);
    expect(planned.refused.map((attempt) => [attempt.id, attempt.outcome === "failed" ? attempt.failureCode : null])).toEqual([
      ["ONE", "config_invalid"],
      ["TWO", "config_invalid"],
    ]);
    expect(planned.configuredIds).toEqual(["ONE", "TWO", "OLD"]);
    expect(planned.problems[0]).toContain("no destination uploads this run; the local snapshot is still taken");
  });

  it("has nothing to say about settings that are fine", () => {
    expect(planDestinations({ ok: true, settings, rejected: [], namedIds: [] }, options)).toEqual({ settings, refused: [], configuredIds: [], problems: [], unusable: false });
  });
});

describe("ops.run", () => {
  it("fails a command that a signal ended, so a copy it was making is never taken as complete", () => {
    expect(runCommand("sh", ["-c", "kill -HUP $$"], { allowFailure: true }).status).toBe(129);
    expect(() => runCommand("sh", ["-c", "kill -TERM $$"])).toThrow();
    expect(runCommand("sh", ["-c", "exit 0"]).status).toBe(0);
  });
});

describe("the logger on a closed terminal or pipe", () => {
  it("drops lines it cannot write instead of ending the process", async () => {
    const opsUrl = new URL("../../scripts/lib/ops.mjs", import.meta.url).href;
    const script = `
      const ops = await import(${JSON.stringify(opsUrl)});
      const logger = ops.createLogger("t");
      await new Promise((resolve) => setTimeout(resolve, 200));
      for (let i = 0; i < 50; i += 1) { logger.info("line " + i); logger.error("line " + i); }
      await new Promise((resolve) => setTimeout(resolve, 200));
      process.exitCode = 7;`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.destroy();
    child.stderr.destroy();
    const code = await new Promise((resolve) => child.on("close", (exitCode) => resolve(exitCode)));
    expect(code).toBe(7);
  });
});
