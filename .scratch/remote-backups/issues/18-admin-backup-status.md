# 18: Backup status for Admins (Phase 5 of `.scratch/remote-backups/PLAN.md`)

Status: done on `feature/backup-status`, first review's findings fixed, awaiting a second review

## Built

- `status.json` version 2 (issue 06), defined once in `src/shared/backup-status.ts`.
- `POST /api/internal/backup-status`, `GET /api/admin/backup-status`, Migration 24.
- Caddy answers 404 for `/api/internal/*`.
- The backup run and the restore drill post the status they recorded from a throwaway container.
- The Workspace settings page's Backups section, and `pnpm backup:status`.

## Where this differs from the plan

- Migration 24, not 21.
- The body limit is 16 KiB, not 4 KiB: the largest file the scripts can write is about 12 KiB.
- `status.json` holds at most 16 destinations and 16 drills.
- The restore drill posts too, since it writes `status.json`.
- Every refusal is a 404 for every method, so the route is matched ahead of the route table.
- `TimeoutStopSec` in the shipped unit is 150 s, not 2 min.

## Settled in the first fix round

- Caddy refuses any path with a dot segment. Its path rule alone could be got around
  (`/a%2fb/../api/internal/backup-status`), which left the Worker's `X-Confab-Client-Ip` check as the
  only guard besides the token. The smoke tells the two 404s apart by Caddy's `Via` header.
- A run posts the status it holds in memory, on the container's standard input. When `status.json`
  cannot be written the Admin sees the failure, not the last success. An unexpected error before the
  run records anything is recorded and posted as a failure.
- Durations are clamped, the run is timed on the monotonic clock, and the one writer of `status.json`
  refuses what the parser would.
- `local.savedSnapshot` names a snapshot that was saved before a later step failed, with its own time.
  A version 1 file's id after a failed local step is dropped, since it may be paired wrongly.
- The page loads again every 5 minutes while visible and on a return to it; ages follow the server's
  time. A last success more than 5 minutes ahead of the server is a warning.
- The start-timeout sum counts the post's image check and pull in both modes (173 minutes at the
  defaults with a token).
- A report is not shown while the token hash is unset, and a restored database shows its old report
  until the next post (documented, not changed).
- Backslash spellings needed no rule: Caddy sends a backslash on as `%5C`, which the Worker does not
  read as a separator. The smoke checks them.

## Left open

- A run that fails before it takes the lock (no Docker, no `workerd` container, a held lock) records
  and posts nothing, as before. The page shows the last report growing old, and the ping reports it.
- A destination's budget is still measured on the wall clock (`uploadToDestination`), so a clock set
  back during an upload lengthens it by as much.

- The throttle counts only requests with the token, so guesses at the token are not slowed. With a
  token of 256 random bits this does not matter; the post script only requires 32 characters.
- A post that fails is in the journal only. The next run posts again, and the Admin page shows the
  report growing old.
- A status token file that is wrong does not change the run's exit status (a failed post never
  does), so under systemd it shows only in the journal.
- With rootless Docker or user-namespace remapping the posting container may not be able to read a
  `0600` token file. Not tested.
