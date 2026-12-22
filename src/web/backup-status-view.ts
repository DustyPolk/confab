/**
 * What the Admin's "Backups" section says about a posted status: the plain
 * words for each code, ages measured from the server's time, and the notices
 * that sum a report up. Pure.
 */
import {
  STALE_AFTER_MS,
  attemptedInLatestRun,
  isAheadOfClock,
  savedInLatestRun,
  type BackupStatus,
  type FailureCode,
  type RunProblemCode,
} from "../shared/backup-status";

const ASK_LOG = "The backup log on the server says more.";

/** What happened and what to do, for an Admin who may not run the server. */
export const FAILURE_WORDS: Readonly<Record<FailureCode, string>> = {
  config_invalid: "This destination's settings on the server are not valid. Ask whoever runs the server to correct them.",
  stop_failed: "Chat could not be stopped cleanly to copy the data. Ask whoever runs the server to check that chat is healthy.",
  copy_failed: `The data could not be copied or did not pass its checks. Check the server's free disk space. ${ASK_LOG}`,
  commit_failed: `The backup was taken but could not be saved. Check the server's free disk space. ${ASK_LOG}`,
  safety_copy_pending: "A restore was interrupted and left a safety copy. Whoever runs the server must keep it or discard it before backups succeed again.",
  repository_unreachable: "The destination could not be reached. Check that its storage is online and that the server can connect to it.",
  auth_failed: "The destination refused the server's credentials. The access key may have expired or lost permission.",
  wrong_password: "The server's password does not open this destination. Whoever runs the server must restore the right password file.",
  repository_locked: "The destination is locked by another backup run. If none is running, whoever runs the server must remove the lock.",
  upload_failed: "The upload did not finish. The next run tries again.",
  verify_failed: "The uploaded copy did not pass verification. Do not rely on it: whoever runs the server should check the destination.",
  retention_failed: "The upload succeeded, but old copies could not be removed, so the destination keeps growing.",
  download_failed: "The copy could not be read back from the destination. It may be damaged: whoever runs the server should check it.",
  budget_exceeded: "The destination ran out of time. The connection may be slow, or the time allowed for it too short.",
  image_unavailable: "A program the backup needs could not be downloaded to the server. Check the server's internet access.",
  interrupted: "The run was stopped before it finished, for example by a restart. The next run tries again.",
  snapshot_not_found: "The destination holds no backup. Check that backups are uploading to it.",
  manifest_invalid: "The backup's table of contents in the destination is not valid. Treat this as possible tampering and have the destination checked.",
  not_enough_space: "The server does not have enough free disk space for this step. Free some space.",
  listing_mismatch: "The files in the destination do not match the backup's table of contents. Treat this as possible tampering and have the destination checked.",
  staging_invalid: `The downloaded backup was not laid out as expected. ${ASK_LOG}`,
  snapshot_invalid: `The downloaded backup failed a check that a restore makes, so it may not restore. ${ASK_LOG}`,
  online_impossible: `A backup could not safely be taken while chat was running. ${ASK_LOG}`,
  online_budget_exceeded: "Copying while chat was running took longer than allowed. Whoever runs the server can allow more time.",
  reference_missing: "An uploaded file that a message or avatar refers to is missing on the server. The backup log names it.",
  online_check_failed: `The copy taken while chat was running failed its integrity check. The database may be damaged: have it checked. ${ASK_LOG}`,
  unknown: `The backup failed for a reason it has no name for. ${ASK_LOG}`,
};

export const RUN_PROBLEM_WORDS: Readonly<Record<RunProblemCode, string>> = {
  ping_url_invalid: "The address the server alerts when backups stop (the ping URL) is not valid, so no alert would be sent.",
  settings_invalid: "A backup setting on the server is not valid. The backup log on the server names it.",
};

/** What failed in a run that had already saved its snapshot. Only a pending safety copy has a code of its own. */
export function savedThenFailedWords(code: FailureCode): string {
  return code === "unknown" ? `It may have been removing old snapshots or making the weekly copy. ${ASK_LOG}` : FAILURE_WORDS[code];
}

/** The card for a failed target or restore test says why; the notice only sends the reader there. */
const SEE_BELOW = "What happened is described below.";

export type Tone = "error" | "warning" | "success" | "neutral";

export interface BackupNotice {
  tone: Tone;
  title: string;
  detail: string;
}

