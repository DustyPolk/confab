import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  cleanupStaleArtifacts,
  PREVIOUS_CONFIG_DIR_PREFIX,
  removeStalePreviousConfigDirs,
  reportPreviousConfigDirs,
} from "../../scripts/lib/ops.mjs";

/**
 * A restore saves the configuration it replaces, secrets included, in
 * `.restore-previous-config-*`. A crash or a failed roll-back leaves that
 * directory, so the restore's start and the nightly backup name it, and a
 * later successful restore removes the ones older than a day.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function backupDirWith(ages: Record<string, number>, nowMs: number): string {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "confab-prev-config-"));
  created.push(backupDir);
  for (const [name, ageMs] of Object.entries(ages)) {
    const dir = path.join(backupDir, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, "index.json"), "{}\n");
    const at = new Date(nowMs - ageMs);
    fs.utimesSync(dir, at, at);
  }
  return backupDir;
}

function recordingLogger() {
  const lines: Array<["info" | "warn", string]> = [];
  return { lines, logger: { info: (m: string) => lines.push(["info", m]), warn: (m: string) => lines.push(["warn", m]) } };
}

describe("leftover previous-configuration directories", () => {
  const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
  const OLD = `${PREVIOUS_CONFIG_DIR_PREFIX}2026-12-19T10-00-00-000Z-41`;
  const FRESH = `${PREVIOUS_CONFIG_DIR_PREFIX}2026-12-21T11-00-00-000Z-42`;

  it("names each one in one warning that says what it holds and when it can go", () => {
    const backupDir = backupDirWith({ [OLD]: 2 * DAY_MS, [FRESH]: 60_000, nightly: 0 }, NOW);
    const { lines, logger } = recordingLogger();
    reportPreviousConfigDirs({ backupDir, logger });
    expect(lines).toHaveLength(2);
    for (const name of [OLD, FRESH]) {
      const line = lines.find(([, message]) => message.includes(path.join(backupDir, name)));
      expect(line?.[0]).toBe("warn");
      expect(line?.[1]).toMatch(/configuration files from before that restore, secrets included/);
      expect(line?.[1]).toMatch(/Remove it once the configuration in place is confirmed/);
    }
    // Reporting removes nothing.
    expect(fs.readdirSync(backupDir).sort()).toEqual([OLD, FRESH, "nightly"].sort());
  });

  it("are named, and kept, by the backup's clean-up of what interrupted runs left", () => {
    const backupDir = backupDirWith({ [OLD]: 2 * DAY_MS }, NOW);
    const { lines, logger } = recordingLogger();
    cleanupStaleArtifacts({ backupDir, logger });
    expect(lines).toEqual([["warn", expect.stringContaining(`${path.join(backupDir, OLD)} was left by a restore`)]]);
    expect(fs.readdirSync(backupDir)).toEqual([OLD]);
  });

  it("says nothing when there are none, or no backup directory", () => {
    const { lines, logger } = recordingLogger();
    reportPreviousConfigDirs({ backupDir: backupDirWith({ nightly: 0 }, NOW), logger });
    reportPreviousConfigDirs({ backupDir: path.join(os.tmpdir(), "confab-no-such-backup-dir"), logger });
    expect(lines).toEqual([]);
  });

  it("removes the ones older than a day after a successful restore, and keeps newer ones", () => {
    const backupDir = backupDirWith({ [OLD]: DAY_MS + 1, [FRESH]: DAY_MS - 60_000 }, NOW);
    const { lines, logger } = recordingLogger();
    removeStalePreviousConfigDirs({ backupDir, logger, nowMs: NOW });
    expect(fs.readdirSync(backupDir)).toEqual([FRESH]);
    expect(lines).toEqual([["info", expect.stringContaining(path.join(backupDir, OLD))]]);
  });
});
