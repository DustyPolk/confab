import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readyCopiedDataForSnapshot } from "../../scripts/lib/ops.mjs";

let dataDir = "";
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "confab-copied-data-"));
  fs.writeFileSync(path.join(dataDir, "db.sqlite"), "live");
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe("a copy of /data made for a snapshot", () => {
  it("is refused while it holds an interrupted restore's safety copy, and is left as it was", () => {
    fs.mkdirSync(path.join(dataDir, ".confab-restore-old"));
    fs.writeFileSync(path.join(dataDir, ".confab-restore-old", "db.sqlite"), "before");
    const ready = readyCopiedDataForSnapshot(dataDir, { type: "volume", name: "confab_data" });
    expect(ready.ok).toBe(false);
    expect(ready.ok === false && ready.message).toMatch(/An interrupted restore left \.confab-restore-old in the data volume confab_data/);
    expect(ready.ok === false && ready.message).toMatch(/--discard-safety-copy[\s\S]*--roll-back-to-safety-copy[\s\S]*No snapshot was created\.$/);
    expect(fs.readdirSync(dataDir).sort()).toEqual([".confab-restore-old", "db.sqlite"]);
  });

  it("never keeps a committed restore's leftover", () => {
    fs.mkdirSync(path.join(dataDir, ".confab-restore-done", "nested"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, ".confab-restore-done", "nested", "old"), "x");
    expect(readyCopiedDataForSnapshot(dataDir, { type: "bind", hostPath: "/srv/confab/data" })).toEqual({ ok: true });
    expect(fs.readdirSync(dataDir)).toEqual(["db.sqlite"]);
  });

  it("is kept whole when it holds neither", () => {
    expect(readyCopiedDataForSnapshot(dataDir, { type: "volume", name: "confab_data" })).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(dataDir, "db.sqlite"), "utf8")).toBe("live");
  });
});
