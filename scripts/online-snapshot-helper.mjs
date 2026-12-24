#!/usr/bin/env node
// Reads a snapshot of a live Confab data directory from outside workerd. This
// file runs inside a short-lived helper container (scripts/lib/online-snapshot.mjs
// starts it) and imports only Node built-ins, so it is mounted into the
// container as a single file. The unit tests import `takeOnlineSnapshot` and run
// it against real SQLite files.
//
// What it does, in order (docs/deployment.md, "Online backups"):
//   1. Lists /data and the Worker's SQLite directory. Anything it does not know
//      (an entry, a file name, a file system where WAL locking is not shared
//      memory on one host, a database that is not in WAL mode) stops it with
//      online_impossible: a data directory that cannot be copied consistently
//      is never skipped.
//   2. `VACUUM INTO` each database from a read-only connection. In WAL mode a
//      reader holds one read transaction and never blocks the writer; the
//      output is a consistent snapshot of that moment.
//   3. Reads `backup_contract` and `r2_object_references` from the snapshot of
//      the database that has them, and refuses a contract version it does not know.
//   4. Copies exactly the stored objects the snapshot references (the metadata
//      file and every blob it names), counting a missing optional one and
//      failing on a missing required one.
//   5. Reads the delete grace again from the live database, and fails if the
//      time from step 2's start to the end of step 4 was not under the budget
//      and under both grace readings.
//   6. Runs PRAGMA integrity_check and foreign_key_check on every snapshot.
//   7. Prints one JSON line: {"ok":true,...} or {"ok":false,"code","message"}.
//
// Outside /out it writes only SQLite's own files beside each database: the
// wal-index (`-shm`) that WAL readers update, and, for a database workerd has
// closed, an empty `-wal` and a `-shm` that a read-only connection creates and
// cannot delete. See the docs for why that cannot be avoided.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

/** The ways an online snapshot stops: a code from scripts/lib/backup-status.mjs and a message for the journal. */
export class OnlineFailure extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "OnlineFailure";
    this.code = code;
    this.details = details;
  }
}

const impossible = (message, details) => new OnlineFailure("online_impossible", message, details);

/** File systems where POSIX advisory locks and a shared memory map work between processes of one host. */
export const LOCKING_FILE_SYSTEMS = Object.freeze(["ext2", "ext3", "ext4", "xfs", "btrfs", "tmpfs", "zfs", "f2fs", "overlay"]);

/** The Migration that added the backup contract; an attached Attachment older than it may predate `stored`. */
const CONTRACT_MIGRATION_VERSION = 23;
const MAX_OBJECT_METADATA_BYTES = 1024 * 1024;
const MAX_REFERENCES_REPORTED = 20;
const BLOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const REFERENCE_KINDS = Object.freeze(["attachment", "attachment_preview", "avatar", "custom_emoji", "link_preview", "pending_avatar"]);
const DATABASE_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.sqlite$/;
const SIDE_FILE_PATTERN = /^([A-Za-z0-9][A-Za-z0-9._-]{0,200}\.sqlite)-(wal|shm)$/;
const SQLITE_HEADER = Buffer.from("SQLite format 3\u0000", "latin1");
const BUSY_TIMEOUT_MS = 10_000;
const NO_SUCH_FILE = "no file with the expected name";
/** SQLite's temporary files go here (TMPDIR), inside /out, and the helper removes it before it reports. */
export const SCRATCH_DIRECTORY = ".sqlite-tmp";

/** Text safe to print: no control characters, bounded. */
function show(text) {
  const clean = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
  return clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
}

