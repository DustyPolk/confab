# `backup:init-destination` does not take the backup lock

Status: needs-triage

Noticed while fixing review findings Q2 and S10 (`feature/backup-destinations`).

`pnpm backup:init-destination <ID>` uses the same restic cache directory
(`<CONFAB_BACKUP_DIR>/.restic-cache/<ID>`) as a nightly run, but it does not take `.backup.lock`.
An init started while the timer's backup is uploading to the same destination runs restic against
the same repository and cache at the same time. restic's own repository lock keeps the repository
consistent, so the likely worst case is one of the two failing with `repository_locked`. Taking the
backup lock in init (through `withBackupLock`, which also gives it clean SIGINT handling) would rule
out the overlap. Init also runs no signal-aware abort today: Ctrl-C during `restic init` leaves the
container to finish its step.
