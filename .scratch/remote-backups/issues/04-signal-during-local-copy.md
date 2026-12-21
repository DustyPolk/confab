# A signal sent to the backup process alone waits for the blocking stop or copy to return

Status: needs-triage

Pre-existing, found while fixing review finding S1 (`feature/backup-destinations`). Rewritten after
review round 3 (M3, F1), which changed what happens.

## What is true now

The local phase of `scripts/backup.mjs` stops workerd (`docker compose stop`), copies `/data`
(`docker cp`), and starts workerd again through `spawnSync`, which blocks the event loop. SIGINT,
SIGTERM, SIGHUP, and SIGQUIT have handlers for the whole run, so none of them ends the process in the
middle of a call. The handler runs at the next turn of the event loop. `runBackup` checks the signal
after the stop, after the copy and restart, and before it classifies a failure, and each check yields
to the event loop first (`setImmediate`), so a signal that arrived during a call is seen there.

- **The same signal also reaches the docker client** (systemd's `systemctl stop` and its start
  timeout signal every process in the unit's cgroup; a dropped SSH session or a closed terminal
  signals the whole foreground process group). The call ends at once. The run then restarts workerd,
  removes staging, records `interrupted`, releases the lock, sends the `/fail` ping, and exits with
  128 plus the signal number. If the stop client died while workerd was still shutting down,
  `ops.settleAndStartWorkerd` waits up to the grace period plus 10 seconds for it to exit before it
  starts it, then health is checked. `pnpm test:backup-restore` covers SIGHUP to the process group
  during the copy; `pnpm test:backup-remote` covers the cut-short stop with a container that takes
  3 seconds to stop.
- **The signal reaches the node process alone** (`kill <pid>`). The call runs to its end first: the
  stop within the grace period plus 30 seconds, the copy within `CONFAB_COPY_TIMEOUT_SECONDS`
  (default 1 hour). Then the run stops as above. `pnpm test:backup-restore` covers SIGTERM to the
  process during the copy. A process manager that signals only the main process and then SIGKILLs
  it after less time than the copy needs would leave workerd stopped and the lock behind (issue 02).
  The shipped unit does not do that: its default `KillMode=control-group` signals the copy as well.

## Possible fix

Run `docker compose stop`, `docker cp`, and the restart asynchronously, like the restic runs. An
abort then kills the client, waits for it to exit, and goes on to the restart at once in every case.
The copy and stop helpers are shared with the restore scripts (`scripts/lib/ops.mjs`), so this is a
change to the shared ops layer with its own tests.
