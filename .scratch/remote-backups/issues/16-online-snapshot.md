# 16: Online snapshot for pnpm backup

Status: done (Phase 4 of `.scratch/remote-backups/PLAN.md`), awaiting review

Branch `feature/backup-online`. Builds on issue 14 (the backup contract and the R2 delete grace).

## What was built

- `scripts/online-snapshot-helper.mjs` runs in a short-lived helper container and takes the snapshot
  with `VACUUM INTO`; `scripts/lib/online-snapshot.mjs` is the host side (settings, the rules that
  decide whether to try, the container, the report check); `scripts/backup.mjs` chooses between
  online and stop-and-copy and falls back in the same run.
- Manifest version 2 (`capture` replaces `quiescence`); version 1 still reads.
- Four status codes (`online_impossible`, `online_budget_exceeded`, `reference_missing`,
  `online_check_failed`) and `local.onlineFallback` in `status.json`.
- `pnpm test:backup-online` and a CI job `backup-online`. `pnpm test:backup-restore` runs with
  `CONFAB_BACKUP_MODE=quiesced`, since it tests the stop-and-copy method.
- Docs: `docs/deployment.md` "Online backups", ADR 0009 addendum, SECURITY.md, `env/backup.env.example`,
  `confab-backup.service` (`TimeoutStartSec=6h`), CHANGELOG, GLOSSARY ("Online snapshot").

## Differences from the plan, and why

See the closing report of the run; the short list is: the helper mounts the SQLite directory
writable (a read-only mount fails with `unable to open database file`); a fourth code
`online_check_failed`; `local.onlineFallback`; `r2/lock` is copied so a snapshot with no objects still
has an `r2/` file; the manifest records `liveGraceSecondsAfterCopy`, `copyElapsedMs`, and
`objects.requiredMissingLegacy`; monotonic time measures the copy; the helper image is pulled once if
the host lacks it.

## Left open

- The helper cannot be proved safe on a file system the allowlist does not name; those fall back.
- A copy that outlasts the grace is tested with a clock in unit tests, not in Docker.
- A Docker older than 26 falls back (no `volume-subpath`).
- Real cloud destinations remain unverified (issue 01).
- The review of this branch left two items open: the helper image pinned by digest, and a hostile
  helper's `0700` directory in the staging tree (issue 17).
