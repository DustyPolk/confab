import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { STOP_SIGNALS } from "../../scripts/lib/backup-run.mjs";
import { listDestination } from "../../scripts/lib/remote-fetch.mjs";
import { runForDestination } from "../../scripts/lib/remote-run.mjs";
import type { ResticRunOptions } from "../../scripts/lib/restic.mjs";

const logLines: string[] = [];
const logger = { info: (m: string) => logLines.push(m), warn: (m: string) => logLines.push(m), error: (m: string) => logLines.push(m) };

let tmp = "";
let config: { backupDir: string; repoRoot: string; projectOverride: string | null; composeFile: string };
let env: Record<string, string>;
const lockFile = () => path.join(config.backupDir, ".backup.lock");

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "confab-remote-run-"));
  config = { backupDir: path.join(tmp, "backups"), repoRoot: path.join(tmp, "checkout"), projectOverride: "confab", composeFile: path.join(tmp, "checkout", "compose.yaml") };
  fs.mkdirSync(config.backupDir, { mode: 0o700 });
  fs.mkdirSync(config.repoRoot);
  const password = path.join(tmp, "pw");
  fs.writeFileSync(password, "secret\n", { mode: 0o600 });
  env = {
    CONFAB_DESTINATIONS: "NAS,OFFSITE",
    CONFAB_DEST_NAS_REPOSITORY: path.join(tmp, "nas"),
    CONFAB_DEST_NAS_PASSWORD_FILE: password,
    CONFAB_DEST_OFFSITE_REPOSITORY: "s3:https://s3.example.com/confab-backups/prod",
    CONFAB_DEST_OFFSITE_PASSWORD_FILE: password,
  };
  logLines.length = 0;
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const deps = (overrides: object = {}) => ({
  locateRoots: () => ({ dataMount: null, extraRoots: [] }),
  ensureImage: async () => true,
  ...overrides,
});
const run = (id: string, body: Parameters<typeof runForDestination>[1], extra: object = {}) =>
  runForDestination({ config, id, purpose: "test", logger, env, deps: deps(), ...extra } as never, body as never) as Promise<{ value: any; interruptedBy: string | null }>;