/** The file system type of the mount that holds `target`, from the text of /proc/self/mountinfo, or null. */
export function fileSystemTypeOf(target, mountInfoText) {
  let best = null;
  for (const line of mountInfoText.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator < 0) {
      continue;
    }
    const before = line.slice(0, separator).split(" ");
    const after = line.slice(separator + 3).split(" ");
    // The mount point is the fifth field; spaces in it are written as \040.
    const mountPoint = (before[4] ?? "").replace(/\\040/g, " ");
    const inside = target === mountPoint || target.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`);
    if (inside && (best === null || mountPoint.length >= best.mountPoint.length)) {
      best = { mountPoint, type: after[0] ?? null };
    }
  }
  return best?.type ?? null;
}

/** Throws online_impossible unless `type` (from fileSystemTypeOf, or null) is a file system where WAL readers and the writer can share locks. */
export function assertLockingFileSystem(type) {
  if (type === null || !LOCKING_FILE_SYSTEMS.includes(type)) {
    throw impossible(`The data directory is on the file system ${show(type ?? "unknown")}. WAL readers need POSIX locks and shared memory that work between processes of one host (${LOCKING_FILE_SYSTEMS.join(", ")} do), so a copy taken while workerd runs cannot be proven consistent here.`);
  }
}

function readFileSystemType(target) {
  try {
    return fileSystemTypeOf(target, fs.readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    return null;
  }
}

/**
 * Checks every entry the snapshot depends on and returns what to snapshot.
 * Throws online_impossible for anything not recognised: an unknown top-level
 * entry, a file in the SQLite directory that is not a database or its
 * `-wal`/`-shm`, a `-wal` with no database, a file that is not a SQLite
 * database, or a cache directory that holds files.
 */
export function inspectDataDirectory({ dataDir, sqliteDir, r2Dir, reservedNames }) {
  const top = fs.readdirSync(dataDir, { withFileTypes: true });
  for (const entry of top) {
    if (reservedNames.includes(entry.name)) {
      continue;
    }
    if (entry.name === "cache") {
      if (!entry.isDirectory() || containsFiles(path.join(dataDir, "cache"))) {
        throw impossible("The data directory's cache/ holds files; this snapshot method does not copy them, and a snapshot that would silently leave them out is refused.");
      }
      continue;
    }
    if ((entry.name === sqliteDir || entry.name === r2Dir) && entry.isDirectory()) {
      continue;
    }
    throw impossible(`The data directory holds ${show(entry.name)}, which this snapshot method does not know how to copy.`);
  }
  for (const required of [sqliteDir, r2Dir]) {
    if (!top.some((entry) => entry.name === required && entry.isDirectory())) {
      throw impossible(`The data directory has no ${show(required)}/ directory.`);
    }
  }
  const databases = [];
  const sides = [];
  for (const entry of fs.readdirSync(path.join(dataDir, sqliteDir), { withFileTypes: true })) {
    if (!entry.isFile()) {
      throw impossible(`${show(`${sqliteDir}/${entry.name}`)} is not a regular file.`);
    }
    if (DATABASE_FILE_PATTERN.test(entry.name)) {
      databases.push(entry.name);
    } else if (SIDE_FILE_PATTERN.test(entry.name)) {
      sides.push(entry.name);
    } else {
      throw impossible(`${show(`${sqliteDir}/${entry.name}`)} is not a SQLite database or its -wal or -shm file, so this snapshot method cannot tell what it holds.`);
    }
  }
  for (const side of sides) {
    if (!databases.includes(SIDE_FILE_PATTERN.exec(side)[1])) {
      throw impossible(`${show(`${sqliteDir}/${side}`)} has no database beside it.`);
    }
  }
  if (databases.length === 0) {
    throw impossible(`${show(sqliteDir)}/ holds no SQLite database.`);
  }
  for (const name of databases) {
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const handle = fs.openSync(path.join(dataDir, sqliteDir, name), "r");
    try {
      fs.readSync(handle, header, 0, header.length, 0);
    } finally {
      fs.closeSync(handle);
    }
    if (!header.equals(SQLITE_HEADER)) {
      throw impossible(`${show(`${sqliteDir}/${name}`)} does not start with a SQLite header.`);
    }
  }
  // metadata.sqlite (workerd's alarm table) goes last: only the Workspace database's time matters to the grace.
  return databases.sort((a, b) => Number(a === "metadata.sqlite") - Number(b === "metadata.sqlite") || a.localeCompare(b));
}

function containsFiles(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || containsFiles(path.join(directory, entry.name))) {
      return true;
    }
  }
  return false;
}

function openReadOnly(file) {
  try {
    return new DatabaseSync(file, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  } catch (error) {
    throw impossible(`Could not open ${show(path.basename(file))} read-only: ${show(error instanceof Error ? error.message : error)}.`);
  }
}

function queryRows(database, sql, ...parameters) {
  return database.prepare(sql).all(...parameters);
}

function listViews(database) {
  return new Set(queryRows(database, "SELECT name FROM sqlite_schema WHERE type = 'view'").map((row) => String(row.name)));
}

/** The contract and the references in one snapshot, validated as untrusted data. */
function readContract(database, knownVersions) {
  const rows = queryRows(database, "SELECT version, r2_delete_grace_seconds AS grace FROM backup_contract");
  if (rows.length !== 1 || !Number.isSafeInteger(rows[0].version) || !Number.isSafeInteger(rows[0].grace) || rows[0].grace <= 0) {
    throw impossible("backup_contract does not hold exactly one row with a version and a positive R2 delete grace.");
  }
  if (!knownVersions.includes(rows[0].version)) {
    throw impossible(`The database's backup contract is version ${rows[0].version}; this script knows version ${knownVersions.join(", ")}. Upgrade the backup scripts.`);
  }
  return { version: rows[0].version, graceSeconds: rows[0].grace };
}

