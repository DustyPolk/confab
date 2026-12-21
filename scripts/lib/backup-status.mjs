// status.json and the closed table of failure codes it records: one entry for
// the local snapshot and one per backup destination. Pure: the shell that
// reads and writes the file is scripts/backup.mjs. Shape: docs/deployment.md,
// "Backup destinations".
import { DESTINATION_ID_PATTERN } from "./destination-config.mjs";

export const STATUS_FILE_NAME = "status.json";

const FAILURE_CODES = Object.freeze([
  "config_invalid",
  "stop_failed",
  "copy_failed",
  "commit_failed",
  "safety_copy_pending",
  "repository_unreachable",
  "auth_failed",
  "wrong_password",
  "repository_locked",
  "upload_failed",
  "verify_failed",
  "retention_failed",
  "download_failed",
  "budget_exceeded",
  "image_unavailable",
  "interrupted",
  "snapshot_not_found",
  "manifest_invalid",
  "not_enough_space",
  "listing_mismatch",
  "staging_invalid",
  "snapshot_invalid",
  "online_impossible",
  "online_budget_exceeded",
  "reference_missing",
  "online_check_failed",
  "unknown",
]);

/** The codes that say why an online snapshot was not taken (and, with a fallback, the stop-and-copy method was used instead). */
export const ONLINE_FAILURE_CODES = Object.freeze(["online_impossible", "online_budget_exceeded", "reference_missing", "online_check_failed"]);

/** What the operator should do about each failure code; fixed text, never restic's. */
export const FAILURE_HINTS = Object.freeze({
  config_invalid: "fix the destination settings the message names, then rerun",
  stop_failed: "workerd did not stop cleanly; check the container and rerun",
  copy_failed: "the data copy, its checks, or the restart failed; check the journal",
  safety_copy_pending: "an interrupted restore left a safety copy that waits for your decision; the journal says what each side holds, whether tonight's snapshot was committed, and what to run: node scripts/restore.mjs --roll-back-to-safety-copy or --discard-safety-copy, or, for a copy an older version left (no phase marker), the steps by hand (docs/deployment.md, \"Interrupted or partial restore\")",
  commit_failed: "the local snapshot could not be committed",
  repository_unreachable: "the repository is unreachable or not initialised: check the repository setting, the network, the bucket, and run pnpm backup:init-destination <ID> once",
  auth_failed: "the bucket credentials were refused: check the credentials file and the key's permissions",
  wrong_password: "the password file does not open this repository: restore the right password file",
  repository_locked: "another restic run holds the repository lock: wait, or run restic unlock if no run is active",
  upload_failed: "the upload did not finish; the next run retries it",
  verify_failed: "the uploaded snapshot did not verify: run restic check --read-data and see docs/deployment.md",
  retention_failed: "the upload succeeded but old snapshots could not be pruned",
  download_failed: "the snapshot could not be read from the destination: the repository may be damaged (restic check --read-data), or the network dropped; nothing was changed",
  budget_exceeded: "the destination's time budget ran out: raise CONFAB_DEST_<ID>_BUDGET_MINUTES (and TimeoutStartSec) or check the link; the next run retries",
  image_unavailable: "the pinned restic image is not on this host and could not be pulled: check access to the registry, or docker pull the image named in the journal by hand",
  interrupted: "the run was stopped by a signal (systemctl stop, the unit's start timeout, or Ctrl-C); the next run retries",
  snapshot_not_found: "the destination holds no Confab snapshot (or not the one asked for): check that backups upload to it",
  manifest_invalid: "the snapshot's manifest in the destination is not valid: the repository may have been tampered with; see the journal",
  not_enough_space: "the backup directory has too little free space for the snapshot: free space, then rerun",
  listing_mismatch: "the files in the destination's snapshot do not match its manifest: the repository may have been tampered with; see the journal",
  staging_invalid: "the downloaded snapshot does not have the layout restic should have written: see the journal",
  snapshot_invalid: "the downloaded snapshot failed a check a restore makes (a checksum, the Worker layout, or the configuration): see the journal",
  online_impossible: "the online snapshot could not be proven safe (an app without the backup contract, a file system or data layout it does not know, a restart of workerd during the copy, or a helper that could not run): the journal names which; CONFAB_BACKUP_ONLINE_FALLBACK decides whether the stop-and-copy method ran instead",
  online_budget_exceeded: "the online copy took longer than its budget or than the R2 delete grace: raise CONFAB_BACKUP_ONLINE_BUDGET_SECONDS (and ATTACHMENT_R2_DELETE_GRACE_SECONDS) or use CONFAB_BACKUP_MODE=quiesced",
  reference_missing: "a file the database says exists is not on disk, so the online snapshot was refused: the journal names the Attachment or Avatar; see docs/deployment.md, \"Online backups\"",
  online_check_failed: "the database copy failed PRAGMA integrity_check or foreign_key_check (the live database may be damaged), or the staging tree did not match the helper's report: the journal says which; see docs/deployment.md, \"Online backups\"",
  unknown: "see the journal",
});

