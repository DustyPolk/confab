import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  OnlineFailure,
  assertLockingFileSystem,
  fileSystemTypeOf,
  objectFileName,
  runChecks,
  takeOnlineSnapshot,
} from "../../scripts/online-snapshot-helper.mjs";

// The online snapshot helper against real SQLite files in WAL mode with the
// writer's connection still open, which is how workerd leaves them.
const SQLITE_DIR = "confab-Workspace";
const R2_DIR = "r2";
const BUCKET = "confab-attachments";
const WORKSPACE = `${"a".repeat(64)}.sqlite`;

const SCHEMA = `
  CREATE TABLE users (id TEXT PRIMARY KEY, avatar_object_key TEXT);
  CREATE TABLE pending_avatars (object_key TEXT PRIMARY KEY);
  CREATE TABLE custom_emoji (object_key TEXT PRIMARY KEY);
  CREATE TABLE attachments (id TEXT PRIMARY KEY, object_key TEXT NOT NULL, stored INTEGER NOT NULL DEFAULT 1, attached_at TEXT, message_id TEXT REFERENCES messages(id));
  CREATE TABLE messages (id TEXT PRIMARY KEY, body TEXT);
  CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT);
  CREATE TABLE r2_delete_grace (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), seconds INTEGER NOT NULL);
  INSERT INTO r2_delete_grace VALUES (1, 21600);
  INSERT INTO schema_migrations VALUES (23, 'backup_contract_and_r2_delete_grace', '2026-01-01T00:00:00.000Z');
  CREATE VIEW backup_contract AS SELECT 1 AS version, seconds AS r2_delete_grace_seconds FROM r2_delete_grace;
  CREATE VIEW r2_object_references AS
    SELECT object_key, 'attachment' AS kind, stored AS required FROM attachments
    UNION ALL SELECT avatar_object_key, 'avatar', 1 FROM users WHERE avatar_object_key IS NOT NULL
    UNION ALL SELECT object_key, 'custom_emoji', 1 FROM custom_emoji
    UNION ALL SELECT object_key, 'pending_avatar', 0 FROM pending_avatars;
`;

interface Fixture {
  root: string;
  data: string;
  out: string;
  writer: DatabaseSync;
}

let fixture: Fixture;
const openHandles: DatabaseSync[] = [];

function openWriter(file: string): DatabaseSync {
  const database = new DatabaseSync(file);
  database.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
  openHandles.push(database);
  return database;
}

function putObject(data: string, key: string, bytes: Buffer): void {
  const blobId = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(path.join(data, R2_DIR, "blobs", blobId), bytes);
  fs.writeFileSync(
    path.join(data, R2_DIR, "objects", objectFileName(BUCKET, key)),
    JSON.stringify({ blobs: [[blobId, bytes.length]], key: `${BUCKET}/${key}`, size: bytes.length }),
  );
}

function options(overrides: Record<string, unknown> = {}) {
  return {
    dataDir: fixture.data,
    outDir: fixture.out,
    sqliteDir: SQLITE_DIR,
    r2Dir: R2_DIR,
    r2Bucket: BUCKET,
    reservedNames: [".confab-restore-old"],
    knownContractVersions: [1],
    budgetSeconds: 3600,
    requireLockingFileSystem: false,
    ...overrides,
  };
}

function failureOf(run: () => unknown): OnlineFailure {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OnlineFailure);
    return error as OnlineFailure;
  }
  throw new Error("expected the snapshot to fail");
}

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "online-helper-"));
  const data = path.join(root, "data");
  const out = path.join(root, "out");
  for (const directory of [path.join(data, SQLITE_DIR), path.join(data, R2_DIR, "blobs"), path.join(data, R2_DIR, "objects"), out]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(path.join(data, R2_DIR, "lock"), "");
  const writer = openWriter(path.join(data, SQLITE_DIR, WORKSPACE));
  writer.exec(SCHEMA);
  const metadata = openWriter(path.join(data, SQLITE_DIR, "metadata.sqlite"));
  metadata.exec("CREATE TABLE _cf_ALARM (actor_id TEXT, scheduled_time INTEGER)");
  fixture = { root, data, out, writer };
});

