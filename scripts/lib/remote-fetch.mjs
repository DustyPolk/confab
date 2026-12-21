// Fetches one snapshot from a backup destination into a staging directory and
// proves it has the shape the restore expects, before any of it is trusted.
// The repository is hostile input: this runs, in order, the probe, the
// snapshot lookup by `confab-id` tag, the manifest dump (1 MiB cap) and its
// validation, the free-space check, the listing check, the download, and the
// layout check. Each refusal happens before the next step downloads anything
// more, the staging directory is removed on every path, and the staged tree
// is then handed to the same validation a local snapshot gets. Pure
// decisions live in remote-restore.mjs; restic runs through `openSession`,
// which tests replace with a fake runner.
import fs from "node:fs";
import path from "node:path";

import { validateManifest } from "./backup.mjs";
import { FAILURE_HINTS } from "./backup-status.mjs";
import * as ops from "./ops.mjs";
import {
  checkStagedLayout,
  describeCatalog,
  formatCatalog,
  newestSnapshot,
  printableProblems,
  requiredBytes,
  sanitizeText,
  selectSnapshot,
  spaceVerdict,
} from "./remote-restore.mjs";
import { compareSnapshotListing, expectedSnapshotFiles, resticCommands } from "./restic-commands.mjs";
import { PROBE_TIMEOUT_MS, makeStepRunner } from "./restic.mjs";

const STAGING_REMOTE_PREFIX = ".staging-remote-";
/** How far past the checked size the download may write, in allocation units: directories and filesystem overhead. */
const DOWNLOAD_MARGIN_UNITS = 16384;
/** How often the download's disk use is measured. */
const DOWNLOAD_WATCH_MS = 2000;

/** The disk blocks a tree uses, in bytes. Entries that vanish or cannot be read count as nothing. */
export function diskUsage(target) {
  let stats;
  try {
    stats = fs.lstatSync(target);
  } catch {
    return 0;
  }
  let total = stats.blocks * 512;
  if (stats.isDirectory()) {
    let names = [];
    try {
      names = fs.readdirSync(target);
    } catch {
      names = [];
    }
    for (const name of names) {
      total += diskUsage(path.join(target, name));
    }
  }
  return total;
}

/**
 * The disk space a new one-byte file takes in `dir`: the filesystem's real
 * allocation unit. statfs reports the block size, but ext4 with bigalloc
 * allocates whole clusters and XFS with an extent size hint whole extents.
 */
export function probeAllocationUnit(dir) {
  const file = path.join(dir, ".allocation-probe");
  const fd = fs.openSync(file, "wx");
  try {
    fs.writeSync(fd, "x");
    fs.fsyncSync(fd);
    return fs.fstatSync(fd).blocks * 512;
  } finally {
    fs.closeSync(fd);
    fs.rmSync(file);
  }
}

/**
 * Runs the download step and stops it if the staging tree grows past
 * `limit` bytes of disk. The space check trusted the manifest's sizes and
 * the listing check trusted the repository's own metadata, so the write is
 * bounded here. Resolves the step's result and whether the watcher stopped it.
 */
async function downloadWithin({ run, staging, limit, measure = diskUsage, intervalMs = DOWNLOAD_WATCH_MS }) {
  const watcher = new AbortController();
  const timer = setInterval(() => {
    if (!watcher.signal.aborted && measure(staging) > limit) {
      watcher.abort("download_too_large");
    }
  }, intervalMs);
  try {
    const result = await run(watcher.signal);
    return { result, tooLarge: watcher.signal.aborted || measure(staging) > limit };
  } finally {
    clearInterval(timer);
  }
}
/** Entries beyond the manifest's file list that the listing may hold before it counts as extra. */
const LISTING_SLACK = 16;

/** Makes every directory under `target` writable, so a snapshot's own modes cannot stop its removal. */
function makeWritable(target) {
  let stats;
  try {
    stats = fs.lstatSync(target);
  } catch {
    return;
  }
  if (!stats.isDirectory()) {
    return;
  }
  fs.chmodSync(target, 0o700);
  for (const name of fs.readdirSync(target)) {
    makeWritable(path.join(target, name));
  }
}

/** Removes a staging tree even when the snapshot restored directories with no write or search permission. */
export function removeTree(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return;
  } catch {
    // restic restores directory modes; a snapshot may carry one that blocks removal
  }
  makeWritable(target);
  fs.rmSync(target, { recursive: true, force: true });
}

