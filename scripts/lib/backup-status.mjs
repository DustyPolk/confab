// What the backup scripts add to status.json (src/shared/backup-status.ts, the
// one definition of its codes, shape, and parser): the operator's hint for
// each code and how a run or a drill folds into the previous file. Pure: the
// shell that reads and writes the file is scripts/lib/backup-run.mjs. Shape:
// docs/deployment.md, "Backup destinations".
import {
  FAILURE_CODES,
  MAX_STATUS_DESTINATIONS,
  ONLINE_FAILURE_CODES,
  STALE_AFTER_MS,
  STATUS_SCHEMA_VERSION,
  attemptedInLatestRun,
  isAheadOfClock,
  newestEntries,
  savedInLatestRun,
} from "../../src/shared/backup-status.ts";

export * from "../../src/shared/backup-status.ts";

export const STATUS_FILE_NAME = "status.json";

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
  reference_missing: "a file the database says exists is not on disk, so the online snapshot was refused: the journal names the Attachment, Avatar, or Custom emoji; see docs/deployment.md, \"Online backups\"",
  online_check_failed: "the database copy failed PRAGMA integrity_check or foreign_key_check (the live database may be damaged), or the staging tree did not match the helper's report: the journal says which; see docs/deployment.md, \"Online backups\"",
  unknown: "see the journal",
});

/** What the operator should do about each problem that belongs to the whole run. */
export const RUN_PROBLEM_HINTS = Object.freeze({
  ping_url_invalid: "CONFAB_BACKUP_PING_URL is not a usable URL, so no ping was sent: the journal says what it must be",
  settings_invalid: "a backup setting is not valid: the journal names the variable; a destination listed as not attempted did not run",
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

/** A size or duration as status.json holds it: a count, or null when there is none. A clock set back can make a duration negative. */
function count(value) {
  return Number.isFinite(value) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(value))) : null;
}

function mergeTarget(previous, attempt, now) {
  if (attempt.outcome === "ok") {
    return {
      lastAttemptAt: now,
      lastOutcome: "ok",
      failureCode: null,
      lastSuccessAt: now,
      snapshotId: attempt.snapshotId,
      bytes: count(attempt.bytes),
      durationMs: count(attempt.durationMs),
    };
  }
  return {
    lastAttemptAt: now,
    lastOutcome: "failed",
    failureCode: attempt.failureCode,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    snapshotId: previous?.snapshotId ?? null,
    bytes: previous?.bytes ?? null,
    durationMs: count(attempt.durationMs),
  };
}

/** A step that failed after the commit leaves this run's snapshot saved. It stays named until a run succeeds. */
function savedSnapshot(previous, attempt, now) {
  if (attempt.outcome === "ok") {
    return null;
  }
  return attempt.committed === undefined
    ? previous?.savedSnapshot ?? null
    : { savedAt: now, snapshotId: attempt.committed.snapshotId, bytes: count(attempt.committed.bytes) ?? 0 };
}

/**
 * Builds the next status from the previous one and this run's attempts. A
 * destination not attempted this run (the local backup failed first) keeps its
 * previous entry; one no longer configured is dropped. A failure keeps the
 * last success's time, snapshot id, and size, so a rollback or a stalled
 * destination stays visible. `local` and each attempt are the unions in
 * backup-status.d.mts. The file holds the first MAX_STATUS_DESTINATIONS of
 * `configuredIds`; `onDropped` is told the rest.
 */
