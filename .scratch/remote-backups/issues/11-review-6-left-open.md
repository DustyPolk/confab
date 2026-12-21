# Review 6 of issue 08: what was left open

Status: needs-triage

Found while fixing review 6 (`feature/backup-remote-restore`). Not done in that round.

## Durability is argued, not tested with a power cut

The crash matrix stops the helper scripts at every step by exiting the shell, which is what a
SIGKILL or a killed container leaves. A host crash can also lose writes that were not yet on disk.
The scripts run `sync -f /data` after every phase's moves and around every marker write, so the
marker never claims more than the moves made, but no test pulls the power. A test would need a VM
or a device-mapper target that drops unflushed writes (for example `dm-flakey` or `dm-log-writes`).

## A safety copy left by main's restore needs an operator by hand

Main's restore moved entries into `.confab-restore-old` and deleted the copy with `rm -rf` after
health. Neither recorded a phase, so a copy it left may be complete, partial, or partly deleted.
Both commands refuse it, and `docs/deployment.md` ("A safety copy this version cannot read") gives
manual steps. A tool could help, for example one that compares the copy's and `/data`'s top-level
entries with the snapshot the interrupted restore used, but which snapshot that was is recorded
nowhere.

## A failed roll-back leaves chat down

If `--roll-back-to-safety-copy` fails after it stopped `workerd` (a full disk, a name in both
`/data` and the copy), `workerd` stays stopped, because `/data` may be partly moved and starting
chat on it could create entries that then block the roll-back. Chat stays down until the operator
fixes the cause and runs the command again. Decide whether starting `workerd` on such a volume is
ever preferable.
