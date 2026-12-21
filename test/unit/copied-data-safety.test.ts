import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  RESTORE_STATES,
  assertDataSnapshotValid,
  collectDataManifest,
  dropEmptyWalFiles,
  readyCopiedDataForSnapshot,
  restoreStateOfCopy,
  stoppedWorkerdFailure,
} from "../../scripts/lib/ops.mjs";

let dataDir = "";
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "confab-copied-data-"));
  fs.writeFileSync(path.join(dataDir, "db.sqlite"), "live");
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const volume = { type: "volume", name: "confab_data" } as const;

/** Puts an interrupted restore's traces in the copy: a phase marker, a safety copy, or both. */
function leave({ marker, copy }: { marker?: string; copy?: "dir" | "file" }) {
  if (marker !== undefined) {
    fs.writeFileSync(path.join(dataDir, ".confab-restore-phase"), `${marker}\n`);
  }
  if (copy === "dir") {
    fs.mkdirSync(path.join(dataDir, ".confab-restore-old"));
    fs.writeFileSync(path.join(dataDir, ".confab-restore-old", "db.sqlite"), "before");
  } else if (copy === "file") {
    fs.writeFileSync(path.join(dataDir, ".confab-restore-old"), "?");
  }
}

describe("the restore state a copy of /data shows", () => {
  it.each([
    [{}, "idle"],
    [{ marker: "aside" }, "leftover"],
    [{ marker: "swapped" }, "leftover"],
    [{ marker: "partial" }, "unknown"],
    [{ marker: "aside", copy: "dir" }, "split"],
    [{ marker: "partial", copy: "dir" }, "partial"],
    [{ marker: "swapped", copy: "dir" }, "swapped"],
    [{ copy: "dir" }, "legacy"],
    [{ marker: "something", copy: "dir" }, "unknown"],
    [{ marker: "undoing", copy: "dir" }, "undoing"],
    [{ marker: "undoing" }, "unknown"],
    [{ copy: "file" }, "unknown"],
  ] as const)("%o is %s", (traces, state) => {
    leave(traces);
    expect(restoreStateOfCopy(dataDir)).toBe(state);
  });

  // The helper reads the marker with $(cat), which drops trailing newlines and nothing else, and looks it up in a case statement.
  it.each([
    ["swapped\n\n", "swapped"],
    ["swapped", "swapped"],
    [" swapped\n", "unknown"],
    ["swapped\r\n", "unknown"],
    ["swapped\r", "unknown"],
    ["\nswapped\n", "unknown"],
    ["constructor\n", "unknown"],
    ["toString\n", "unknown"],
    ["__proto__\n", "unknown"],
    ["hasOwnProperty\n", "unknown"],
    ["", "unknown"],
  ])("reads the marker %j with a safety copy exactly as the helper does: %s", (marker, state) => {
    fs.mkdirSync(path.join(dataDir, ".confab-restore-old"));
    fs.writeFileSync(path.join(dataDir, ".confab-restore-phase"), marker);
    expect(restoreStateOfCopy(dataDir)).toBe(state);
    expect(readyCopiedDataForSnapshot(dataDir, volume).state).toBe(state);
  });

  it.each(["constructor\n", "__proto__\n", " swapped\n"])("reads the marker %j without a safety copy as unknown", (marker) => {
    fs.writeFileSync(path.join(dataDir, ".confab-restore-phase"), marker);
    expect(restoreStateOfCopy(dataDir)).toBe("unknown");
  });
});