export function buildStatus({ previous, now, local, attempts, configuredIds, problems = [], onDropped }) {
  const keptIds = configuredIds.slice(0, MAX_STATUS_DESTINATIONS);
  if (configuredIds.length > keptIds.length) {
    onDropped?.("destinations", configuredIds.slice(MAX_STATUS_DESTINATIONS));
  }
  const destinations = {};
  for (const id of keptIds) {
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
  const drills = Object.fromEntries(keptIds.filter((id) => previous?.drills?.[id] !== undefined).map((id) => [id, previous.drills[id]]));
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    updatedAt: now,
    run: { problems: [...new Set(problems)] },
    local: {
      ...mergeTarget(previous?.local, local, now),
      savedSnapshot: savedSnapshot(previous?.local, local, now),
      mode: local.outcome === "ok" ? local.mode : previous?.local?.mode ?? null,
      outageMs: local.outcome === "ok" ? count(local.outageMs) : previous?.local?.outageMs ?? null,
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
export function recordDrillRun({ previous, now, id, outcome, failureCode = null, snapshotId = null, onDropped }) {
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
  // The newest drills, should a long run of drills with no backup between them name more IDs than the file holds.
  return { ...previous, drills: newestEntries("drills", { ...previous.drills, [id]: drill }, "lastRunAt", onDropped) };
}

/** status.json as lines an operator can read; `now` is in milliseconds. */
export function formatStatus(status, now) {
  const age = (iso) => {
    const ahead = isAheadOfClock(iso, now);
    const minutes = ahead ? Math.ceil((Date.parse(iso) - now) / 60_000) : Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
    const [value, unit] = minutes < 60 ? [minutes, "min"] : minutes < 48 * 60 ? [Math.floor(minutes / 60), "h"] : [Math.floor(minutes / 1440), "days"];
    return `${iso} (${value} ${unit} ${ahead ? "ahead of this clock" : "ago"})`;
  };
  const why = (code) => `${code}: ${FAILURE_HINTS[code]}`;
  const target = (name, entry, extra, failed = "FAILED") => [
    "",
    `${name}: ${attemptedInLatestRun(status, entry) ? "" : "NOT ATTEMPTED in the latest run; its last attempt: "}${entry.lastOutcome === "ok" ? "ok" : `${failed}, ${why(entry.failureCode)}`}`,
    `  last attempt:  ${age(entry.lastAttemptAt)}`,
    `  last success:  ${entry.lastSuccessAt === null ? "never" : `${age(entry.lastSuccessAt)}, ${entry.snapshotId ?? "no snapshot id"}${entry.bytes === null ? "" : `, ${entry.bytes} bytes`}`}`,
    ...extra,
  ];
  const { local } = status;
  const saved = local.savedSnapshot;
  const savedNow = savedInLatestRun(local);
  const stale = local.lastSuccessAt === null || now - Date.parse(local.lastSuccessAt) > STALE_AFTER_MS;
  const lines = [`Last backup run: ${age(status.updatedAt)}`];
  for (const problem of status.run.problems) {
    lines.push(`Problem with the run, ${problem}: ${RUN_PROBLEM_HINTS[problem]}`);
  }
  if (local.lastSuccessAt !== null && isAheadOfClock(local.lastSuccessAt, now)) {
    lines.push("WARNING: the last local success is dated in the future, so its age is not known: this clock is wrong, or it was when that backup ran.");
  }
  if (stale) {
    lines.push(
      `WARNING: no local backup has succeeded in the last ${STALE_AFTER_MS / 3_600_000} hours.` +
        (saved === null ? "" : ` A run that then failed did save ${saved.snapshotId} at ${age(saved.savedAt)}.`),
    );
  }
  lines.push(
    ...target("Local snapshot", local, [
      ...(saved === null ? [] : [`  saved since:   ${age(saved.savedAt)}, ${saved.snapshotId}, ${saved.bytes} bytes, by a run that then failed`]),
      ...(local.mode === null ? [] : [`  method:        ${local.mode}${local.outageMs === null ? "" : `, chat stopped for ${local.outageMs} ms`}`]),
      ...(local.onlineFallback === null ? [] : [`  fallback:      not taken online, ${why(local.onlineFallback)}`]),
    ], savedNow === null ? "FAILED" : `FAILED after saving ${savedNow.snapshotId}`),
  );
  const ids = [...new Set([...Object.keys(status.destinations), ...Object.keys(status.drills ?? {})])];
  for (const id of ids) {
    const entry = status.destinations[id];
    const drill = status.drills?.[id];
    const drillLines =
      drill === undefined
        ? []
        : [
            `  restore drill: ${drill.lastOutcome === "ok" ? "passed" : `FAILED, ${why(drill.failureCode)}`} at ${age(drill.lastRunAt)}`,
            `  drill passed:  ${drill.lastPassedAt === null ? "never" : `${age(drill.lastPassedAt)}, ${drill.lastPassedSnapshotId}`}`,
          ];
    lines.push(
      ...(entry === undefined
        ? ["", `Destination ${id}: no upload recorded`, ...drillLines]
        : target(`Destination ${id}`, entry, [`  verified:      ${entry.lastVerifiedAt === null ? "never" : age(entry.lastVerifiedAt)}`, ...drillLines])),
    );
  }
  return `${lines.join("\n")}\n`;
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
