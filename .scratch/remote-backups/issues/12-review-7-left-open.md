# Review 7 of issue 08: what was left open

Status: needs-triage

Found while fixing review 7 (`feature/backup-remote-restore`). Not done in that round.

## An empty split is called incomplete when workerd exited non-zero

The nightly backup commits a `split` whose safety copy is empty (the restore stopped right after
`mkdir`, so `/data` is complete). But when `workerd` is stopped with a non-zero exit code, the
backup reads only the state (`readRestoreState`), which is `split`. It fails with "/data is not
complete. Do not start workerd before you resolve it", which is wrong for an empty copy. The
backup is still refused, as it was before review 7. Fix: report the empty copy from the
restore-state helper as well (for example a `copy-empty` line), and use the empty-copy message
there.

## No space check on a host with no workerd

The free-space check runs only when a `workerd` container exists. On a new host the restore
creates the volume, so `/data` is empty and the old data needs no room. A copy that runs out of
space there is rolled back by the fix for M1 (the incomplete copy is deleted first), so nothing is
lost. But the operator gets ENOSPC from the copy instead of the figures up front.

## ENOSPC is modelled on tmpfs only

The crash matrix injects ENOSPC at `mkdir`, `cp` and the marker's `printf`, and the real cases run
on tmpfs. There, `rename(2)` never fails for lack of space. On ext4 and similar file systems,
renaming an entry into a directory can need a new directory block when that directory grows.
`.confab-restore-old` and `.confab-restore-done` start empty and receive only `/data`'s top-level
entries (a handful), so one block holds them. Moving them back into `/data` fills slots that
existed before. No test runs this on a full ext4 or xfs volume.

## The swapped roll-back on a full disk leaves chat stopped

When the health check after a restore fails and the roll-back cannot write its marker
(`undoing`) for lack of space, it moves nothing. `/data` keeps the restored data, complete, and
chat stays stopped until the operator frees space and runs `--roll-back-to-safety-copy`. This is
the decision recorded in issue 08 (review 7): never delete the restored data to make room. Starting
chat on the restored, unverified data instead would keep chat up, but it would serve a snapshot
whose health check failed. That trade-off is open for review.

## The suite's helper filter has no failing case

`dataHelperContainers()` in `scripts/test-backup-restore.mjs` now keeps only helpers whose label
names one of the run's volumes. No test runs a second install's helper next to the suite, so
nothing fails if the filter is widened again.
