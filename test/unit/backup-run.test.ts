import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { recordStatus, uploadAll, withBackupLock, type LoadedSettings } from "../../scripts/lib/backup-run.mjs";
import { parseDestinations, type Destination } from "../../scripts/lib/destination-config.mjs";
import { ensureResticImage, runRestic, type ResticRunOptions } from "../../scripts/lib/restic.mjs";
import type { ResticRunResult } from "../../scripts/lib/restic-commands.mjs";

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
  if (!parsed.ok) {
    throw new Error(parsed.problems.join("; "));
  }
  return parsed.settings.destinations;
}

/** Starts `node -e script` in place of the docker client, so the real process handling runs without Docker. */
function fakeDocker(script: string) {
  return ((_command: string, _args: readonly string[], options: object) => spawn(process.execPath, ["-e", script], options)) as unknown as typeof spawn;
}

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
    const { result, removed, elapsedMs } = await run(`process.on("SIGTERM", () => process.exit(130)); setInterval(() => {}, 1000);`, { timeoutMs: 200 });
    expect(result).toMatchObject({ exitCode: 130, stoppedBy: "timeout" });
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatch(/^confab-restic-[0-9a-f]{12}$/);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("stops a run when its signal aborts", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort("SIGTERM"), 100);
    const { result, removed } = await run(`process.on("SIGTERM", () => process.exit(130)); setInterval(() => {}, 1000);`, { signal: controller.signal });
    expect(result).toMatchObject({ exitCode: 130, stoppedBy: "signal" });
    expect(removed).toHaveLength(1);
  });

  it("removes the container and kills the client when SIGTERM is not enough", async () => {
    const { result, removed, elapsedMs } = await run(`process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`, { timeoutMs: 100 });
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
  it("holds the lock for the body, turns SIGTERM into an abort, and releases the lock before it lets go of the signal", async () => {
    const before = { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
    const lockFile = path.join(tmp, ".backup.lock");
    const outcome = await withBackupLock({ backupDir: tmp, purpose: "test", logger }, async ({ lock, signal }) => {
      expect(fs.existsSync(lockFile)).toBe(true);
      expect(lock.held).toBe(true);
      process.emit("SIGTERM", "SIGTERM");
      expect(signal.aborted).toBe(true);
      return "done";
    });
    expect(outcome).toEqual({ value: "done", interruptedBy: "SIGTERM" });
    expect(fs.existsSync(lockFile)).toBe(false);
    expect({ int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") }).toEqual(before);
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

  it("stops the running destination on abort and starts no other", async () => {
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
    expect(attempts).toMatchObject([{ id: "ONE", outcome: "failed", failureCode: "interrupted" }]);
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
