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
  return args[index] ?? "";
}

type Reply = Partial<ResticRunResult> & { lines?: string[] };

/** A runner that answers each subcommand from `replies` and records what it was asked. */
function fakeRunner(replies: Record<string, Reply> = {}) {
  const calls: { command: string; args: readonly string[]; timeoutMs: number; mounted: boolean }[] = [];
  const defaults: Record<string, string[]> = {
    backup: [JSON.stringify({ message_type: "summary", snapshot_id: SNAPSHOT_ID, data_added_packed: 660 })],
    ls: listing.map((file) => JSON.stringify({ struct_type: "node", type: "file", ...file })),
  };
  const run = async (options: ResticRunOptions): Promise<ResticRunResult> => {
    const command = subcommand(options.resticArgs);
    calls.push({ command, args: options.resticArgs, timeoutMs: options.timeoutMs, mounted: options.snapshotDir !== null });
    const reply = replies[command] ?? {};
    for (const line of reply.lines ?? defaults[command] ?? []) {
      options.onLine(line);
    }
    return { exitCode: reply.exitCode ?? 0, timedOut: reply.timedOut ?? false, failureHint: reply.failureHint ?? null };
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

async function upload(dest: Destination, replies: Record<string, Reply> = {}, { weekday = 1 } = {}) {
  const fake = fakeRunner(replies);
  const session = openResticSession({ destination: dest, image: IMAGE, backupDir, credentials: null, snapshotDir: "/var/backups/confab/nightly/nightly-2026-12-13", run: fake.run });
  const attempt = await uploadToDestination({
    session,
    manifest,
    manifestSize: MANIFEST_SIZE,
    projectName: "confab",
    mode: "quiesced",
    weekday,
    timeoutMs: 600_000,
    probeTimeoutMs: 45_000,
    logger,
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

  it("skips the read-back at 0 percent", async () => {
    const { attempt, calls } = await upload(destination({ CONFAB_DEST_OFFSITE_VERIFY_PERCENT: "0" }));
    expect(calls.map((call) => call.command)).toEqual(["cat", "backup", "ls", "forget"]);
    expect(attempt.outcome).toBe("ok");
  });

  it("prunes only on the prune weekday", async () => {
    const monday = await upload(destination({ CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "monday" }), {}, { weekday: 1 });
    expect(monday.calls.at(-1)?.args).toContain("--prune");
    const tuesday = await upload(destination({ CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "monday" }), {}, { weekday: 2 });
    expect(tuesday.calls.at(-1)?.args).not.toContain("--prune");
  });

  it.each([
    ["a probe cut off at its timeout", { cat: { exitCode: null, timedOut: true } }, "repository_unreachable", ["cat"]],
    ["refused keys while probing", { cat: { exitCode: null, timedOut: true, failureHint: "auth" as const } }, "auth_failed", ["cat"]],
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

  it("keeps the read-back time when only retention failed", async () => {
    const { attempt } = await upload(destination(), { forget: { exitCode: 1 } });
    expect(attempt.verifiedAt).not.toBeNull();
  });
});
