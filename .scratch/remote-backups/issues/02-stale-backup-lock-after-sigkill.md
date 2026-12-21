# A backup killed with SIGKILL leaves `.backup.lock`, and every later backup refuses to run

Status: needs-triage

Found while fixing review finding S1 (`feature/backup-destinations`).

## What happens now

SIGINT and SIGTERM release the lock (S1 fix). SIGKILL cannot be caught: systemd sends it after
`TimeoutStopSec=2min`, and the OOM killer or a power loss do the same. `.backup.lock` then stays
behind, and every later backup and restore refuses to start until an operator removes it. The
lock-held message now names the lock's pid. It says to check
`systemctl status confab-backup.service` and `ps -o pid,lstart,args -p <pid>`, then `rm` the lock.
A SIGKILL during an upload also leaves that restic container running until its step ends (`--rm`
removes it then). The restic repository lock it holds expires after 30 minutes, because the
container's hostname is random, so restic's same-host dead-pid check never matches.

## Why automatic stale-lock detection was not done

"Is the pid in the lock file dead?" is not safe enough alone. Pids are reused, the lock file may
come from a run in another pid namespace (a container), and a wrong "stale" verdict lets two runs
write the same snapshot directories and `status.json`. A safe design needs more than the pid: for
example the boot id (`/proc/sys/kernel/random/boot_id`) plus the process start time
(`/proc/<pid>/stat` field 22) recorded in the lock, and a refusal whenever any of them cannot be
read. That is not small, and it is not certainly safe without its own tests, so S1 left it out.

## To decide

- Record boot id and process start time in the lock, and treat a lock as stale only when the boot id
  differs or the pid's start time does not match.
- Or keep the manual step and make the systemd unit's `ExecStartPre` print the lock-held help.
- Optionally label restic containers (`--label confab.backup=<run id>`), so a later run can remove a
  killed run's leftovers.

## Decided in review 5 of issue 08 (`feature/backup-remote-restore`)

A drill killed with SIGKILL (systemd's escalation after `TimeoutStopSec`, or a power loss) left the
lock, and every 03:00 backup failed until someone removed it. So part of this is now done, for the
drill only:

- The lock records `bootId` (`/proc/sys/kernel/random/boot_id`), `pidNamespace`
  (`/proc/self/ns/pid`) and `processStart` (`/proc/<pid>/stat` field 22) beside `pid`.
- A holder is "gone" only with proof: another boot id, or, in the same boot and pid namespace, no
  process with that pid and start time (or a zombie). A lock without those fields (an older
  version), from another pid namespace, or where `/proc` cannot be read is never judged gone.
- A backup, restore or drill takes over the lock of a drill that is gone. The file is renamed aside,
  compared with what was judged, and put back if another run replaced it meanwhile. A drill changes
  no live state, so nothing it left needs an operator; its staging directory is removed by the next
  run as before.
- A killed backup's or restore's lock is still never taken over: live state may be mid-change (a
  restore may have left its safety copy, see issue 08 review 5 M1). The lock-held message now names
  `confab-backup.service`, `confab-backup-verify.service`, `scripts/backup.mjs`,
  `scripts/restore.mjs` and `scripts/backup-verify.mjs`, and points to "An interrupted restore".

Still open: the same identity check could tell an operator for certain that a backup's or restore's
holder is gone (and say so in the message) without removing the lock. Not done.
