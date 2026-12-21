# 08: Restore from a backup destination, and the weekly restore drill (Phase 2)

Status: ready-for-human

Branch `feature/backup-remote-restore`, stacked on `feature/backup-destinations` (Phase 1). Plan:
`.scratch/remote-backups/PLAN.md`, "Phase 2".

## What it is

An operator who lost the host or the local snapshots can list what a destination holds and restore
one snapshot, and a weekly drill proves the newest snapshot restores. A snapshot from a destination is
untrusted and passes exactly the same validation as a local one before anything live changes.

- `node scripts/restore.mjs --from <ID> --list`, and `--from <ID> --snapshot <nightly-id>`.
- `node scripts/backup-verify.mjs --destination <ID>` (`pnpm backup:verify`), with
  `deploy/systemd/confab-backup-verify.{service,timer}` (Sundays 05:00).
- Phase 1 follow-ups 1, 2, 4, 6, 7 (issue 07).

## Shape

| Module | Role |
| --- | --- |
| `scripts/lib/restic-commands.mjs` | New `catalog`, `dumpManifest`, `restore` commands (`{ stage: "fetch", args, reader }`); the `ls` reader counts links and devices and flags a listing cut at its limit; the `/restore` mount; `download_failed`. |
| `scripts/lib/restic.mjs` | `makeStepRunner` (budget and abort for every step, shared with the upload); `runRestic` stops a run whose reader answers `false` (`output_limit`). |
| `scripts/lib/remote-restore.mjs` | Pure: tag-to-id, snapshot selection, space verdict, staged-layout check, text sanitising, listing text. |
| `scripts/lib/remote-fetch.mjs` | `withFetchedSnapshot` (probe, catalog, manifest dump and validation, space, listing, download, layout check, hand-over, removal), `listDestination`. Takes the restic session as an argument, so tests use a fake runner. |
| `scripts/lib/remote-run.mjs` | One destination's settings (`only`), the data volume with or without a stack, the image, the lock, the signals. Shared by both commands. |
| `scripts/lib/restore-preflight.mjs` | The restore's checks before anything live changes, moved out of `restore.mjs` and used by both the restore and the drill. |
| `scripts/lib/backup-status.mjs`, `backup-run.mjs` | `recordDrillRun`, `recordDrill` (the `drills` record); `withStopSignals` under `withBackupLock`. |

## Decisions that differ from, or add to, the plan

- **Fresh host.** Phase 1's loader found the data volume from the running workerd container. A restore
  on a new host has none, so `locateDataRoots` adds Docker's storage root (`docker info`) as a
  forbidden root when no container is found. The compose validator forces a named volume, so that
  is where the volume will live. Containment checks are not weakened.
- **Only the named destination is read.** `parseDestinations(..., { only })` ignores the list and
  other destinations' variables, but still flags that destination's own unknown keys and a bad
  `CONFAB_RESTIC_IMAGE`.
- **Order.** Manifest, then free space, then the listing, then the download. Space comes before the
  listing so a manifest that lies about its size is refused by the cheaper check.
- **The manifest file's size** comes from restic's listing: the dump drops the trailing newline.
  The staged `manifest.json` is compared with the dumped one after the download. (A first version
  compared against the dump's length and refused every real manifest; found while writing the
  Docker case, fixed in its own commit.)
- **Weekly ids** are refused with the nightly route: weekly snapshots are never uploaded.
- **Listing takes no lock** and writes only restic's cache. Restore and the drill take the backup lock.
  Every restic read passes `--no-lock` (review 4, finding 6).
- **The drill has its own record** in `status.json`, `drills` (review 4, finding 4). It no longer
  touches `lastVerifiedAt`, which stays the nightly read-back's, nor `updatedAt`. There is still no
  ping for the drill.
- **`restoreSnapshot`** takes `snapshotDir`, `signal`, and a transaction (`before`/`live`/`done`).
  A signal before the first live change stops it. After that the restore runs to its end or its
  rollback, then exits 128 plus the signal (review 4, finding 1).
- **SIGKILL** during the integrity pass (synchronous hashing) can leave the lock and a staging
  directory. The next restore or drill removes `.staging-remote-*` under the lock; the stale lock is
  issue 02.

## Not done

- The listing of a very large repository reads the whole snapshot list (capped at 16 MiB).
- Item 3 and 5 of issue 07.

## Evidence

