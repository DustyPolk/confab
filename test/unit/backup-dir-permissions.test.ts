import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { tightenBackupDirPermissions } from "../../scripts/lib/ops.mjs";

const tempDirs: string[] = [];

function makeDir(mode: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-perm-"));
  fs.chmodSync(dir, mode);
  tempDirs.push(dir);
  return dir;
}

function recordingLogger() {
  const messages: string[] = [];
  return {
    messages,
    info: (m: string) => messages.push(`info: ${m}`),
    warn: (m: string) => messages.push(`warn: ${m}`),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("tightenBackupDirPermissions", () => {
  it("tightens an existing group/other-accessible directory to 0700", () => {
    const dir = makeDir(0o755);
    const logger = recordingLogger();
    tightenBackupDirPermissions(dir, logger);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(logger.messages.join("\n")).toMatch(/info: Tightened/);
  });

  it("leaves an already private directory untouched and silent", () => {
    const dir = makeDir(0o700);
    const logger = recordingLogger();
    tightenBackupDirPermissions(dir, logger);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(logger.messages).toEqual([]);
  });

  it("does not throw when the directory is missing", () => {
    const logger = recordingLogger();
    expect(() => tightenBackupDirPermissions("/nonexistent/backup-dir", logger)).not.toThrow();
  });
});