function readReferences(database) {
  const merged = new Map();
  for (const row of queryRows(database, "SELECT object_key, kind, required FROM r2_object_references")) {
    const key = row.object_key;
    if (typeof key !== "string" || key.length === 0 || key.length > 1024 || key.includes("\u0000")) {
      throw impossible("r2_object_references lists an object key that is not a usable string.");
    }
    if (!REFERENCE_KINDS.includes(row.kind) || (row.required !== 0 && row.required !== 1)) {
      throw impossible("r2_object_references lists a kind or a required flag this script does not know.");
    }
    const earlier = merged.get(key);
    merged.set(key, { key, kind: earlier?.kind ?? row.kind, required: Math.max(earlier?.required ?? 0, row.required) });
  }
  return [...merged.values()];
}

/** The md5 file name workerd gives an object's metadata (verified for the workerd version Confab pins). */
export function objectFileName(bucket, key) {
  return crypto.createHash("md5").update(`${bucket}/${key}`).digest("hex");
}

/**
 * An Attachment that was attached before the contract Migration ran: its object
 * is missing most likely because of the old claim-before-store hole, and is
 * reported by id instead of failing every backup. Anything unreadable is not legacy.
 */
function legacyAttachmentId(database, key) {
  try {
    const row = database.prepare("SELECT id, attached_at AS attachedAt FROM attachments WHERE object_key = ?").get(key);
    const migration = database.prepare("SELECT applied_at AS appliedAt FROM schema_migrations WHERE version = ?").get(CONTRACT_MIGRATION_VERSION);
    if (typeof row?.attachedAt === "string" && typeof migration?.appliedAt === "string" && Date.parse(row.attachedAt) < Date.parse(migration.appliedAt)) {
      return String(row.id);
    }
  } catch {
    // An unreadable table is not evidence of the old hole.
  }
  return null;
}

function attachmentIdOf(database, key) {
  try {
    const row = database.prepare("SELECT id FROM attachments WHERE object_key = ?").get(key);
    return row === undefined ? null : String(row.id);
  } catch {
    return null;
  }
}

/**
 * Copies the stored objects `references` names from `dataDir/r2` to `outDir/r2`.
 * Returns the counts and what is missing. `checkTime` is called between objects
 * and throws when the budget is spent.
 */