afterEach(() => {
  for (const handle of openHandles.splice(0)) {
    try {
      handle.close();
    } catch {
      // already closed
    }
  }
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe("a snapshot of databases a writer still holds open", () => {
  it("holds every committed row although the data is still in the write-ahead log, and none of an open transaction", () => {
    fixture.writer.exec("INSERT INTO messages VALUES ('m1', 'hello')");
    fixture.writer.exec("INSERT INTO attachments VALUES ('att1', 'k1', 1, '2026-06-01T00:00:00.000Z', 'm1')");
    putObject(fixture.data, "k1", Buffer.from("attachment bytes"));
    fixture.writer.exec("BEGIN; INSERT INTO messages VALUES ('uncommitted', 'later')");
    expect(fs.statSync(path.join(fixture.data, SQLITE_DIR, WORKSPACE)).size).toBeLessThan(10_000);

    const report = takeOnlineSnapshot(options());

    expect(report.ok).toBe(true);
    expect(report.sqliteFiles.map((file: { path: string }) => file.path)).toEqual([`${SQLITE_DIR}/${WORKSPACE}`, `${SQLITE_DIR}/metadata.sqlite`]);
    const copy = new DatabaseSync(path.join(fixture.out, SQLITE_DIR, WORKSPACE), { readOnly: true });
    expect(copy.prepare("SELECT id FROM messages ORDER BY id").all()).toEqual([{ id: "m1" }]);
    copy.close();
    expect(fs.readFileSync(path.join(fixture.out, R2_DIR, "blobs", fs.readdirSync(path.join(fixture.out, R2_DIR, "blobs"))[0]!), "utf8")).toBe("attachment bytes");
    expect(fs.existsSync(path.join(fixture.out, R2_DIR, "lock"))).toBe(true);
    expect(report.objects).toEqual({ required: 1, requiredMissingLegacy: 0, optionalCopied: 0, optionalMissing: 0 });
    expect(report.contractVersion).toBe(1);
    expect(report.r2DeleteGraceSeconds).toBe(21600);
    expect(report.budgetSeconds).toBe(3600);
    // The writer's transaction was never blocked or waited for.
    fixture.writer.exec("COMMIT");
  });

  it("does not copy a stored file the snapshot does not reference, and says how many it left", () => {
    putObject(fixture.data, "uploaded-after-the-snapshot", Buffer.from("x"));
    const report = takeOnlineSnapshot(options());
    expect(report.objectFilesNotCopied).toBe(1);
    expect(fs.readdirSync(path.join(fixture.out, R2_DIR, "objects"))).toEqual([]);
    expect(fs.readdirSync(path.join(fixture.out, R2_DIR, "blobs"))).toEqual([]);
  });

  it("copies an optional object when it is there, and counts one that is not", () => {
    fixture.writer.exec("INSERT INTO pending_avatars VALUES ('pending-a'), ('pending-b')");
    putObject(fixture.data, "pending-a", Buffer.from("a"));
    const report = takeOnlineSnapshot(options());
    expect(report.objects).toMatchObject({ required: 0, optionalCopied: 1, optionalMissing: 1 });
  });

  it("fails when a required object is missing, naming the Attachment", () => {
    fixture.writer.exec("INSERT INTO attachments VALUES ('att-lost', 'gone', 1, '2026-06-01T00:00:00.000Z', NULL)");
    const failure = failureOf(() => takeOnlineSnapshot(options()));
    expect(failure.code).toBe("reference_missing");
    expect(failure.message).toContain("Attachment att-lost");
  });

  it("fails when a required Avatar object is missing", () => {
    fixture.writer.exec("INSERT INTO users VALUES ('u1', 'avatars/u1')");
    expect(failureOf(() => takeOnlineSnapshot(options())).code).toBe("reference_missing");
  });

  it("reports an Attachment attached before the contract Migration as a warning, not a failure", () => {
    fixture.writer.exec("INSERT INTO attachments VALUES ('att-old', 'gone-old', 1, '2025-06-01T00:00:00.000Z', NULL)");
    const report = takeOnlineSnapshot(options());
    expect(report.objects.requiredMissingLegacy).toBe(1);
    expect(report.legacyMissingAttachmentIds).toEqual(["att-old"]);
  });

  it("does not take a metadata file whose key is not the one its name was computed from", () => {
    fixture.writer.exec("INSERT INTO attachments VALUES ('att1', 'k1', 1, '2026-06-01T00:00:00.000Z', NULL)");
    fs.writeFileSync(path.join(fixture.data, R2_DIR, "objects", objectFileName(BUCKET, "k1")), JSON.stringify({ blobs: [], key: `${BUCKET}/other` }));
    expect(failureOf(() => takeOnlineSnapshot(options())).code).toBe("online_impossible");
  });

  it("refuses object metadata that names a blob outside r2/blobs", () => {
    fixture.writer.exec("INSERT INTO attachments VALUES ('att1', 'k1', 1, '2026-06-01T00:00:00.000Z', NULL)");
    fs.writeFileSync(path.join(fixture.data, R2_DIR, "objects", objectFileName(BUCKET, "k1")), JSON.stringify({ blobs: [["../../objects/x", 3]], key: `${BUCKET}/k1` }));
    const failure = failureOf(() => takeOnlineSnapshot(options()));
    expect(failure.code).toBe("online_impossible");
    expect(failure.message).toMatch(/blob/);
  });

  it("refuses a layout it does not recognise: objects on disk and none named as expected", () => {
    fixture.writer.exec("INSERT INTO attachments VALUES ('att1', 'k1', 1, '2026-06-01T00:00:00.000Z', NULL)");
    fs.writeFileSync(path.join(fixture.data, R2_DIR, "objects", "some-other-name"), "{}");
    const failure = failureOf(() => takeOnlineSnapshot(options()));
    expect(failure.code).toBe("online_impossible");
    expect(failure.message).toMatch(/layout may have changed/);
  });

  it("fails when the metadata names a blob of another size", () => {
    fixture.writer.exec("INSERT INTO attachments VALUES ('att1', 'k1', 1, '2026-06-01T00:00:00.000Z', NULL)");
    putObject(fixture.data, "k1", Buffer.from("12345"));
    const file = path.join(fixture.data, R2_DIR, "objects", objectFileName(BUCKET, "k1"));
    const metadata = JSON.parse(fs.readFileSync(file, "utf8"));
    metadata.blobs[0][1] = 99;
    fs.writeFileSync(file, JSON.stringify(metadata));
    expect(failureOf(() => takeOnlineSnapshot(options())).code).toBe("reference_missing");
  });
});

describe("what it leaves in the SQLite directory", () => {
  it("leaves an empty -wal and a -shm beside a database workerd had closed, which its read-only connection cannot delete", () => {
    for (const handle of openHandles.splice(0)) {
      handle.close();
    }
    const live = path.join(fixture.data, SQLITE_DIR);
    expect(fs.readdirSync(live).sort()).toEqual([WORKSPACE, "metadata.sqlite"]);
    takeOnlineSnapshot(options());
    const left = Object.fromEntries(fs.readdirSync(live).map((name) => [name, fs.statSync(path.join(live, name)).size]));
    expect(left[`${WORKSPACE}-wal`]).toBe(0);
    expect(left[`${WORKSPACE}-shm`]).toBeGreaterThan(0);
    expect(left["metadata.sqlite-wal"]).toBe(0);
  });
});

describe("what it refuses instead of skipping", () => {
  it("refuses an entry in /data it does not know", () => {
    fs.writeFileSync(path.join(fixture.data, "surprise.bin"), "x");
    const failure = failureOf(() => takeOnlineSnapshot(options()));
    expect(failure.code).toBe("online_impossible");
    expect(failure.message).toContain("surprise.bin");
  });

  it("refuses a cache directory that holds files, and accepts an empty one", () => {
    fs.mkdirSync(path.join(fixture.data, "cache"));
    expect(takeOnlineSnapshot(options()).ok).toBe(true);
    fs.rmSync(fixture.out, { recursive: true });
    fs.mkdirSync(fixture.out);
    fs.writeFileSync(path.join(fixture.data, "cache", "entry"), "x");
    expect(failureOf(() => takeOnlineSnapshot(options())).code).toBe("online_impossible");
  });

  it("accepts the restore's reserved names without copying them", () => {
    fs.mkdirSync(path.join(fixture.data, ".confab-restore-old"));
    const report = takeOnlineSnapshot(options());
    expect(report.fileCount).toBe(3);
    expect(fs.readdirSync(fixture.out).sort()).toEqual([SQLITE_DIR, R2_DIR]);
  });

  it("refuses a file in the SQLite directory that is not a database or its side file", () => {
    fs.writeFileSync(path.join(fixture.data, SQLITE_DIR, "notes.txt"), "x");
    expect(failureOf(() => takeOnlineSnapshot(options())).code).toBe("online_impossible");
  });

  it("refuses a database that is not in write-ahead log mode", () => {
    const other = new DatabaseSync(path.join(fixture.data, SQLITE_DIR, "rollback.sqlite"));
    other.exec("CREATE TABLE t (x)");
    other.close();
    const failure = failureOf(() => takeOnlineSnapshot(options()));
    expect(failure.code).toBe("online_impossible");
    expect(failure.message).toMatch(/not WAL/);
  });

  it("holds every Custom emoji, and leaves out one whose upload is still running", () => {
    fixture.writer.exec("INSERT INTO custom_emoji VALUES ('emjobj_1'); INSERT INTO pending_avatars VALUES ('emjobj_2')");
    expect(failureOf(() => takeOnlineSnapshot(options())).code).toBe("reference_missing");
    fs.rmSync(fixture.out, { recursive: true });
    fs.mkdirSync(fixture.out);
    putObject(fixture.data, "emjobj_1", Buffer.from("picture"));
    expect(takeOnlineSnapshot(options()).objects).toMatchObject({ required: 1, optionalMissing: 1 });
  });

  it("refuses a kind of file it does not know, because it would leave it out", () => {
    fixture.writer.exec("DROP VIEW r2_object_references; CREATE VIEW r2_object_references AS SELECT 'k' AS object_key, 'sticker' AS kind, 1 AS required");
    expect(failureOf(() => takeOnlineSnapshot(options())).message).toMatch(/a kind .* does not know/);
  });

  it("refuses a contract version it does not know", () => {
    fixture.writer.exec("DROP VIEW backup_contract; CREATE VIEW backup_contract AS SELECT 4 AS version, seconds AS r2_delete_grace_seconds FROM r2_delete_grace");
    const failure = failureOf(() => takeOnlineSnapshot(options()));
    expect(failure.code).toBe("online_impossible");
    expect(failure.message).toMatch(/version 4.*Upgrade the backup scripts/);
  });

  it("refuses data that has no backup contract", () => {
    fixture.writer.exec("DROP VIEW backup_contract; DROP VIEW r2_object_references");
    expect(failureOf(() => takeOnlineSnapshot(options())).code).toBe("online_impossible");
  });

  it("refuses a file system where WAL locks are not shared memory on one host", () => {
    for (const type of ["nfs4", "cifs", "fuse.sshfs", "9p", "virtiofs", "proc", null]) {
      expect(failureOf(() => assertLockingFileSystem(type)).code).toBe("online_impossible");
    }
    for (const type of ["ext4", "xfs", "btrfs", "tmpfs", "overlay", "zfs", "f2fs"]) {
      expect(() => assertLockingFileSystem(type)).not.toThrow();
    }
  });

  it("takes the check on the real mount when asked to, so a test directory on a local disk passes it", () => {
    expect(takeOnlineSnapshot(options({ requireLockingFileSystem: true })).ok).toBe(true);
  });
});

describe("the file system rule", () => {
  const info = [
    "22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
    "40 22 0:35 / /mnt/share rw - nfs4 server:/x rw",
    "41 22 0:36 / /mnt/with\\040space rw - cifs //s/x rw",
    "42 40 0:37 / /mnt/share/inner rw - ext4 /dev/sdb rw",
  ].join("\n");

  it("reads the type of the mount that holds a path, the deepest one winning", () => {
    expect(fileSystemTypeOf("/data/confab-Workspace", info)).toBe("ext4");
    expect(fileSystemTypeOf("/mnt/share/x", info)).toBe("nfs4");
    expect(fileSystemTypeOf("/mnt/share/inner/x", info)).toBe("ext4");
    expect(fileSystemTypeOf("/mnt/with space/x", info)).toBe("cifs");
    expect(fileSystemTypeOf("/mnt/sharex", info)).toBe("ext4");
  });
});

describe("the grace and the budget", () => {
  function steppedClock(onWall: () => void = () => {}) {
    let now = 0;
    let walls = 0;
    return {
      advance: (ms: number) => {
        now += ms;
      },
      clock: {
        mono: () => now,
        wall: () => {
          walls += 1;
          if (walls === 2) {
            onWall();
          }
          return new Date(Date.UTC(2026, 11, 21, 0, 0, walls));
        },
      },
    };
  }

  it("fails when the file copy took longer than the grace the live database holds after it", () => {
    const stepped = steppedClock(() => {
      fixture.writer.exec("UPDATE r2_delete_grace SET seconds = 2");
      stepped.advance(5000);
    });
    const failure = failureOf(() => takeOnlineSnapshot(options({ clock: stepped.clock })));
    expect(failure.code).toBe("online_budget_exceeded");
    expect(failure.message).toMatch(/2 s in the live database/);
  });

  it("fails when the copy took longer than the snapshot's own grace allows", () => {
    fixture.writer.exec("UPDATE r2_delete_grace SET seconds = 10");
    fixture.writer.exec("INSERT INTO attachments VALUES ('a1', 'k1', 1, NULL, NULL)");
    putObject(fixture.data, "k1", Buffer.from("x"));
    const stepped = steppedClock();
    const slow = { ...stepped.clock, mono: () => { stepped.advance(4000); return stepped.clock.mono(); } };
    expect(failureOf(() => takeOnlineSnapshot(options({ clock: slow }))).code).toBe("online_budget_exceeded");
  });

  it("fails when the grace is too short for any copy", () => {
    fixture.writer.exec("UPDATE r2_delete_grace SET seconds = 1");
    expect(failureOf(() => takeOnlineSnapshot(options())).code).toBe("online_budget_exceeded");
  });

  it("is bounded by the configured budget when that is smaller than half the grace", () => {
    const stepped = steppedClock();
    const clock = { ...stepped.clock, mono: () => { stepped.advance(400); return stepped.clock.mono(); } };
    const failure = failureOf(() => takeOnlineSnapshot(options({ clock, budgetSeconds: 1 })));
    expect(failure.code).toBe("online_budget_exceeded");
  });

  it("fails when only the last step of the copy ran past the budget", () => {
    const stepped = steppedClock(() => stepped.advance(4000));
    const failure = failureOf(() => takeOnlineSnapshot(options({ clock: stepped.clock, budgetSeconds: 3 })));
    expect(failure.code).toBe("online_budget_exceeded");
    expect(failure.message).toMatch(/over the budget of 3 s/);
  });

  it("keeps the budget in whole seconds, so a copy that ends in the last half second of an odd grace's half is refused, as the manifest would refuse it", () => {
    fixture.writer.exec("UPDATE r2_delete_grace SET seconds = 5");
    const slow = steppedClock(() => slow.advance(2300));
    const failure = failureOf(() => takeOnlineSnapshot(options({ clock: slow.clock })));
    expect(failure.code).toBe("online_budget_exceeded");
    expect(failure.message).toMatch(/over the budget of 2 s/);
    fs.rmSync(fixture.out, { recursive: true });
    fs.mkdirSync(fixture.out);
    const onTime = steppedClock(() => onTime.advance(2000));
    const report = takeOnlineSnapshot(options({ clock: onTime.clock }));
    expect(report).toMatchObject({ budgetSeconds: 2, copyElapsedMs: 2000 });
  });

  it("does not block the writer while it reads", () => {
    fixture.writer.exec("INSERT INTO messages VALUES ('m1', 'x')");
    const writes: string[] = [];
    const stepped = steppedClock(() => {
      fixture.writer.exec("INSERT INTO messages VALUES ('during', 'a write between the snapshot and the end')");
      writes.push("ok");
    });
    takeOnlineSnapshot(options({ clock: stepped.clock }));
    expect(writes).toEqual(["ok"]);
    const copy = new DatabaseSync(path.join(fixture.out, SQLITE_DIR, WORKSPACE), { readOnly: true });
    expect(copy.prepare("SELECT id FROM messages ORDER BY id").all()).toEqual([{ id: "m1" }]);
    copy.close();
  });
});

describe("the checks on every snapshot", () => {
  it("fails integrity checking on a database with a foreign key violation", () => {
    const file = path.join(fixture.root, "bad.sqlite");
    const database = new DatabaseSync(file);
    database.exec("PRAGMA foreign_keys = OFF; CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p(id)); INSERT INTO c VALUES (7)");
    database.close();
    try {
      runChecks(file);
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(OnlineFailure);
      expect((error as OnlineFailure).code).toBe("online_check_failed");
    }
  });

  it("fails on a database whose pages are damaged, as a failed check", () => {
    const file = path.join(fixture.root, "damaged.sqlite");
    const database = new DatabaseSync(file);
    database.exec("CREATE TABLE t (x TEXT); CREATE INDEX t_x ON t(x)");
    const insert = database.prepare("INSERT INTO t VALUES (?)");
    // One transaction: a commit for every row would wait for the disk 3,000 times.
    database.exec("BEGIN");
    for (let row = 0; row < 3000; row += 1) {
      insert.run(`row ${row} ${"x".repeat(60)}`);
    }
    database.exec("COMMIT");
    database.close();
    const bytes = fs.readFileSync(file);
    bytes.fill(0xab, 8192, 8192 + 4096);
    fs.writeFileSync(file, bytes);
    try {
      runChecks(file);
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(OnlineFailure);
      expect((error as OnlineFailure).code).toBe("online_check_failed");
    }
  });

  it("fails integrity_check on a table that disagrees with its index", () => {
    const file = path.join(fixture.root, "disagrees.sqlite");
    const database = new DatabaseSync(file);
    database.exec("CREATE TABLE t (x TEXT); CREATE INDEX t_x ON t(x)");
    const insert = database.prepare("INSERT INTO t VALUES (?)");
    // One transaction: a commit for every row would wait for the disk 2,000 times.
    database.exec("BEGIN");
    for (let row = 0; row < 2000; row += 1) {
      insert.run(`row ${row} ${"x".repeat(60)}`);
    }
    database.exec("COMMIT");
    database.close();
    const bytes = fs.readFileSync(file);
    // The first copy of this text is in the table's page, the second in the index's: change only the first.
    const needle = Buffer.from("row 1500 xxxx");
    const at = bytes.indexOf(needle);
    expect(at).toBeGreaterThan(0);
    bytes.write("row 1500 yyyy", at);
    fs.writeFileSync(file, bytes);
    const failure = (() => {
      try {
        runChecks(file);
      } catch (error) {
        return error as OnlineFailure;
      }
      throw new Error("expected a failure");
    })();
    expect(failure.code).toBe("online_check_failed");
    expect(failure.message).toMatch(/integrity_check failed/);
  });

  it("passes a clean database", () => {
    const file = path.join(fixture.root, "good.sqlite");
    const database = new DatabaseSync(file);
    database.exec("CREATE TABLE t (x)");
    database.close();
    expect(() => runChecks(file)).not.toThrow();
  });
});