/** Removes the downloads an earlier run left. Only called with the backup lock held. */
export function removeStaleRemoteStaging({ backupDir, logger }) {
  for (const entry of fs.readdirSync(backupDir, { withFileTypes: true })) {
    if (entry.name.startsWith(STAGING_REMOTE_PREFIX)) {
      removeTree(path.join(backupDir, entry.name));
      logger.info("Removed a download left by an interrupted run.");
    }
  }
}

function kindOf(entry) {
  return entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other";
}

function readEntries(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).map((entry) => ({ name: entry.name, type: kindOf(entry) }));
}

function freeBytes(statfs, dir) {
  const stats = statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

const refuse = (code, message) => ({ ok: false, code, message });

/**
 * Fetches `requestedId` from the destination `openSession` talks to (or, with
 * `requestedId` null, the newest snapshot it holds: what the restore drill
 * checks) and runs `body` on the staged copy. Refusals and failures come back as
 * `{ ok: false, code, message }`, the message fixed text; an error `body`
 * throws propagates. Staging is gone when this returns or throws.
 *
 * @param openSession  `(restoreDir) => session`, a restic session whose restore mount is `restoreDir`
 * @param body         `({ snapshotDir, info, manifest, resticSnapshot }) => Promise<unknown>`
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, code: string, message: string }>}
 */
export async function withFetchedSnapshot(
  {
    openSession,
    destination,
    requestedId,
    backupDir,
    signal = null,
    logger,
    statfs = fs.statfsSync,
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    now = Date.now,
    measure = diskUsage,
    allocationUnit = probeAllocationUnit,
    watchMs = DOWNLOAD_WATCH_MS,
  },
  body,
) {
  const newest = requestedId === null;
  const weekly = newest ? { ok: true } : selectSnapshot([], requestedId);
  if (!weekly.ok && weekly.code === "weekly_not_uploaded") {
    return weekly;
  }
  const staging = ops.createStagingDir(backupDir, `remote-${newest ? "newest" : requestedId}`);
  try {
    // The download's own stop joins the caller's: the size watcher below aborts it.
    const downloadStop = new AbortController();
    const stepSignal = signal === null ? downloadStop.signal : AbortSignal.any([signal, downloadStop.signal]);
    const step = makeStepRunner({ session: openSession(staging), signal: stepSignal, budgetMs: destination.budgetMs, now });
    const failed = (result) => refuse(result.failureCode, `${FAILURE_HINTS[result.failureCode]} (${result.failureCode})`);

    const probe = await step(resticCommands.probe(destination), { limitMs: probeTimeoutMs });
    if (!probe.ok) return failed(probe);

    const catalog = await step(resticCommands.catalog(destination, { snapshotId: requestedId }));
    if (!catalog.ok) return failed(catalog);
    let id = requestedId;
    let selected;
    if (newest) {
      const latest = newestSnapshot(catalog.value);
      if (latest === null) {
        return refuse("snapshot_not_found", `Destination ${destination.id} holds no Confab snapshots.`);
      }
      id = latest.id;
      selected = { ok: true, chosen: { resticSnapshot: latest.resticSnapshot }, others: [] };
    } else {
      selected = selectSnapshot(catalog.value, requestedId);
      if (!selected.ok) return selected;
    }
    const { resticSnapshot } = selected.chosen;
    if (selected.others.length > 0) {
      logger.warn(`${selected.others.length} older snapshot(s) in ${destination.id} carry the tag ${id}; using the newest.`);
    }

    const dump = await step(resticCommands.dumpManifest(destination, { resticSnapshot }));
    if (!dump.ok) return failed(dump);
    let manifest;
    try {
      manifest = JSON.parse(dump.value);
    } catch {
      return refuse("manifest_invalid", `The manifest in ${destination.id} is not valid JSON. Nothing was downloaded.`);
    }
    const validation = validateManifest(manifest, { kind: "nightly", id });
    if (!validation.ok) {
      return refuse(
        "manifest_invalid",
        `The manifest in ${destination.id} is not a valid ${id} manifest; nothing was downloaded:\n- ${printableProblems(validation.problems).join("\n- ")}`,
      );
    }
    // The dump drops the file's trailing newline.
    const manifestBytes = Buffer.byteLength(dump.value) + 1;
    const expected = expectedSnapshotFiles(manifest, manifestBytes);

    const needed = requiredBytes(expected);
    const space = spaceVerdict({ needed, free: freeBytes(statfs, backupDir) });
    if (!space.ok) {
      return refuse(
        "not_enough_space",
        space.needed === null
          ? "The manifest's file sizes do not add up to a size a disk can hold; nothing was downloaded."
          : `The snapshot needs ${space.needed} bytes (the manifest's total plus 10%) and ${backupDir} has ${space.free} free; nothing was downloaded.`,
      );
    }

    const listing = await step(resticCommands.list(destination, { resticSnapshot, maxEntries: expected.length + LISTING_SLACK }));
    if (!listing.ok) return failed(listing);
    // The dump drops the file's trailing newline, so the manifest's own size comes from the listing; the staged copy is checked byte for byte below.
    const listedManifest = listing.value.files.find((file) => file.path === "/snapshot/manifest.json");
    const compared = compareSnapshotListing(expectedSnapshotFiles(manifest, listedManifest?.size ?? -1), listing.value);
    if (!compared.ok) {
      return refuse("listing_mismatch", `The snapshot in ${destination.id} does not match its manifest (${compared.problems.join(", ")}); nothing was downloaded.`);
    }

    // Every file takes whole allocation units (and may need one more for its extents or directory): a Workspace of many small Attachments uses far more disk than its byte total.
    const unit = Math.max(Number(statfs(backupDir).bsize) || 4096, allocationUnit(staging));
    const limit = needed + (expected.length * 2 + DOWNLOAD_MARGIN_UNITS) * unit;
    const { result: download, tooLarge } = await downloadWithin({
      run: (tooBig) => {
        tooBig.addEventListener("abort", () => downloadStop.abort(tooBig.reason), { once: true });
        return step(resticCommands.restore(destination, { resticSnapshot }), { mountRestore: true });
      },
      staging,
      limit,
      measure,
      intervalMs: watchMs,
    });
    if (tooLarge) {
      return refuse(
        "staging_invalid",
        `The download grew past ${limit} bytes on disk (the manifest's total plus 10%, two ${unit}-byte allocation units a file, and ${DOWNLOAD_MARGIN_UNITS} more), so it was stopped and removed; ` +
          "the repository holds more data than the snapshot's manifest and listing declare.",
      );
    }
    if (!download.ok) return failed(download);

    const snapshotDir = path.join(staging, "snapshot");
    const layout = checkStagedLayout({
      root: readEntries(staging),
      snapshot: fs.existsSync(snapshotDir) && fs.lstatSync(snapshotDir).isDirectory() ? readEntries(snapshotDir) : [],
    });
    if (!layout.ok) {
      return refuse("staging_invalid", `The downloaded snapshot does not have the expected layout (${layout.problems.join("; ")}).`);
    }
    let staged;
    try {
      staged = JSON.parse(fs.readFileSync(path.join(snapshotDir, "manifest.json"), "utf8"));
    } catch {
      staged = null;
    }
    if (JSON.stringify(staged) !== JSON.stringify(manifest)) {
      return refuse("staging_invalid", "The downloaded manifest is not the one the snapshot's manifest dump returned.");
    }
    if (signal?.aborted) {
      return refuse("interrupted", `Stopped by ${sanitizeText(signal.reason, 16)} before the snapshot was checked; nothing live was changed.`);
    }
    logger.info(`Downloaded ${id} from ${destination.id}; checking it as a local snapshot is checked.`);
    const value = await body({ snapshotDir, info: { kind: "nightly", id }, manifest, resticSnapshot });
    return { ok: true, value };
  } finally {
    removeTree(staging);
  }
}

/**
 * Prints what a destination holds: probes the repository, reads its Confab
 * snapshots, and writes them through `write`. Nothing is downloaded or
 * written to disk.
 *
 * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
 */
export async function listDestination({ openSession, destination, signal = null, write, probeTimeoutMs = PROBE_TIMEOUT_MS, now = Date.now }) {
  const step = makeStepRunner({ session: openSession(null), signal, budgetMs: destination.budgetMs, now });
  const failed = (result) => refuse(result.failureCode, `${FAILURE_HINTS[result.failureCode]} (${result.failureCode})`);
  const probe = await step(resticCommands.probe(destination), { limitMs: probeTimeoutMs });
  if (!probe.ok) return failed(probe);
  const catalog = await step(resticCommands.catalog(destination));
  if (!catalog.ok) return failed(catalog);
  write(formatCatalog(destination.id, describeCatalog(catalog.value)));
  return { ok: true };
}