describe("a copy of /data made for a snapshot", () => {
  it("never keeps the restore's names, so the manifest made from it describes exactly the data", () => {
    leave({ marker: "swapped", copy: "dir" });
    fs.mkdirSync(path.join(dataDir, ".confab-restore-done", "nested"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, ".confab-restore-phase.new"), "x");
    readyCopiedDataForSnapshot(dataDir, volume);
    expect(fs.readdirSync(dataDir)).toEqual(["db.sqlite"]);
    expect(fs.readFileSync(path.join(dataDir, "db.sqlite"), "utf8")).toBe("live");
  });

  it("is committed while a complete restore's safety copy waits, and says what waits and the two commands", () => {
    leave({ marker: "swapped", copy: "dir" });
    const ready = readyCopiedDataForSnapshot(dataDir, volume);
    expect(ready.commit).toBe(true);
    expect(ready.pending).toMatch(/An interrupted restore left \.confab-restore-old in the data volume confab_data/);
    expect(ready.pending).toMatch(/holds all of the data from before that restore/);
    expect(ready.pending).toMatch(/--discard-safety-copy[\s\S]*--roll-back-to-safety-copy/);
  });

  it("is committed with an older version's safety copy too, which no command acts on", () => {
    leave({ copy: "dir" });
    const ready = readyCopiedDataForSnapshot(dataDir, volume);
    expect(ready.commit).toBe(true);
    expect(ready.pending).toMatch(/recorded no phase[\s\S]*Neither --discard-safety-copy nor --roll-back-to-safety-copy acts on it/);
  });

  it.each(["aside", "partial"])("is not committed when the marker (%s) says /data is incomplete, and names the roll-back only", (marker) => {
    leave({ marker, copy: "dir" });
    const ready = readyCopiedDataForSnapshot(dataDir, { type: "bind", hostPath: "/srv/confab/data" });
    expect(ready.commit).toBe(false);
    expect(ready.pending).toMatch(/in the data directory \/srv\/confab\/data/);
    expect(ready.pending).toMatch(/--roll-back-to-safety-copy/);
    expect(ready.pending).not.toMatch(/--discard-safety-copy/);
  });

  it.each(["undoing"])("is not committed while a roll-back is moving the restored data aside (%s)", (marker) => {
    leave({ marker, copy: "dir" });
    const ready = readyCopiedDataForSnapshot(dataDir, volume);
    expect(ready.commit).toBe(false);
    expect(ready.pending).toMatch(/--roll-back-to-safety-copy/);
    expect(ready.pending).not.toMatch(/--discard-safety-copy/);
  });

  it("is committed when a restore stopped before its first move: the safety copy is empty and /data holds all of the data", () => {
    fs.writeFileSync(path.join(dataDir, ".confab-restore-phase"), "aside\n");
    fs.mkdirSync(path.join(dataDir, ".confab-restore-old"));
    const ready = readyCopiedDataForSnapshot(dataDir, volume);
    expect(ready).toMatchObject({ state: "split", commit: true });
    expect(ready.pending).toMatch(/left an empty \.confab-restore-old .* \/data holds all of the data/);
    expect(ready.pending).toMatch(/--roll-back-to-safety-copy/);
    expect(fs.readdirSync(dataDir)).toEqual(["db.sqlite"]);
  });

  it("is committed with nothing waiting when only a finished restore's leftovers are there", () => {
    leave({ marker: "swapped" });
    expect(readyCopiedDataForSnapshot(dataDir, volume)).toEqual({ state: "leftover", commit: true, pending: null });
    expect(readyCopiedDataForSnapshot(dataDir, volume)).toEqual({ state: "idle", commit: true, pending: null });
  });

  it("waits for the operator in every state a restore cannot start from", () => {
    expect(Object.entries(RESTORE_STATES).filter(([, info]) => !info.pending).map(([state]) => state)).toEqual(["idle", "leftover"]);
  });
});

describe("a nightly that finds workerd stopped with a non-zero exit code", () => {
  it.each(["split", "partial", "undoing", "unknown", "legacy"] as const)("never says to start it on a volume that may be incomplete (%s)", (state) => {
    const failure = stoppedWorkerdFailure(state, volume, 137);
    expect(failure.code).toBe("safety_copy_pending");
    expect(failure.message).toMatch(/No snapshot was created: \/data (is not|may not be) complete\. Do not start workerd before you resolve it\./);
    expect(failure.message).not.toMatch(/Start the service/);
  });

  it.each(["idle", "leftover", "swapped"] as const)("says to start it and back up again when /data is complete (%s)", (state) => {
    const failure = stoppedWorkerdFailure(state, volume, 137);
    expect(failure.code).toBe("stop_failed");
    expect(failure.message).toMatch(/previous exit code was 137[\s\S]*Start the service, confirm health, and rerun the backup/);
  });
});

