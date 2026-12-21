# 18: Backup status for Admins (Phase 5 of `.scratch/remote-backups/PLAN.md`)

Status: done on `feature/backup-status`, awaiting review

## Built

- `status.json` version 2 (issue 06), defined once in `src/shared/backup-status.ts`.
- `POST /api/internal/backup-status`, `GET /api/admin/backup-status`, Migration 24.
- Caddy answers 404 for `/api/internal/*`.
- The backup run and the restore drill post the file from a throwaway container.
- The Workspace settings page's Backups section, and `pnpm backup:status`.

## Where this differs from the plan

- Migration 24, not 21.
- The body limit is 16 KiB, not 4 KiB: the largest file the scripts can write is about 12 KiB.
- `status.json` holds at most 16 destinations and 16 drills.
- The restore drill posts too, since it writes `status.json`.
- Every refusal is a 404 for every method, so the route is matched ahead of the route table.
- `TimeoutStopSec` in the shipped unit is 150 s, not 2 min.

## Left open

- The throttle counts only requests with the token, so guesses at the token are not slowed. With a
  token of 256 random bits this does not matter; the post script only requires 32 characters.
- A post that fails is in the journal only. The next run posts again, and the Admin page shows the
  report growing old.
- A status token file that is wrong does not change the run's exit status (a failed post never
  does), so under systemd it shows only in the journal.
- With rootless Docker or user-namespace remapping the posting container may not be able to read a
  `0600` token file. Not tested.
