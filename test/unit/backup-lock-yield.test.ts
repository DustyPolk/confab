import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as ops from "../../scripts/lib/ops.mjs";

const OPS = path.resolve(__dirname, "../../scripts/lib/ops.mjs");
const quiet = { info() {}, warn() {}, error() {} };

let tmp: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "confab-lock-yield-"));
});

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * A process that takes the lock with `purpose`, prints "held", and (when
 * `yields`) releases it once a yield request appears, printing "gave way".
 */
async function holder(purpose: string, { yields }: { yields: boolean }) {
  const script = `
    const ops = await import(${JSON.stringify(OPS)});
    const lock = ops.acquireLock({ backupDir: ${JSON.stringify(tmp)}, purpose: ${JSON.stringify(purpose)} });
    process.stdout.write("held\\n");
    setInterval(() => {
      if (${yields} && ops.drillYieldRequested(${JSON.stringify(tmp)})) {
        lock.release();
        process.stdout.write("gave way\\n");
        process.exit(75);
      }
    }, 100);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  await ops.poll(() => (output.includes("held") ? true : undefined), "the holder to take the lock", 10_000, 20);
  return { child, output: () => output, exited: new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code))) };
}

describe("acquireLock and a restore drill", () => {
  it("a backup asks a running drill to give way, waits for it, takes the lock, and clears the request", async () => {
    const drill = await holder("restore drill NAS", { yields: true });
    const started = Date.now();
    const lock = ops.acquireLock({ backupDir: tmp, purpose: "backup nightly-2026-12-20", logger: quiet, drillWaitMs: 20_000 });
    expect(lock.held).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await drill.exited).toBe(75);
    expect(drill.output()).toContain("gave way");
    expect(fs.existsSync(path.join(tmp, ops.DRILL_YIELD_FILE))).toBe(false);
    expect(JSON.parse(fs.readFileSync(lock.path, "utf8")).purpose).toBe("backup nightly-2026-12-20");
    lock.release();
  });

  it("gives up after the wait when the drill does not give way, and says so", async () => {
    await holder("restore drill NAS", { yields: false });
    let error: unknown;
    try {
      ops.acquireLock({ backupDir: tmp, purpose: "backup nightly-2026-12-20", logger: quiet, drillWaitMs: 1_500 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ops.LockHeldError);
    expect((error as Error).message).toMatch(/did not give way within/);
    expect(fs.existsSync(path.join(tmp, ops.DRILL_YIELD_FILE))).toBe(false);
  });

  it("does not wait for a backup or restore, nor for a drill that is no longer running", async () => {
    const backup = await holder("backup nightly-2026-12-20", { yields: false });
    const started = Date.now();
    expect(() => ops.acquireLock({ backupDir: tmp, purpose: "restore nightly-2026-12-13", logger: quiet, drillWaitMs: 20_000 })).toThrow(ops.LockHeldError);
    expect(Date.now() - started).toBeLessThan(2_000);
    backup.child.kill("SIGKILL");
    await backup.exited;
    // The killed holder left its lock file; its pid is gone.
    fs.writeFileSync(path.join(tmp, ".backup.lock"), `${JSON.stringify({ purpose: "restore drill NAS", pid: backup.child.pid, startedAt: new Date().toISOString() })}\n`);
    const again = Date.now();
    let error: unknown;
    try {
      ops.acquireLock({ backupDir: tmp, purpose: "backup nightly-2026-12-21", logger: quiet, drillWaitMs: 20_000 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ops.LockHeldError);
    expect((error as InstanceType<typeof ops.LockHeldError>).holderAlive).toBe(false);
    expect(Date.now() - again).toBeLessThan(2_000);
  });

  it("a drill never waits: it is told who holds the lock and whether that process runs", async () => {
    await holder("backup nightly-2026-12-20", { yields: false });
    let error: unknown;
    try {
      ops.acquireLock({ backupDir: tmp, purpose: "restore drill NAS", logger: quiet });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ops.LockHeldError);
    expect((error as InstanceType<typeof ops.LockHeldError>).holderAlive).toBe(true);
    expect((error as InstanceType<typeof ops.LockHeldError>).holder!.purpose).toBe("backup nightly-2026-12-20");
    expect(fs.existsSync(path.join(tmp, ops.DRILL_YIELD_FILE))).toBe(false);
  });

  it("counts a yield request only while it is fresh, so one a killed backup left does not stop the next drill", () => {
    const request = path.join(tmp, ops.DRILL_YIELD_FILE);
    fs.writeFileSync(request, "{}\n");
    expect(ops.drillYieldRequested(tmp)).toBe(true);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(request, old, old);
    expect(ops.drillYieldRequested(tmp)).toBe(false);
  });

  it("does not count a yield request dated in the future", () => {
    const request = path.join(tmp, ops.DRILL_YIELD_FILE);
    fs.writeFileSync(request, "{}\n");
    for (const ahead of [60_000, 5_000]) {
      const future = new Date(Date.now() + ahead);
      fs.utimesSync(request, future, future);
      expect(ops.drillYieldRequested(tmp)).toBe(false);
    }
  });

  it("a drill does not ask another drill to give way, and does not wait for it", async () => {
    await holder("restore drill NAS", { yields: true });
    const started = Date.now();
    let error: unknown;
    try {
      ops.acquireLock({ backupDir: tmp, purpose: "restore drill OFFSITE", logger: quiet, drillWaitMs: 20_000 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ops.LockHeldError);
    expect((error as InstanceType<typeof ops.LockHeldError>).holderAlive).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fs.existsSync(path.join(tmp, ops.DRILL_YIELD_FILE))).toBe(false);
  });
});

/** A long-running process that has nothing to do with backups, standing in for whatever reused a pid. */
function unrelatedProcess() {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  children.push(child);
  return child;
}

const lockFile = () => path.join(tmp, ".backup.lock");
const readLock = () => JSON.parse(fs.readFileSync(lockFile(), "utf8"));

function lockError(purpose: string, drillWaitMs = 20_000) {
  try {
    ops.acquireLock({ backupDir: tmp, purpose, logger: quiet, drillWaitMs });
  } catch (error) {
    return error as InstanceType<typeof ops.LockHeldError>;
  }
  throw new Error("acquireLock succeeded");
}

describe("acquireLock and a lock a killed run left", () => {
  it("records who holds the lock well enough to tell later whether that process still runs", async () => {
    const drill = await holder("restore drill NAS", { yields: false });
    const recorded = readLock();
    expect(recorded.pid).toBe(drill.child.pid);
    expect(recorded.bootId).toBe(fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
    const stat = fs.readFileSync(`/proc/${drill.child.pid}/stat`, "utf8");
    expect(recorded.processStart).toBe(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  });

  it("a backup takes over at once the lock of a drill killed with SIGKILL", async () => {
    const drill = await holder("restore drill NAS", { yields: false });
    drill.child.kill("SIGKILL");
    await drill.exited;
    const started = Date.now();
    const lock = ops.acquireLock({ backupDir: tmp, purpose: "backup nightly-2026-12-20", logger: quiet, drillWaitMs: 20_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(readLock().purpose).toBe("backup nightly-2026-12-20");
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith(".backup.lock"))).toEqual([".backup.lock"]);
    lock.release();
  });

  it("a backup takes over at once a drill's lock whose pid now belongs to an unrelated process", async () => {
    const drill = await holder("restore drill NAS", { yields: false });
    const recorded = readLock();
    drill.child.kill("SIGKILL");
    await drill.exited;
    const stranger = unrelatedProcess();
    fs.writeFileSync(lockFile(), `${JSON.stringify({ ...recorded, pid: stranger.pid })}\n`);
    const started = Date.now();
    const lock = ops.acquireLock({ backupDir: tmp, purpose: "backup nightly-2026-12-20", logger: quiet, drillWaitMs: 20_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fs.existsSync(path.join(tmp, ops.DRILL_YIELD_FILE))).toBe(false);
    expect(stranger.exitCode).toBe(null);
    lock.release();
  });

  it("a backup takes over a drill's lock written before a reboot, even if its pid runs now", async () => {
    const stranger = unrelatedProcess();
    const stat = fs.readFileSync(`/proc/${stranger.pid}/stat`, "utf8");
    const processStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const lockText = { purpose: "restore drill NAS", pid: stranger.pid, startedAt: new Date().toISOString(), bootId: "00000000-0000-0000-0000-000000000000", processStart };
    fs.writeFileSync(lockFile(), `${JSON.stringify(lockText)}\n`);
    const lock = ops.acquireLock({ backupDir: tmp, purpose: "restore nightly-2026-12-13", logger: quiet, drillWaitMs: 20_000 });
    expect(readLock().purpose).toBe("restore nightly-2026-12-13");
    lock.release();
  });

  it("a drill takes over the lock of a drill killed with SIGKILL", async () => {
    const drill = await holder("restore drill NAS", { yields: false });
    drill.child.kill("SIGKILL");
    await drill.exited;
    const lock = ops.acquireLock({ backupDir: tmp, purpose: "restore drill OFFSITE", logger: quiet });
    expect(readLock().purpose).toBe("restore drill OFFSITE");
    lock.release();
  });

  it("never takes over the lock of a killed backup or restore, and names every unit and script to check", async () => {
    for (const purpose of ["backup nightly-2026-12-20", "restore nightly-2026-12-13"]) {
      const run = await holder(purpose, { yields: false });
      run.child.kill("SIGKILL");
      await run.exited;
      for (const taker of ["backup nightly-2026-12-21", "restore drill NAS"]) {
        const error = lockError(taker);
        expect(error).toBeInstanceOf(ops.LockHeldError);
        expect(error.holderAlive).toBe(false);
        for (const name of ["confab-backup.service", "confab-backup-verify.service", "scripts/backup.mjs", "scripts/restore.mjs", "scripts/backup-verify.mjs"]) {
          expect(error.message).toContain(name);
        }
      }
      expect(readLock().purpose).toBe(purpose);
      fs.rmSync(lockFile());
    }
  });

  it("still asks a drill that runs to give way, rather than taking its lock", async () => {
    const drill = await holder("restore drill NAS", { yields: false });
    const error = lockError("backup nightly-2026-12-20", 1_000);
    expect(error.message).toMatch(/did not give way within/);
    expect(error.holderAlive).toBe(true);
    expect(drill.child.exitCode).toBe(null);
    expect(readLock().pid).toBe(drill.child.pid);
  });
});
