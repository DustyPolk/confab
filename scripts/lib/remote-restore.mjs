// The decisions a restore from a backup destination makes about data that
// came from a repository someone else may control: which snapshot a
// `confab-id` tag names, whether the disk can hold it, whether the downloaded
// tree has exactly the expected shape, and how untrusted text is shown. Pure:
// scripts/lib/remote-fetch.mjs does the I/O.

import { escapeCharacter } from "./backup.mjs";

export const CONFAB_ID_TAG_PREFIX = "confab-id:";
/** The disk must hold the manifest's bytes plus this much. */
export const SPACE_MARGIN = 1.1;
/** Most problems or lines printed from one untrusted list. */
export const MAX_PRINTED = 8;

const NIGHTLY_ID_PATTERN = /^nightly-\d{4}-\d{2}-\d{2}$/;
const WEEKLY_ID_PATTERN = /^weekly-\d{4}-W\d{2}$/;

/**
 * Text from a repository, safe to print: printable ASCII only (anything else,
 * control characters and terminal escapes included, is written as its `\u`
 * escape) and at most `max` characters.
 */
export function sanitizeText(value, max = 120) {
  const text = String(value).replace(/[^\x20-\x7e]/gu, escapeCharacter);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** Several lines of text that may carry untrusted parts: each line sanitised and capped, and at most `maxLines` of them. */
export function sanitizeBlock(text, { maxLines = 40, maxLine = 300 } = {}) {
  const lines = String(text).split("\n");
  const shown = lines.slice(0, maxLines).map((line) => sanitizeText(line, maxLine));
  if (lines.length > maxLines) {
    shown.push(`(${lines.length - maxLines} more lines not shown)`);
  }
  return shown.join("\n");
}

/** The first MAX_PRINTED of a list of untrusted problems, sanitised, with a count of the rest. */
export function printableProblems(problems) {
  const shown = problems.slice(0, MAX_PRINTED).map((problem) => sanitizeText(problem, 160));
  if (problems.length > MAX_PRINTED) {
    shown.push(`and ${problems.length - MAX_PRINTED} more`);
  }
  return shown;
}

/** The snapshot id a restic snapshot's tags name: exactly one well-formed `confab-id:nightly-...` tag, else null. */
export function idFromTags(tags) {
  const named = tags.filter((tag) => tag.startsWith(CONFAB_ID_TAG_PREFIX));
  if (named.length !== 1) {
    return null;
  }
  const id = named[0].slice(CONFAB_ID_TAG_PREFIX.length);
  return NIGHTLY_ID_PATTERN.test(id) ? id : null;
}

/** Newest first; a snapshot without a usable time sorts last; equal times order by restic id. */
function newestFirst(a, b) {
  const timeA = a.time === null ? -Infinity : Date.parse(a.time);
  const timeB = b.time === null ? -Infinity : Date.parse(b.time);
  if (timeA !== timeB) {
    return timeB - timeA;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The snapshots `--list` shows: each Confab snapshot with a usable restic id
 * and exactly one well-formed id tag, newest first. `skipped` counts the rest
 * (entries a hostile or damaged repository may hold), which are not shown.
 */
export function describeCatalog(entries) {
  const usable = [];
  let skipped = 0;
  for (const entry of entries) {
    const id = idFromTags(entry.tags);
    if (entry.id === null || id === null || !entry.tags.includes("confab")) {
      skipped += 1;
    } else {
      usable.push({ ...entry, confabId: id });
    }
  }
  usable.sort(newestFirst);
  return {
    snapshots: usable.map((entry) => ({
      id: entry.confabId,
      time: entry.time,
      resticId: entry.id.slice(0, 8),
      host: entry.hostname === null ? null : sanitizeText(entry.hostname, 64),
      resticSnapshot: entry.id,
    })),
    skipped,
  };
}

/**
 * Chooses the restic snapshot that holds `requestedId`. A destination holds
 * only nightly snapshots (weekly ones are local promotions of a nightly one
 * and are never uploaded), so a weekly id is refused with the way forward.
 * More than one snapshot with the tag is possible after a re-upload of the
 * same date; the newest wins and the others are named by short restic id.
 *
 * @returns {{ ok: true, chosen: { resticSnapshot: string, time: string | null }, others: string[] }
 *   | { ok: false, code: string, message: string }}
 */
export function selectSnapshot(entries, requestedId) {
  if (WEEKLY_ID_PATTERN.test(requestedId)) {
    return {
      ok: false,
      code: "weekly_not_uploaded",
      message:
        `${requestedId} is a weekly snapshot, and weekly snapshots are never uploaded: a destination holds the nightly-... ids. ` +
        "Run with --list and restore the nightly snapshot from that week.",
    };
  }
  const matching = entries
    .filter((entry) => entry.id !== null && entry.tags.includes("confab") && idFromTags(entry.tags) === requestedId)
    .sort(newestFirst);
  if (matching.length === 0) {
    return { ok: false, code: "snapshot_not_found", message: `The destination has no snapshot tagged ${requestedId}. Run with --list to see what it holds.` };
  }
  const [chosen, ...rest] = matching;
  return { ok: true, chosen: { resticSnapshot: chosen.id, time: chosen.time }, others: rest.map((entry) => entry.id.slice(0, 8)) };
}

/** The newest snapshot with a well-formed id tag, or null: what the drill restores. */
export function newestSnapshot(entries) {
  const { snapshots } = describeCatalog(entries);
  return snapshots.length === 0 ? null : snapshots[0];
}

/**
 * Bytes a restore needs on disk: the manifest's file sizes plus SPACE_MARGIN,
 * or null when the sizes do not add up to a number a disk could hold (the
 * manifest passed validation, but this is the guard that the sum is usable).
 */
export function requiredBytes(expectedFiles) {
  let total = 0;
  for (const file of expectedFiles) {
    total += file.size;
  }
  const needed = Math.ceil(total * SPACE_MARGIN);
  return Number.isSafeInteger(needed) ? needed : null;
}

/**
 * Whether the disk can hold the download.
 *
 * @returns {{ ok: true } | { ok: false, needed: number | null, free: number }}
 */
export function spaceVerdict({ needed, free }) {
  return needed !== null && needed <= free ? { ok: true } : { ok: false, needed, free };
}

/**
 * Checks the shape of a downloaded tree from what is on disk, before any file
 * is read: the staging root holds exactly `snapshot/`, and that holds exactly
 * `manifest.json` (a regular file), `data/` and `config/` (directories). Each
 * argument is a list of `{ name, type }`, type being `file`, `dir`, or
 * `other` (a link, a device, a socket). Returns problem counts, never names.
 *
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function checkStagedLayout({ root, snapshot }) {
  const problems = [];
  const exactly = (entries, expected, where) => {
    const names = entries.map((entry) => entry.name);
    const wrong = entries.filter((entry) => !expected.has(entry.name)).length;
    const missing = [...expected.keys()].filter((name) => !names.includes(name)).length;
    if (wrong > 0) problems.push(`${wrong} unexpected entr(ies) in ${where}`);
    if (missing > 0) problems.push(`${missing} expected entr(ies) missing from ${where}`);
    for (const entry of entries) {
      if (expected.has(entry.name) && entry.type !== expected.get(entry.name)) {
        problems.push(`${entry.name} in ${where} is not a ${expected.get(entry.name) === "dir" ? "directory" : "regular file"}`);
      }
    }
  };
  exactly(root, new Map([["snapshot", "dir"]]), "the download root");
  if (!problems.some((problem) => problem.includes("download root"))) {
    exactly(snapshot, new Map([["manifest.json", "file"], ["data", "dir"], ["config", "dir"]]), "the snapshot");
  }
  return { ok: problems.length === 0, problems };
}

/** Most snapshots `--list` prints. */
export const MAX_LISTED = 200;

/**
 * The text `--list` prints for a destination: one line per snapshot, newest
 * first, and a note for what was left out. Built from validated fields only.
 */
export function formatCatalog(destinationId, { snapshots, skipped }) {
  if (snapshots.length === 0) {
    return `Destination ${destinationId} holds no Confab snapshots.${skipped > 0 ? ` (${skipped} entries were skipped: no usable id tag.)` : ""}\n`;
  }
  const lines = [`Snapshots in destination ${destinationId}, newest first:`, "  ID                      CREATED                   RESTIC    HOST"];
  for (const row of snapshots.slice(0, MAX_LISTED)) {
    lines.push(`  ${row.id.padEnd(22)}  ${(row.time ?? "unknown").padEnd(24)}  ${row.resticId}  ${row.host ?? "unknown"}`);
  }
  if (snapshots.length > MAX_LISTED) {
    lines.push(`  and ${snapshots.length - MAX_LISTED} more not shown`);
  }
  if (skipped > 0) {
    lines.push(`${skipped} entries were skipped: no usable confab-id tag.`);
  }
  lines.push("", `Restore with: node scripts/restore.mjs --from ${destinationId} --snapshot <ID>`);
  return `${lines.join("\n")}\n`;
}