/**
 * An error that carries the FailureCode status.json records for it, and the
 * online failure status.json records as `local.onlineFallback`: its own code
 * when that is an online code, unless the run sets the code of the online
 * attempt that came before a stop-and-copy that failed too.
 */
export class BackupFailure extends Error {
  constructor(failureCode, message, options) {
    super(message, options);
    this.name = "BackupFailure";
    this.failureCode = failureCode;
    this.onlineFallback = ONLINE_FAILURE_CODES.includes(failureCode) ? failureCode : null;
  }
}

/**
 * The FailureCode a local-phase error records: its own tag when it carries
 * one; otherwise copy_failed before the nightly is committed (the copy and
 * the manifest are the untagged steps there) and unknown after.
 */
export function localFailureCode(error, { committed }) {
  if (error instanceof BackupFailure) {
    return error.failureCode;
  }
  return committed ? "unknown" : "copy_failed";
}

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const nullableString = (value) => value === null || (typeof value === "string" && value.length <= 128);
const nullableNumber = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);

function validTarget(target) {
  return (
    target !== null && typeof target === "object" &&
    ISO_PATTERN.test(target.lastAttemptAt) &&
    ((target.lastOutcome === "ok" && target.failureCode === null) ||
      (target.lastOutcome === "failed" && FAILURE_CODES.includes(target.failureCode))) &&
    (target.lastSuccessAt === null || ISO_PATTERN.test(target.lastSuccessAt)) &&
    nullableString(target.snapshotId) && nullableNumber(target.bytes) && nullableNumber(target.durationMs)
  );
}

/** Reads a status.json text; anything that is not exactly a BackupStatus yields null. */
export function parseStatus(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || value.schemaVersion !== 1 || !ISO_PATTERN.test(value.updatedAt)) {
    return null;
  }
  if (!validTarget(value.local) || !(value.local.mode === null || value.local.mode === "online" || value.local.mode === "quiesced") || !nullableNumber(value.local.outageMs)) {
    return null;
  }
  // Absent in a file an older version wrote.
  if (value.local.onlineFallback !== undefined && value.local.onlineFallback !== null && !ONLINE_FAILURE_CODES.includes(value.local.onlineFallback)) {
    return null;
  }
  if (value.destinations === null || typeof value.destinations !== "object") {
    return null;
  }
  for (const [id, target] of Object.entries(value.destinations)) {
    if (!DESTINATION_ID_PATTERN.test(id) || !validTarget(target) || !nullableString(target.resticSnapshot) || !(target.lastVerifiedAt === null || ISO_PATTERN.test(target.lastVerifiedAt))) {
      return null;
    }
  }
  if (value.drills !== undefined) {
    if (value.drills === null || typeof value.drills !== "object" || Array.isArray(value.drills)) {
      return null;
    }
    for (const [id, drill] of Object.entries(value.drills)) {
      if (!DESTINATION_ID_PATTERN.test(id) || !validDrill(drill)) {
        return null;
      }
    }
  }
  return value;
}

function validDrill(drill) {
  return (
    drill !== null && typeof drill === "object" &&
    ISO_PATTERN.test(drill.lastRunAt) &&
    ((drill.lastOutcome === "ok" && drill.failureCode === null) ||
      (drill.lastOutcome === "failed" && FAILURE_CODES.includes(drill.failureCode))) &&
    (drill.lastPassedAt === null || ISO_PATTERN.test(drill.lastPassedAt)) &&
    nullableString(drill.lastPassedSnapshotId)
  );
}

