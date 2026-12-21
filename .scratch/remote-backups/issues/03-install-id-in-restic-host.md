# Put an install id in the restic host so two installs cannot share a retention group

Status: needs-triage

Found as review finding S11 (`feature/backup-destinations`). The minimum is done. The docs say one
repository per install, and init refuses a repository that holds snapshots from another restic host
unless given `--allow-other-install`.

## What is left

The restic host is `confab-<Compose project>`, and the default project is `confab`. Two installs
that both keep the default and point at one repository still get the same host. Init cannot tell
them apart, and `forget` would prune each install's snapshots by the other's counts. The finding's
"better if cheap" option is an install id in the host (for example a random id written once to
`<CONFAB_BACKUP_DIR>/install-id`, giving the host `confab-<project>-<id>`).

## Why it was not done now

It changes the host of every snapshot already uploaded, so the first run after the change starts a
new retention group, and the old snapshots are never pruned by `forget`. It also changes Phase 2's
restore lookup, and a restore on a new host must find the id (it is not in the snapshot today).
That migration needs its own design: keep the old host as an alias for one retention cycle, or record
the id in the manifest.
