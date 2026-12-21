import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SNAPSHOT_SCHEMA_VERSION } from "../../scripts/lib/backup.mjs";

// What an operator reads about the backup must describe the online method it now uses by default.
describe("what the backup says about itself", () => {
  it("--help names the online snapshot as the default and stop-and-copy as its fallback", () => {
    const help = spawnSync(process.execPath, [fileURLToPath(new URL("../../scripts/backup.mjs", import.meta.url)), "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout.split("\n")[0]).toMatch(/online snapshot/);
    expect(help.stdout).toMatch(/By default the backup reads an online snapshot/);
    expect(help.stdout).toMatch(/falls back/);
  });

  it("docs/deployment.md names the manifest version this release writes", () => {
    const deployment = readFileSync(new URL("../../docs/deployment.md", import.meta.url), "utf8");
    expect(deployment).toMatch(new RegExp(`\`manifest\\.json\` has \`schemaVersion: ${SNAPSHOT_SCHEMA_VERSION}\``));
  });
});