function mergeTarget(previous, attempt, now) {
  if (attempt.outcome === "ok") {
    return {
      lastAttemptAt: now,
      lastOutcome: "ok",
      failureCode: null,
      lastSuccessAt: now,
      snapshotId: attempt.snapshotId,
      bytes: attempt.bytes,
      durationMs: attempt.durationMs,
    };
  }
  return {
    lastAttemptAt: now,
    lastOutcome: "failed",
    failureCode: attempt.failureCode,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    snapshotId: previous?.snapshotId ?? null,
    bytes: previous?.bytes ?? null,
    durationMs: attempt.durationMs,
  };
}

/**
 * Builds the next status from the previous one and this run's attempts. A
 * destination not attempted this run (the local backup failed first) keeps its
 * previous entry; one no longer configured is dropped. A failure keeps the
 * last success's time, snapshot id, and size, so a rollback or a stalled
 * destination stays visible. `local` and each attempt are the unions in
 * backup-status.d.mts.
 */
export function buildStatus({ previous, now, local, attempts, configuredIds }) {
  const destinations = {};
  for (const id of configuredIds) {
    const prior = previous?.destinations?.[id];
    const attempt = attempts.find((entry) => entry.id === id);
    if (attempt === undefined) {
      if (prior !== undefined) {
        destinations[id] = prior;
      }
      continue;
    }
    destinations[id] = {
      ...mergeTarget(prior, attempt, now),
      resticSnapshot: attempt.outcome === "ok" ? attempt.resticSnapshot : prior?.resticSnapshot ?? null,
      lastVerifiedAt: attempt.verifiedAt ?? prior?.lastVerifiedAt ?? null,
    };
  }
  // A local step that failed after the commit leaves this run's snapshot committed: name it, not the previous one.
  const committed = local.outcome === "failed" ? local.committed ?? null : null;
  const drills = Object.fromEntries(configuredIds.filter((id) => previous?.drills?.[id] !== undefined).map((id) => [id, previous.drills[id]]));
  return {
    schemaVersion: 1,
    updatedAt: now,
    local: {
      ...mergeTarget(previous?.local, local, now),
      ...(committed === null ? {} : { snapshotId: committed.snapshotId, bytes: committed.bytes }),
      mode: local.outcome === "ok" ? local.mode : previous?.local?.mode ?? null,
      outageMs: local.outcome === "ok" ? local.outageMs : previous?.local?.outageMs ?? null,
      // Why this run did not take its snapshot online, or null: it did, or online was not asked for.
      onlineFallback: local.onlineFallback ?? null,
    },
    destinations,
    ...(Object.keys(drills).length === 0 ? {} : { drills }),
  };
}

/**
 * The status after a restore drill for destination `id` ran to an outcome:
 * its `drills` entry records when it ran, the outcome and failure code, and
 * when it last passed. Nothing else changes: updatedAt stays the last
 * backup's, so a monitor that watches it still watches the backup, and
 * lastVerifiedAt stays the nightly read-back's. Null when there is no
 * status.json yet (no backup has run): there is nothing to record on.
 */
export function recordDrillRun({ previous, now, id, outcome, failureCode = null, snapshotId = null }) {
  if (previous === null || previous === undefined) {
    return null;
  }
  const prior = previous.drills?.[id];
  const drill =
    outcome === "ok"
      ? { lastRunAt: now, lastOutcome: "ok", failureCode: null, lastPassedAt: now, lastPassedSnapshotId: snapshotId }
      : {
          lastRunAt: now,
          lastOutcome: "failed",
          failureCode: FAILURE_CODES.includes(failureCode) ? failureCode : "unknown",
          lastPassedAt: prior?.lastPassedAt ?? null,
          lastPassedSnapshotId: prior?.lastPassedSnapshotId ?? null,
        };
  return { ...previous, drills: { ...previous.drills, [id]: drill } };
}

/** The URL for a dead-man's-switch ping: the base on success, `<base>/fail` on failure. */
export function pingUrlFor(base, outcome) {
  if (outcome === "ok") {
    return base;
  }
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/fail`;
  return url.href;
}
