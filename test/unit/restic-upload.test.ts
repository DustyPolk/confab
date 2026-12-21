import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseDestinations, type Destination } from "../../scripts/lib/destination-config.mjs";
import { openResticSession, uploadToDestination, type ResticRunOptions } from "../../scripts/lib/restic.mjs";
import type { ResticRunResult } from "../../scripts/lib/restic-commands.mjs";

const IMAGE = `restic/restic:0.20.0@sha256:${"a".repeat(64)}`;
const SNAPSHOT_ID = "0257e7cc07aa";

const manifest = {
  id: "nightly-2026-12-13",
  schemaVersion: 1,
  createdAt: "2026-12-13T03:00:07.123Z",
  data: { files: [{ path: "confab-Workspace/a.sqlite", size: 10 }] },
  config: { files: [{ storage: "config/env", size: 3 }], renderedCompose: { storage: "config/compose.rendered.json", size: 5 } },
};
const MANIFEST_SIZE = 99;
const listing = [
  { path: "/snapshot/manifest.json", size: MANIFEST_SIZE },
  { path: "/snapshot/data/confab-Workspace/a.sqlite", size: 10 },
  { path: "/snapshot/config/env", size: 3 },
  { path: "/snapshot/config/compose.rendered.json", size: 5 },
];

function destination(extra: Record<string, string> = {}): Destination {
  const parsed = parseDestinations(
    {
      CONFAB_DESTINATIONS: "OFFSITE",
      CONFAB_DEST_OFFSITE_REPOSITORY: "s3:https://s3.example.com/confab-backups/prod",
      CONFAB_DEST_OFFSITE_PASSWORD_FILE: "/etc/confab/dest-offsite.password",
      ...extra,
    },
    { defaultResticImage: IMAGE },
  );
  if (!parsed.ok) {
    throw new Error(parsed.problems.join("; "));
  }
  return parsed.settings.destinations[0] as Destination;
}

/** The restic subcommand in an argument list: the first word after --json and its -o options. */
function subcommand(args: readonly string[]): string {
  let index = args.indexOf("--json") + 1;
  while (args[index] === "-o") {
    index += 2;
  }
  if (args[index] === "--no-lock") {
    index += 1;
  }
  return args[index] ?? "";
}

type Reply = Partial<ResticRunResult> & { lines?: string[]; takesMs?: number; hang?: boolean };

/**
 * A runner that answers each subcommand from `replies` and records what it
 * was asked. `takesMs` advances the fake clock; `hang` waits until the run's
 * signal aborts, as a stuck repository would.
 */
function fakeRunner(replies: Record<string, Reply> = {}, clock = { now: 0 }) {
  const calls: { command: string; args: readonly string[]; timeoutMs: number; mounted: boolean }[] = [];
  const defaults: Record<string, string[]> = {
    backup: [JSON.stringify({ message_type: "summary", snapshot_id: SNAPSHOT_ID, data_added_packed: 660 })],
    ls: listing.map((file) => JSON.stringify({ struct_type: "node", type: "file", ...file })),
  };
  const run = async (options: ResticRunOptions): Promise<ResticRunResult> => {
    const command = subcommand(options.resticArgs);
    calls.push({ command, args: options.resticArgs, timeoutMs: options.timeoutMs, mounted: options.snapshotDir !== null });
    const reply = replies[command] ?? {};
    if (reply.hang === true) {
      await new Promise((resolve) => options.signal?.addEventListener("abort", resolve, { once: true }));
      return { exitCode: 130, stoppedBy: "signal", failureHint: null };
    }
    clock.now += reply.takesMs ?? 1000;
    for (const line of reply.lines ?? defaults[command] ?? []) {
      options.onLine(line);
    }
    return { exitCode: reply.exitCode ?? 0, stoppedBy: reply.stoppedBy ?? null, failureHint: reply.failureHint ?? null };
  };
  return { run, calls };
}

let backupDir = "";
beforeEach(() => {
  backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "confab-restic-upload-"));
});
afterEach(() => {
  fs.rmSync(backupDir, { recursive: true, force: true });
});

const logLines: string[] = [];
const logger = {
  info: (message: string) => logLines.push(message),
  warn: (message: string) => logLines.push(message),
  error: (message: string) => logLines.push(message),
};

async function upload(dest: Destination, replies: Record<string, Reply> = {}, { weekday = 1, signal = null as AbortSignal | null } = {}) {
  const clock = { now: 1_000_000 };
  const fake = fakeRunner(replies, clock);
  const session = openResticSession({ destination: dest, image: IMAGE, backupDir, credentials: null, snapshotDir: "/var/backups/confab/nightly/nightly-2026-12-13", run: fake.run });
  const attempt = await uploadToDestination({
    session,
    manifest,
    manifestSize: MANIFEST_SIZE,
    projectName: "confab",
    mode: "quiesced",
    weekday,
    signal,
    probeTimeoutMs: 45_000,
    logger,
    now: () => clock.now,
  });
  return { attempt, calls: fake.calls };
}

