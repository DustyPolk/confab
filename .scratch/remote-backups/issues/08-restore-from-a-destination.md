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
| `scripts/lib/backup-status.mjs`, `backup-run.mjs` | `recordVerification`, `recordDrillPassed`; `withStopSignals` under `withBackupLock`. |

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
- **No ping and no failure record for the drill.** `status.json` has no field for a drill failure
  (its schema is Phase 5), so a failed drill exits non-zero and the systemd unit fails. A passing
  drill sets only the destination's `lastVerifiedAt` and leaves `updatedAt` alone.
- **`restoreSnapshot`** takes `snapshotDir`, `heldLock`, and `signal`. A signal that arrives before
  the restore's first live change stops it; after that the existing rollback logic runs to its end.
- **SIGKILL** during the integrity pass (synchronous hashing) can leave the lock and a staging
  directory. The next restore or drill removes `.staging-remote-*` under the lock; the stale lock is
  issue 02.

## Not done

- `lastVerifiedAt` is shared between the nightly read-back and the drill; Phase 5 may want two fields.
- The restore's live transaction on a signal is not tested at a chosen moment; the unit tests cover
  the pre-write abort, and the Docker test stops it during the download.
- The listing of a very large repository reads the whole snapshot list (capped at 16 MiB).
- Item 3 and 5 of issue 07.

## Evidence

Unit: `remote-restore.test.ts`, `remote-fetch.test.ts` (fake restic runner), `remote-run.test.ts`,
`restic-commands.test.ts`, `backup-run.test.ts`, `backup-status.test.ts`, `destination-config.test.ts`,
`backup-verify-units.test.ts`. Docker: `pnpm test:backup-restore` (hostile snapshots, drill, signals,
restore on a host with no stack) and `pnpm test:backup-remote`. See the commit messages for the
mutation checks.