describe("runForDestination", () => {
  it("a stop signal it is given stops the restic image pull, and the body does not run", async () => {
    const stop = new AbortController();
    let pullSignal: AbortSignal | null = null;
    const ensureImage = ({ signal }: { signal: AbortSignal }) =>
      new Promise<boolean>((resolve) => {
        pullSignal = signal;
        signal.addEventListener("abort", () => resolve(false), { once: true });
        setImmediate(() => stop.abort("yield"));
      });
    let ran = false;
    const { value, interruptedBy } = await run("NAS", async () => ((ran = true), "ran"), { stop: stop.signal, deps: deps({ ensureImage }) });
    expect(pullSignal!.aborted).toBe(true);
    expect(value).toMatchObject({ ok: false, code: "interrupted" });
    expect(interruptedBy).toBe(null);
    expect(ran).toBe(false);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("refuses a destination ID that is not an ID before taking the lock or reading settings", async () => {
    let located = false;
    const { value } = await run("nas", async () => "ran", { deps: deps({ locateRoots: () => ((located = true), { dataMount: null, extraRoots: [] }) }) });
    expect(value).toMatchObject({ ok: false, code: "config_invalid" });
    expect(located).toBe(false);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("is not stopped by a mistake in another destination's settings or a typo in the list's other keys", async () => {
    env.CONFAB_DEST_OFFSITE_KEEP_DAILEY = "3";
    env.CONFAB_DEST_OFFSITE_REPOSITORY = "not a repository";
    env.CONFAB_DEST_GHOST_REPOSITORY = "/x";
    const { value } = await run("NAS", async ({ destination }) => destination.id);
    expect(value).toBe("NAS");
  });

  it("names the destination whose own settings are wrong, and does not run the body", async () => {
    env.CONFAB_DEST_NAS_KEEP_DAILY = "many";
    let ran = false;
    const { value } = await run("NAS", async () => ((ran = true), "ran"));
    expect(value).toMatchObject({ ok: false, code: "config_invalid" });
    expect(value.message).toContain("CONFAB_DEST_NAS_KEEP_DAILY");
    expect(ran).toBe(false);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("refuses an ID that is not in CONFAB_DESTINATIONS, and a secret file with loose permissions", async () => {
    expect((await run("OTHER", async () => "ran")).value).toMatchObject({ ok: false, code: "config_invalid" });
    fs.chmodSync(path.join(tmp, "pw"), 0o644);
    const loose = await run("NAS", async () => "ran");
    expect(loose.value).toMatchObject({ ok: false, code: "config_invalid" });
    expect(loose.value.message).toContain("0644");
  });

  it("reports an image it cannot find, or a stop that came while it looked, without running the body", async () => {
    expect((await run("NAS", async () => "ran", { deps: deps({ ensureImage: async () => false }) })).value).toMatchObject({ ok: false, code: "image_unavailable" });
    const stopped = await run("NAS", async () => "ran", {
      deps: deps({
        ensureImage: async ({ signal }: { signal: AbortSignal }) => {
          process.emit("SIGTERM", "SIGTERM");
          expect(signal.aborted).toBe(true);
          return false;
        },
      }),
    });
    expect(stopped.value).toMatchObject({ ok: false, code: "interrupted" });
    expect(stopped.interruptedBy).toBe("SIGTERM");
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("holds the lock for the body, removes an earlier run's downloads first, and releases the lock after", async () => {
    const stale = path.join(config.backupDir, ".staging-remote-nightly-2026-12-13-1-x-y");
    fs.mkdirSync(path.join(stale, "snapshot", "data"), { recursive: true });
    fs.chmodSync(path.join(stale, "snapshot", "data"), 0o000);
    const seen: boolean[] = [];
    const { value } = await run("NAS", async ({ lock }) => {
      seen.push(lock !== null, fs.existsSync(lockFile()), fs.existsSync(stale));
      return "ran";
    });
    expect(value).toBe("ran");
    expect(seen).toEqual([true, true, false]);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("without the lock (listing) takes none and leaves the backup directory alone", async () => {
    const stale = path.join(config.backupDir, ".staging-remote-nightly-2026-12-13-1-x-y");
    fs.mkdirSync(stale);
    const seen: unknown[] = [];
    await run("NAS", async ({ lock }) => (seen.push(lock, fs.existsSync(lockFile()), fs.existsSync(stale)), "ran"), { lock: false });
    expect(seen).toEqual([null, false, true]);
  });

  it("refuses to start while another run holds the lock, and releases nothing of that run", async () => {
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, purpose: "other", startedAt: new Date().toISOString() }));
    await expect(run("NAS", async () => "ran")).rejects.toThrow();
    expect(fs.existsSync(lockFile())).toBe(true);
  });

  it.each(STOP_SIGNALS)("%s stops the body, releases the lock, and takes its handler off", async (name) => {
    const before = process.listenerCount(name);
    const outcome = await run("NAS", async ({ signal }) => {
      expect(process.listenerCount(name)).toBe(before + 1);
      setTimeout(() => process.emit(name, name), 10);
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return "stopped";
    });
    expect(outcome).toEqual({ value: "stopped", interruptedBy: name });
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(process.listenerCount(name)).toBe(before);
  });

  it("releases the lock and the handlers when the body throws", async () => {
    const before = process.listenerCount("SIGINT");
    await expect(run("NAS", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("listDestination", () => {
  const fakeRun = (script: (verb: string, options: ResticRunOptions) => string[]) => async (options: ResticRunOptions) => {
    let index = options.resticArgs.indexOf("--json") + 1;
    while (options.resticArgs[index] === "-o") index += 2;
    if (options.resticArgs[index] === "--no-lock") index += 1;
    for (const line of script(options.resticArgs[index] ?? "", options)) options.onLine(line);
    return { exitCode: 0, stoppedBy: null, failureHint: null };
  };

  it("prints the snapshots newest first from validated fields only, and runs no download", async () => {
    const written: string[] = [];
    const verbs: string[] = [];
    const hostile = JSON.stringify([
      { id: "a".repeat(64), time: "2026-12-12T08:00:00Z", hostname: "confab", tags: ["confab", "confab-id:nightly-2026-12-12"] },
      { id: "b".repeat(64), time: "2026-12-13T08:00:00Z", hostname: "\u001b[2Jevil\u0007", tags: ["confab", "confab-id:nightly-2026-12-13"] },
      { id: "c".repeat(64), time: "2026-12-14T08:00:00Z", hostname: "x", tags: ["confab", "confab-id:../../etc/passwd"] },
    ]);
    const result = await run(
      "NAS",
      async ({ destination, openSession, signal }) => listDestination({ openSession, destination, signal, write: (text: string) => written.push(text) }),
      { lock: false, deps: deps({ run: fakeRun((verb) => (verbs.push(verb), verb === "snapshots" ? [hostile] : []) ) }) },
    );
    expect(result.value).toEqual({ ok: true });
    expect(verbs).toEqual(["cat", "snapshots"]);
    const text = written.join("");
    expect(text.indexOf("nightly-2026-12-13")).toBeLessThan(text.indexOf("nightly-2026-12-12"));
    expect(text).toContain("1 entries were skipped");
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
    expect(text).not.toContain("passwd");
    expect(text).toContain("--from NAS --snapshot <ID>");
  });

  it("reports a repository it cannot open by its failure code", async () => {
    const result = await run(
      "NAS",
      async ({ destination, openSession, signal }) => listDestination({ openSession, destination, signal, write: () => {} }),
      { lock: false, deps: deps({ run: async () => ({ exitCode: 12, stoppedBy: null, failureHint: null }) }) },
    );
    expect(result.value).toMatchObject({ ok: false, code: "wrong_password" });
  });
});