describe("uploadToDestination", () => {
  it("probes, backs up with the snapshot mounted, lists, checks, and forgets, in that order", async () => {
    const { attempt, calls } = await upload(destination());
    expect(calls.map((call) => call.command)).toEqual(["cat", "backup", "ls", "check", "forget"]);
    expect(calls.map((call) => call.mounted)).toEqual([false, true, false, false, false]);
    expect(calls[0]?.timeoutMs).toBe(45_000);
    expect(attempt).toMatchObject({ id: "OFFSITE", outcome: "ok", snapshotId: manifest.id, resticSnapshot: SNAPSHOT_ID, bytes: 660 });
    expect(attempt.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(calls[1]?.args).toContain("confab-mode:quiesced");
  });

  it("skips the read-back at 0 percent and does not call the snapshot verified", async () => {
    const { attempt, calls } = await upload(destination({ CONFAB_DEST_OFFSITE_VERIFY_PERCENT: "0" }));
    expect(calls.map((call) => call.command)).toEqual(["cat", "backup", "ls", "forget"]);
    expect(attempt).toMatchObject({ outcome: "ok", verifiedAt: null });
  });

  it("prunes only on the prune weekday", async () => {
    const monday = await upload(destination({ CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "monday" }), {}, { weekday: 1 });
    expect(monday.calls.at(-1)?.args).toContain("--prune");
    const tuesday = await upload(destination({ CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "monday" }), {}, { weekday: 2 });
    expect(tuesday.calls.at(-1)?.args).not.toContain("--prune");
  });

  it.each([
    ["a probe cut off at its timeout", { cat: { exitCode: 130, stoppedBy: "timeout" as const } }, "repository_unreachable", ["cat"]],
    ["refused keys while probing", { cat: { exitCode: 130, stoppedBy: "timeout" as const, failureHint: "auth" as const } }, "auth_failed", ["cat"]],
    ["a wrong password", { cat: { exitCode: 12 } }, "wrong_password", ["cat"]],
    ["a failed backup", { backup: { exitCode: 1, lines: [] } }, "upload_failed", ["cat", "backup"]],
    ["a backup with no summary", { backup: { lines: [] } }, "upload_failed", ["cat", "backup"]],
    ["a locked repository at backup", { backup: { exitCode: 11, lines: [] } }, "repository_locked", ["cat", "backup"]],
    ["a failed listing", { ls: { exitCode: 1, lines: [] } }, "verify_failed", ["cat", "backup", "ls"]],
    ["a listing that differs from the manifest", { ls: { lines: [JSON.stringify({ struct_type: "node", type: "file", path: "/snapshot/manifest.json", size: 1 })] } }, "verify_failed", ["cat", "backup", "ls"]],
    ["a failed read-back", { check: { exitCode: 1 } }, "verify_failed", ["cat", "backup", "ls", "check"]],
    ["a failed forget", { forget: { exitCode: 1 } }, "retention_failed", ["cat", "backup", "ls", "check", "forget"]],
  ] as const)("records %s and stops there", async (_label, replies, failureCode, commands) => {
    const { attempt, calls } = await upload(destination(), replies as Record<string, Reply>);
    expect(attempt).toMatchObject({ outcome: "failed", failureCode });
    expect(calls.map((call) => call.command)).toEqual(commands);
  });

  it("gives each step what is left of one budget, the probe at most its own limit", async () => {
    const { attempt, calls } = await upload(destination({ CONFAB_DEST_OFFSITE_BUDGET_MINUTES: "10" }), {
      cat: { takesMs: 5_000 },
      backup: { takesMs: 300_000 },
      ls: { takesMs: 60_000 },
      check: { takesMs: 120_000 },
    });
    expect(attempt.outcome).toBe("ok");
    expect(calls.map((call) => [call.command, call.timeoutMs])).toEqual([
      ["cat", 45_000],
      ["backup", 600_000 - 5_000],
      ["ls", 600_000 - 305_000],
      ["check", 600_000 - 365_000],
      ["forget", 600_000 - 485_000],
    ]);
  });

  it("fails with budget_exceeded when a step uses up the budget, and runs nothing after it", async () => {
    const { attempt, calls } = await upload(destination({ CONFAB_DEST_OFFSITE_BUDGET_MINUTES: "1" }), {
      backup: { takesMs: 55_000, exitCode: 130, stoppedBy: "timeout", lines: [] },
    });
    expect(attempt).toMatchObject({ outcome: "failed", failureCode: "budget_exceeded" });
    expect(calls.map((call) => call.command)).toEqual(["cat", "backup"]);
  });

  it("does not start a step once the budget is spent", async () => {
    const { attempt, calls } = await upload(destination({ CONFAB_DEST_OFFSITE_BUDGET_MINUTES: "1" }), { backup: { takesMs: 59_000 } });
    expect(attempt).toMatchObject({ outcome: "failed", failureCode: "budget_exceeded" });
    expect(calls.map((call) => call.command)).toEqual(["cat", "backup"]);
  });

  it("stops the running step when the run's signal aborts, records interrupted, and starts nothing else", async () => {
    const controller = new AbortController();
    const pending = upload(destination(), { backup: { hang: true } }, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort("SIGTERM");
    const { attempt, calls } = await pending;
    expect(attempt).toMatchObject({ outcome: "failed", failureCode: "interrupted" });
    expect(calls.map((call) => call.command)).toEqual(["cat", "backup"]);
  });

  it("starts nothing when the signal aborted before the attempt", async () => {
    const controller = new AbortController();
    controller.abort("SIGINT");
    const { attempt, calls } = await upload(destination(), {}, { signal: controller.signal });
    expect(attempt).toMatchObject({ outcome: "failed", failureCode: "interrupted" });
    expect(calls).toEqual([]);
  });

  it("keeps the read-back time when only retention failed", async () => {
    const { attempt } = await upload(destination(), { forget: { exitCode: 1 } });
    expect(attempt.verifiedAt).not.toBeNull();
  });
});