describe("a stop-and-copy copy holding the empty -wal and -shm a read-only reader leaves", () => {
  const layout = { name: "confab", durableObjectClass: "Workspace", sqliteDir: "confab-Workspace", r2Dir: "r2", r2Binding: "FILES" };
  const workspace = (name: string) => path.join(dataDir, "confab-Workspace", name);

  /** A copy of a stopped workerd's /data: one Workspace database, workerd's alarm table, and one stored file. */
  function copyOfStoppedData(sides: Record<string, string>) {
    fs.mkdirSync(path.join(dataDir, "confab-Workspace"));
    fs.mkdirSync(path.join(dataDir, "r2"));
    fs.writeFileSync(path.join(dataDir, "r2", "lock"), "");
    fs.writeFileSync(workspace("abc.sqlite"), "SQLite format 3\u0000");
    fs.writeFileSync(workspace("metadata.sqlite"), "SQLite format 3\u0000");
    for (const [name, bytes] of Object.entries(sides)) {
      fs.writeFileSync(workspace(name), bytes);
    }
  }
  const checkCopy = () => assertDataSnapshotValid({ dataManifest: collectDataManifest(dataDir), workerLayout: layout });

  it("leaves an empty -wal out with its -shm, for every database, and the copy then passes the snapshot checks", () => {
    copyOfStoppedData({ "abc.sqlite-wal": "", "abc.sqlite-shm": "x".repeat(32768), "metadata.sqlite-wal": "", "metadata.sqlite-shm": "x".repeat(32768) });
    expect(checkCopy).toThrow(/2 SQLite WAL and 2 SHM file\(s\) remain/);
    expect(dropEmptyWalFiles(dataDir, "confab-Workspace")).toEqual([
      "confab-Workspace/abc.sqlite-wal",
      "confab-Workspace/abc.sqlite-shm",
      "confab-Workspace/metadata.sqlite-wal",
      "confab-Workspace/metadata.sqlite-shm",
    ]);
    expect(checkCopy).not.toThrow();
    expect(fs.readdirSync(path.join(dataDir, "confab-Workspace")).sort()).toEqual(["abc.sqlite", "metadata.sqlite"]);
  });

  it("leaves an empty -wal out when there is no -shm beside it", () => {
    copyOfStoppedData({ "abc.sqlite-wal": "" });
    expect(dropEmptyWalFiles(dataDir, "confab-Workspace")).toEqual(["confab-Workspace/abc.sqlite-wal"]);
    expect(checkCopy).not.toThrow();
  });

  it.each([
    ["a -wal that holds frames", { "abc.sqlite-wal": "frames", "abc.sqlite-shm": "index" }, /1 SQLite WAL and 1 SHM/],
    ["a -shm without a -wal", { "abc.sqlite-shm": "index" }, /0 SQLite WAL and 1 SHM/],
    ["an empty -wal with no database beside it", { "gone.sqlite-wal": "", "gone.sqlite-shm": "index" }, /1 SQLite WAL and 1 SHM/],
  ])("keeps %s, which the snapshot checks still refuse", (_case, sides, refusal) => {
    copyOfStoppedData(sides);
    expect(dropEmptyWalFiles(dataDir, "confab-Workspace")).toEqual([]);
    expect(checkCopy).toThrow(refusal);
  });

  it("looks only in the Worker's SQLite directory", () => {
    copyOfStoppedData({});
    fs.writeFileSync(path.join(dataDir, "r2", "stray.sqlite"), "");
    fs.writeFileSync(path.join(dataDir, "r2", "stray.sqlite-wal"), "");
    expect(dropEmptyWalFiles(dataDir, "confab-Workspace")).toEqual([]);
    expect(checkCopy).toThrow(/1 SQLite WAL and 0 SHM/);
  });
});