Unit: `remote-restore.test.ts`, `remote-fetch.test.ts` (fake restic runner), `remote-run.test.ts`,
`restic-commands.test.ts`, `backup-run.test.ts`, `backup-status.test.ts`, `destination-config.test.ts`,
`backup-verify-units.test.ts`. Docker: `pnpm test:backup-restore` (hostile snapshots, drill, signals,
restore on a host with no stack) and `pnpm test:backup-remote`. See the commit messages for the
mutation checks.

## Review 4 (at `d0e2509`, "fix first"): findings and what was done

Head after the fixes: see the branch. Each fix is its own commit; the commit messages carry the
mutation checks.

1. **Ctrl-C during a live restore could leave chat down.** Reproduced with the reviewer's harness
   before the fix. A SIGINT to the process group 700 ms into the data swap left workerd Created.
   At 1200 ms Caddy was Created while the rollback said "previous stack is running again". At
   2000 ms a safety directory was left, and every later restore refused. During `compose up` there
   was a false success line. On a fresh host a SIGINT during `compose create` left a Created
   container and a volume. Root cause: spawnSync ran docker in node's process group, so the terminal
   signal killed the docker client mid-step. Fix (`1f49903`):
   - every docker call of a restore runs in its own session (`ops.runChildrenInOwnSession`), local
     and `--from`;
   - the local restore takes the lock through `withBackupLock`, with the same signal handling as
     `--from`;
   - rollbacks report success only after every service that ran before runs and health passes;
   - the swap commits by renaming `.confab-restore-old` to `.confab-restore-done`; a leftover
     `-old` is rolled back by the next restore; finalize is idempotent;
   - labelled data helpers that a killed client left are removed;
   - a fresh-host restore that fails before the swap removes what its `compose create` made.
   Docker cases (`e2a98e6`, red there, green after): SIGINT and SIGTERM to the group during stop,
   swap, up, health, and finalize, for `--from` and local. Each ends with exit 130/143, chat
   healthy, `/data` wholly the snapshot's, and nothing left. Also: a fresh host whose swap fails,
   and a fresh host with SIGINT during create.
2. **Repository text reached the terminal raw.** `validateManifest` now refuses any key or string
   holding a C0/C1 control, DEL, a format or bidi control, a separator, a BOM, or a lone surrogate.
   Printed identifiers must match the backup's own forms. The logger and `--list` make every line
   printable (`64d11fc`). There is a unit test per string field and key, and a Docker
   hostile-manifest case asserting no control byte in restore, `--list`, or drill output.
3. **The drill could stop the nightly backup.** The backup always wins: a backup or restore asks a
   live drill to give way (`.drill-yield-request`) and waits up to 5 min. The drill stops within a
   second or after the file it is hashing, records nothing, and exits 75. A drill that finds the
   lock held exits 75 at once. The unit gets `SuccessExitStatus=75` and `After=confab-backup.service`
   (`4a4a1c7`). Real-process unit tests, plus a Docker case: a backup during a drill's download
   succeeds and the drill exits 75.
4. **A failing drill was invisible in `status.json`.** New `drills` record per destination,
   written under the lock, validated by `parseStatus`, and kept by `buildStatus`. The closed code
   table gains the fetch refusals, and a drill can record `download_failed`. The false docs
   sentence is replaced (`4a4a1c7`). Issue 06 is not folded in: it is a run-level schema question
   for Phase 5.
5. **A root restore or drill failed on lchown.** restic 0.20.0 has no option to skip ownership. It
   ignores lchown EPERM only for euid > 0. The restore step now accepts exit 1 only when every
   error is an `lchown /restore/...: operation not permitted` and restic's count matches. Hardening
   is unchanged (`2eeabb9`). Docker: a shim runs restic as `--user 0:0` with `--cap-drop ALL`
   kept, adding DAC_OVERRIDE and FOWNER to stand in for root's ownership. restic exits 1 with 30
   lchown errors; the drill passes, and fails with `download_failed` at the previous commit. The
   staged owner does not matter (see the commit).
6. **Read-only commands took a lock.** probe, catalog, dump, ls, and restore pass `--no-lock`
   (`2eeabb9`). Docker: a repository with a 0555 `locks` directory lists and passes the drill.
   Done by hand: locking `snapshots` fails on it, and `--no-lock` succeeds.
8. **The space check trusted the repository's sizes.** The download is measured every 2 s. Past
   the checked total plus two blocks a file and 64 MiB, it is stopped and refused
   (`a0e12cc`). Unit-tested. A Docker repository whose content exceeds its declared sizes is not
   buildable with restic's tools: issue 09.
9. **CI.** A `backup-restore` job runs `scripts/test-backup-restore.mjs` with a 45-minute timeout.
   It builds the image, and the test pulls Caddy when it is missing (`42bb262`).

