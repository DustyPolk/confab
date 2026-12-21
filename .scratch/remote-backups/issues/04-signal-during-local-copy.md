# SIGTERM during the local stop or copy waits for the blocking docker call to return

Status: needs-triage

Pre-existing, found while fixing review finding S1 (`feature/backup-destinations`).

## What happens

The local phase of `scripts/backup.mjs` stops workerd (`docker stop`) and copies `/data`
(`docker cp`) through `spawnSync`, which blocks the event loop. A SIGTERM that arrives during
those calls is handled only when the call returns. The handler then restarts workerd, removes
staging, records `interrupted`, releases the lock, and exits 143. The copy is bounded by
`CONFAB_BACKUP_COPY_TIMEOUT_MS` and the stop by the grace period. A copy that takes longer than the
unit's `TimeoutStopSec=2min` after the signal still ends in SIGKILL with workerd stopped and the lock
left (see issue 02).

## Possible fix

Run `docker stop` and `docker cp` asynchronously, like the restic runs. An abort then kills the
`docker cp` client, waits for it to exit, and goes on to the restart. The copy path is shared with
the restore scripts (`scripts/lib/ops.mjs`), so this is a change to the shared ops layer with its own
tests, not part of the destination work.