export function copyReferencedObjects({ dataDir, outDir, r2Dir, bucket, references, checkTime }) {
  const objectsDir = path.join(dataDir, r2Dir, "objects");
  const blobsDir = path.join(dataDir, r2Dir, "blobs");
  const outObjects = path.join(outDir, r2Dir, "objects");
  const outBlobs = path.join(outDir, r2Dir, "blobs");
  fs.mkdirSync(outObjects, { recursive: true, mode: 0o755 });
  fs.mkdirSync(outBlobs, { recursive: true, mode: 0o755 });
  const onDisk = new Set(fs.readdirSync(objectsDir));
  const present = new Set();
  const copied = { required: 0, optional: 0 };
  const missing = [];
  for (const reference of references) {
    checkTime();
    const name = objectFileName(bucket, reference.key);
    const outcome = copyOneObject({ objectsDir, blobsDir, outObjects, outBlobs, name, expectedKey: `${bucket}/${reference.key}` });
    if (outcome.ok) {
      present.add(name);
      copied[reference.required === 1 ? "required" : "optional"] += 1;
    } else {
      missing.push({ ...reference, problem: outcome.problem });
    }
  }
  return { copied, missing, referencedNames: present, namesOnDisk: onDisk };
}

function copyOneObject({ objectsDir, blobsDir, outObjects, outBlobs, name, expectedKey }) {
  const metadataPath = path.join(objectsDir, name);
  let bytes;
  try {
    const stats = fs.lstatSync(metadataPath);
    if (!stats.isFile()) {
      return { ok: false, problem: "its metadata is not a regular file" };
    }
    if (stats.size > MAX_OBJECT_METADATA_BYTES) {
      throw impossible(`An object's metadata file is ${stats.size} bytes; refusing to read it.`);
    }
    bytes = fs.readFileSync(metadataPath);
  } catch (error) {
    if (error instanceof OnlineFailure) {
      throw error;
    }
    if (error?.code === "ENOENT") {
      return { ok: false, problem: NO_SUCH_FILE };
    }
    throw impossible(`Could not read an object's metadata: ${show(error instanceof Error ? error.message : error)}.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw impossible("An object's metadata file is not JSON: workerd's local R2 layout may have changed.");
  }
  if (parsed === null || typeof parsed !== "object" || parsed.key !== expectedKey || !Array.isArray(parsed.blobs)) {
    throw impossible("An object's metadata file does not name the key its file name was computed from: workerd's local R2 layout may have changed.");
  }
  const blobs = [];
  for (const blob of parsed.blobs) {
    if (!Array.isArray(blob) || typeof blob[0] !== "string" || !BLOB_ID_PATTERN.test(blob[0]) || !Number.isSafeInteger(blob[1]) || blob[1] < 0) {
      throw impossible("An object's metadata lists a blob this script cannot read: workerd's local R2 layout may have changed.");
    }
    blobs.push({ id: blob[0], size: blob[1] });
  }
  for (const blob of blobs) {
    const source = path.join(blobsDir, blob.id);
    let stats;
    try {
      stats = fs.lstatSync(source);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { ok: false, problem: "a blob it names is missing" };
      }
      throw impossible(`Could not read a blob: ${show(error instanceof Error ? error.message : error)}.`);
    }
    if (!stats.isFile() || stats.size !== blob.size) {
      return { ok: false, problem: "a blob it names does not have the recorded size" };
    }
    try {
      fs.copyFileSync(source, path.join(outBlobs, blob.id), fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { ok: false, problem: "a blob it names disappeared while it was copied" };
      }
      if (error?.code === "EEXIST") {
        continue;
      }
      throw impossible(`Could not copy a blob: ${show(error instanceof Error ? error.message : error)}.`);
    }
    if (fs.statSync(path.join(outBlobs, blob.id)).size !== blob.size) {
      return { ok: false, problem: "a blob it names changed size while it was copied" };
    }
  }
  fs.writeFileSync(path.join(outObjects, name), bytes, { flag: "wx", mode: 0o644 });
  return { ok: true };
}

/** How many files and bytes the snapshot holds, so the host can compare what it finds on disk with what was reported. */
function treeTotals(root) {
  const files = listTree(root);
  return { fileCount: files.length, totalBytes: files.reduce((sum, file) => sum + file.size, 0) };
}

function listTree(root) {
  const files = [];
  const walk = (directory, prefix) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (prefix === "" && entry.name === SCRATCH_DIRECTORY) {
        continue;
      }
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(path.join(directory, entry.name), relative);
      } else if (entry.isFile()) {
        files.push({ path: relative, size: fs.statSync(path.join(directory, entry.name)).size });
      } else {
        throw impossible(`The snapshot holds ${show(relative)}, which is not a regular file.`);
      }
    }
  };
  walk(root, "");
  return files;
}

export function runChecks(file) {
  const name = show(path.basename(file));
  let database;
  try {
    database = new DatabaseSync(file, { readOnly: true });
    const integrity = queryRows(database, "PRAGMA integrity_check").map((row) => String(row.integrity_check));
    if (integrity.length !== 1 || integrity[0] !== "ok") {
      throw new OnlineFailure("online_check_failed", `PRAGMA integrity_check failed on the copy of ${name}: ${show(integrity.slice(0, 3).join("; "))}.`);
    }
    const violations = queryRows(database, "PRAGMA foreign_key_check");
    if (violations.length > 0) {
      throw new OnlineFailure("online_check_failed", `PRAGMA foreign_key_check reports ${violations.length} violation(s) in the copy of ${name}.`);
    }
  } catch (error) {
    if (error instanceof OnlineFailure) {
      throw error;
    }
    // A copy SQLite cannot read is a failed check, not a doubt about the environment.
    throw new OnlineFailure("online_check_failed", `The copy of ${name} could not be checked: ${show(error instanceof Error ? error.message : error)}.`);
  } finally {
    database?.close();
  }
}

/**
 * Takes the snapshot. `clock` gives wall-clock and monotonic time (injected by
 * the tests); everything else is a path or a number. Returns the report
 * scripts/lib/online-snapshot.mjs turns into the manifest's capture, or throws OnlineFailure.
 */
export function takeOnlineSnapshot({
  dataDir,
  outDir,
  sqliteDir,
  r2Dir,
  r2Bucket,
  reservedNames = [],
  knownContractVersions,
  budgetSeconds,
  requireLockingFileSystem = true,
  clock = { wall: () => new Date(), mono: () => performance.now() },
}) {
  const runStarted = clock.mono();
  if (requireLockingFileSystem) {
    assertLockingFileSystem(readFileSystemType(path.join(dataDir, sqliteDir)));
  }
  const databases = inspectDataDirectory({ dataDir, sqliteDir, r2Dir, reservedNames });
  const liveDirectory = path.join(dataDir, sqliteDir);
  const outSqlite = path.join(outDir, sqliteDir);
  fs.mkdirSync(outSqlite, { recursive: true, mode: 0o755 });

  const context = { dataDir, outDir, sqliteDir, r2Dir, r2Bucket, knownContractVersions, budgetSeconds, clock, liveDirectory, outSqlite };

  // Every database must be in WAL mode: a reader of a rollback-journal database holds a lock that blocks the writer.
  for (const name of databases) {
    const probe = openReadOnly(path.join(liveDirectory, name));
    try {
      const mode = String(queryRows(probe, "PRAGMA journal_mode")[0]?.journal_mode ?? "");
      if (mode.toLowerCase() !== "wal") {
        throw impossible(`${show(name)} is in ${show(mode)} journal mode, not WAL: reading it would block workerd's writes.`);
      }
    } finally {
      probe.close();
    }
  }

  // ---- One read transaction per database: VACUUM INTO -----------------------
  const startedWall = clock.wall();
  const started = clock.mono();
  for (const name of databases) {
    const live = openReadOnly(path.join(liveDirectory, name));
    try {
      live.prepare("VACUUM INTO ?").run(path.join(outSqlite, name));
    } catch (error) {
      throw impossible(`VACUUM INTO failed for ${show(name)}: ${show(error instanceof Error ? error.message : error)}.`);
    } finally {
      live.close();
    }
  }

  // ---- The contract and the references, from the snapshot ------------------
  const opened = [];
  let workspace = null;
  try {
    for (const name of databases) {
      const copy = new DatabaseSync(path.join(outSqlite, name), { readOnly: true });
      opened.push(copy);
      const views = listViews(copy);
      if (views.has("backup_contract") || views.has("r2_object_references")) {
        if (!(views.has("backup_contract") && views.has("r2_object_references")) || workspace !== null) {
          throw impossible("The databases do not have exactly one pair of backup_contract and r2_object_references views.");
        }
        workspace = {
          name,
          contract: readContract(copy, knownContractVersions),
          references: readReferences(copy),
          legacy: (key) => legacyAttachmentId(copy, key),
          attachmentId: (key) => attachmentIdOf(copy, key),
        };
      }
    }
    if (workspace === null) {
      throw impossible("No database has the backup contract: the app that wrote this data predates it, or has not run its migrations.");
    }
    return finishSnapshot({ ...context, databases, workspace, started, startedWall, runStarted });
  } finally {
    for (const handle of opened) {
      try {
        handle.close();
      } catch {
        // Already closed.
      }
    }
  }
}