export function formatAge(iso: string, nowIso: string): string {
  if (isAheadOfClock(iso, Date.parse(nowIso))) {
    return "in the future";
  }
  const minutes = Math.floor((Date.parse(nowIso) - Date.parse(iso)) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  const relative = new Intl.RelativeTimeFormat("en", { numeric: "always" });
  if (minutes < 60) {
    return relative.format(-minutes, "minute");
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? relative.format(-hours, "hour") : relative.format(-Math.floor(hours / 24), "day");
}

export function formatBackupSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms} ms`;
  }
  return ms < 120_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minutes`;
}

/** Every destination the report says anything about, an upload or a drill. */
export function destinationIds(status: BackupStatus): string[] {
  return [...new Set([...Object.keys(status.destinations), ...Object.keys(status.drills ?? {})])].sort();
}

/**
 * The report summed up, the worst first. A report with nothing wrong gives one
 * success notice. Having no destination is a choice, not a fault, so it is
 * said last and changes nothing else.
 */
export function backupNotices(status: BackupStatus, nowIso: string): BackupNotice[] {
  const errors: BackupNotice[] = [];
  const warnings: BackupNotice[] = [];
  const { local } = status;

  if (local.lastOutcome === "failed") {
    const title = savedInLatestRun(local) === null ? "The last backup failed." : "The last backup saved a snapshot, but a later step failed.";
    errors.push({ tone: "error", title, detail: SEE_BELOW });
  }
  const skipped: string[] = [];
  for (const id of destinationIds(status)) {
    const destination = status.destinations[id];
    if (destination !== undefined) {
      if (!attemptedInLatestRun(status, destination)) {
        skipped.push(id);
      } else if (destination.lastOutcome === "failed") {
        errors.push({ tone: "error", title: `The copy to destination ${id} failed.`, detail: SEE_BELOW });
      }
    }
    const drill = status.drills?.[id];
    if (drill?.lastOutcome === "failed") {
      errors.push({ tone: "error", title: `The restore test of destination ${id} failed.`, detail: SEE_BELOW });
    }
  }

  const saved = local.savedSnapshot;
  const savedDetail = saved === null ? null : `Snapshot ${saved.snapshotId} was saved ${formatAge(saved.savedAt, nowIso)}, by a run that then failed. Ask whoever runs the server to fix what failed.`;
  if (local.lastSuccessAt === null) {
    warnings.push({ tone: "warning", title: "No backup has succeeded yet.", detail: savedDetail ?? "Until one does, there is nothing to restore from." });
  } else if (isAheadOfClock(local.lastSuccessAt, Date.parse(nowIso))) {
    warnings.push({
      tone: "warning",
      title: "The last successful backup is dated in the future.",
      detail: "The server's clock is wrong, or it was when that backup ran, so this page cannot tell how old the backup is. Ask whoever runs the server to check the clock.",
    });
  } else if (Date.parse(nowIso) - Date.parse(local.lastSuccessAt) > STALE_AFTER_MS) {
    warnings.push({
      tone: "warning",
      title: `The last successful backup was ${formatAge(local.lastSuccessAt, nowIso)}.`,
      detail: savedDetail ?? "Backups should run daily. Ask whoever runs the server to check the backup schedule.",
    });
  }
  for (const problem of status.run.problems) {
    warnings.push({ tone: "warning", title: "The latest run had a problem.", detail: RUN_PROBLEM_WORDS[problem] });
  }
  if (skipped.length > 0) {
    warnings.push({
      tone: "warning",
      title: `Not attempted in the latest run: ${skipped.join(", ")}.`,
      detail: "No new copy was sent. What is shown below is from an earlier run.",
    });
  }
  if (local.onlineFallback !== null) {
    const stopped = local.lastOutcome === "ok" && local.outageMs !== null ? ` for ${formatDuration(local.outageMs)}` : "";
    warnings.push({
      tone: "warning",
      title: local.lastOutcome === "ok" ? `The backup succeeded, but chat was stopped${stopped} to take it.` : "The backup also could not be taken while chat was running.",
      detail: FAILURE_WORDS[local.onlineFallback],
    });
  }

  const notices = [...errors, ...warnings];
  if (notices.length === 0) {
    notices.push({ tone: "success", title: "Backups are up to date.", detail: "The latest run succeeded." });
  }
  if (destinationIds(status).length === 0 && (local.lastSuccessAt !== null || saved !== null)) {
    notices.push({ tone: "neutral", title: "Backups are kept on this server only.", detail: "If the server is lost, they are lost with it. Whoever runs the server can add a backup destination." });
  }
  return notices;
}
