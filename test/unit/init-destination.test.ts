import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseDestinations, type Destination } from "../../scripts/lib/destination-config.mjs";
import { initDestination } from "../../scripts/lib/init-destination.mjs";
import type { ResticRunOptions } from "../../scripts/lib/restic.mjs";
import type { ResticRunResult } from "../../scripts/lib/restic-commands.mjs";

const IMAGE = `restic/restic:0.20.0@sha256:${"a".repeat(64)}`;

let tmp = "";
let warnings: string[] = [];
const logger = { info: () => {}, warn: (message: string) => warnings.push(message), error: () => {} };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "confab-init-"));
  fs.mkdirSync(path.join(tmp, "repo"));
  warnings = [];
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function destination(): Destination {
  const parsed = parseDestinations(
    { CONFAB_DESTINATIONS: "NAS", CONFAB_DEST_NAS_REPOSITORY: path.join(tmp, "repo"), CONFAB_DEST_NAS_PASSWORD_FILE: path.join(tmp, "secrets", "nas.password") },
    { defaultResticImage: IMAGE },
  );
  if (!parsed.ok) {
    throw new Error(parsed.problems.join("; "));
  }
  return parsed.settings.destinations[0]!;
}

/** Answers `cat config` (the probe), `snapshots`, and `init` from `replies`. */
function fakeRestic(replies: Partial<Record<"cat" | "snapshots" | "init", Partial<ResticRunResult> & { lines?: string[] }>>) {
  const asked: string[] = [];
  const run = async (options: ResticRunOptions): Promise<ResticRunResult> => {
    const command = (["cat", "snapshots", "init"] as const).find((name) => options.resticArgs.includes(name))!;
    asked.push(command);
    const reply = replies[command] ?? {};
    for (const line of reply.lines ?? []) {
      options.onLine(line);
    }
    return { exitCode: reply.exitCode ?? 0, stoppedBy: reply.stoppedBy ?? null, failureHint: reply.failureHint ?? null };
  };
  return { run, asked };
}

function init(run: ReturnType<typeof fakeRestic>["run"], { projectName = "confab", allowOtherInstall = false } = {}) {
  return initDestination({ destination: destination(), image: IMAGE, backupDir: path.join(tmp, "backups"), projectName, allowOtherInstall, logger, run, ensureImage: async () => true });
}

describe("initDestination", () => {
  it("creates a 0600 password file and the repository", async () => {
    const fake = fakeRestic({ cat: { exitCode: 10 } });
    await init(fake.run);
    expect(fake.asked).toEqual(["cat", "init"]);
    expect(fs.statSync(destination().passwordFile).mode & 0o777).toBe(0o600);
  });

  it("removes the new password file when the location could not be reached, since no repository can use it", async () => {
    const fake = fakeRestic({ cat: { exitCode: 1, failureHint: "network" } });
    await expect(init(fake.run)).rejects.toThrow(/repository_unreachable/);
    expect(fs.existsSync(destination().passwordFile)).toBe(false);
  });

  it("keeps the new password file once restic init has started, and says so", async () => {
    const fake = fakeRestic({ cat: { exitCode: 10 }, init: { exitCode: 130, stoppedBy: "timeout" } });
    await expect(init(fake.run)).rejects.toThrow(/restic init failed/);
    expect(fs.existsSync(destination().passwordFile)).toBe(true);
    expect(warnings.join(" ")).toContain("Kept the new password file");
  });

  it("leaves an existing password file alone on failure", async () => {
    fs.mkdirSync(path.join(tmp, "secrets"), { mode: 0o700 });
    fs.writeFileSync(destination().passwordFile, "existing\n", { mode: 0o600 });
    const fake = fakeRestic({ cat: { exitCode: 1, failureHint: "network" } });
    await expect(init(fake.run)).rejects.toThrow();
    expect(fs.readFileSync(destination().passwordFile, "utf8")).toBe("existing\n");
  });

  it("refuses a repository holding another install's snapshots unless told otherwise", async () => {
    const listing = { lines: [JSON.stringify([{ tags: ["confab"], hostname: "confab-confab" }, { tags: ["confab"], hostname: "confab-other" }])] };
    await expect(init(fakeRestic({ snapshots: listing }).run)).rejects.toThrow(/another Confab install/);
    const allowed = fakeRestic({ snapshots: listing });
    await init(allowed.run, { allowOtherInstall: true });
    expect(allowed.asked).toEqual(["cat", "snapshots"]);
  });

  it("stops before any restic run when the image cannot be had, and removes the new password file", async () => {
    const fake = fakeRestic({});
    await expect(
      initDestination({ destination: destination(), image: IMAGE, backupDir: path.join(tmp, "backups"), projectName: "confab", allowOtherInstall: false, logger, run: fake.run, ensureImage: async () => false }),
    ).rejects.toThrow(/could not be pulled/);
    expect(fake.asked).toEqual([]);
    expect(fs.existsSync(destination().passwordFile)).toBe(false);
  });

  it("adopts its own repository and refuses one with snapshots that are not Confab's", async () => {
    await init(fakeRestic({ snapshots: { lines: [JSON.stringify([{ tags: ["confab"], hostname: "confab-confab" }])] } }).run);
    await expect(init(fakeRestic({ snapshots: { lines: [JSON.stringify([{ tags: ["other"], hostname: "confab-confab" }])] } }).run)).rejects.toThrow(/not Confab's/);
  });
});