/** The rest of the snapshot, once the contract is known: the files, the grace read again, the checks. */
function finishSnapshot({ dataDir, outDir, sqliteDir, r2Dir, r2Bucket, knownContractVersions, budgetSeconds, clock, liveDirectory, outSqlite, databases, workspace, started, startedWall, runStarted }) {
  const { graceSeconds } = workspace.contract;
  // Whole seconds, as the manifest records the budget and checks the copy against it.
  const effectiveBudgetSeconds = Math.min(budgetSeconds, Math.floor(graceSeconds / 2));
  const budgetMs = effectiveBudgetSeconds * 1000;
  const checkTime = () => {
    if (clock.mono() - started > budgetMs || clock.mono() - runStarted > budgetSeconds * 1000) {
      throw new OnlineFailure("online_budget_exceeded", `The online snapshot used its budget of ${effectiveBudgetSeconds} s (at most half of the ${graceSeconds} s R2 delete grace and CONFAB_BACKUP_ONLINE_BUDGET_SECONDS) before the files were copied.`);
    }
  };
  if (effectiveBudgetSeconds < 1) {
    throw new OnlineFailure("online_budget_exceeded", `The R2 delete grace is ${graceSeconds} s: half of it is under a second, so no copy fits in it.`);
  }
  checkTime();

  // ---- The objects -----------------------------------------------------
  const copy = copyReferencedObjects({ dataDir, outDir, r2Dir, bucket: r2Bucket, references: workspace.references, checkTime });
  const lockSource = path.join(dataDir, r2Dir, "lock");
  try {
    const stats = fs.lstatSync(lockSource);
    if (!stats.isFile() || stats.size > MAX_OBJECT_METADATA_BYTES) {
      throw impossible("r2/lock is not a small regular file.");
    }
    fs.copyFileSync(lockSource, path.join(outDir, r2Dir, "lock"), fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
  if (fs.existsSync(path.join(dataDir, "cache"))) {
    fs.mkdirSync(path.join(outDir, "cache"), { recursive: true, mode: 0o755 });
  }
  const finishedWall = clock.wall();
  const elapsedMs = Math.round(clock.mono() - started);

  // ---- The grace, read again from the live database --------------------
  const live = openReadOnly(path.join(liveDirectory, workspace.name));
  let liveGraceSeconds;
  try {
    liveGraceSeconds = readContract(live, knownContractVersions).graceSeconds;
  } finally {
    live.close();
  }
  if (elapsedMs > budgetMs) {
    throw new OnlineFailure("online_budget_exceeded", `The file copy took ${elapsedMs} ms, over the budget of ${effectiveBudgetSeconds} s.`);
  }
  if (elapsedMs >= Math.min(graceSeconds, liveGraceSeconds) * 1000) {
    throw new OnlineFailure("online_budget_exceeded", `The file copy took ${elapsedMs} ms, which is not under the R2 delete grace (${graceSeconds} s in the snapshot, ${liveGraceSeconds} s in the live database now): a file the snapshot lists may have been deleted.`);
  }

  // ---- What is missing -------------------------------------------------
  const missingRequired = copy.missing.filter((reference) => reference.required === 1);
  if (workspace.references.length > 0 && copy.missing.length === workspace.references.length && copy.missing.every((reference) => reference.problem === NO_SUCH_FILE) && copy.namesOnDisk.size > 0) {
    throw impossible(`None of the ${workspace.references.length} referenced objects has the file name this script computes, but ${copy.namesOnDisk.size} object files exist: workerd's local R2 layout may have changed.`);
  }
  const legacy = [];
  const lost = [];
  for (const reference of missingRequired) {
    const legacyId = reference.kind === "attachment" ? workspace.legacy(reference.key) : null;
    if (legacyId !== null) {
      legacy.push(legacyId);
    } else {
      lost.push(reference.kind === "attachment" ? `Attachment ${workspace.attachmentId(reference.key) ?? "(unknown id)"} (${reference.problem})` : `${reference.kind} object ${show(reference.key)} (${reference.problem})`);
    }
  }
  if (lost.length > 0) {
    throw new OnlineFailure("reference_missing", `${lost.length} stored file(s) the database says exist are not on disk: ${lost.slice(0, MAX_REFERENCES_REPORTED).join("; ")}${lost.length > MAX_REFERENCES_REPORTED ? "; and more" : ""}.`, { missing: lost.length });
  }

  // ---- The checks on every snapshot ------------------------------------
  for (const name of databases) {
    runChecks(path.join(outSqlite, name));
    if (clock.mono() - runStarted > budgetSeconds * 1000) {
      throw new OnlineFailure("online_budget_exceeded", "The checks on the snapshot took longer than the online budget.");
    }
  }

  const optionalMissing = copy.missing.filter((reference) => reference.required === 0).length;
  const referencedOnDisk = [...copy.referencedNames].length;
  return {
    ok: true,
    contractVersion: workspace.contract.version,
    r2DeleteGraceSeconds: graceSeconds,
    liveGraceSecondsAfterCopy: liveGraceSeconds,
    sqliteSnapshotStartedAt: startedWall.toISOString(),
    r2CopyFinishedAt: finishedWall.toISOString(),
    copyElapsedMs: elapsedMs,
    budgetSeconds: effectiveBudgetSeconds,
    sqliteFiles: databases.map((name) => ({ path: `${sqliteDir}/${name}`, integrityCheck: "ok" })),
    objects: {
      required: workspace.references.filter((reference) => reference.required === 1).length,
      requiredMissingLegacy: legacy.length,
      optionalCopied: copy.copied.optional,
      optionalMissing,
    },
    legacyMissingAttachmentIds: legacy.slice(0, MAX_REFERENCES_REPORTED),
    objectFilesNotCopied: copy.namesOnDisk.size - referencedOnDisk,
    ...treeTotals(outDir),
  };
}

function readConfig() {
  let config;
  try {
    config = JSON.parse(process.env.CONFAB_ONLINE_SNAPSHOT_CONFIG ?? "");
  } catch {
    throw impossible("The helper was started without its settings.");
  }
  return { ...config, requireLockingFileSystem: true };
}

async function main() {
  let result;
  try {
    const config = readConfig();
    const scratch = path.join(config.outDir, SCRATCH_DIRECTORY);
    fs.mkdirSync(scratch, { recursive: true, mode: 0o755 });
    try {
      result = takeOnlineSnapshot(config);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  } catch (error) {
    result =
      error instanceof OnlineFailure
        ? { ok: false, code: error.code, message: error.message, ...error.details }
        : { ok: false, code: "online_impossible", message: `The helper failed: ${show(error instanceof Error ? `${error.name}: ${error.message}` : error)}` };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
