# Backup contract views and R2 delete grace (Phase 3)

Status: built in `feature/backup-contract`; not merged. Phase 4 (online backup) is not started. Open: see "Open" below.

## What was built

- Migration 23 (`backup_contract_and_r2_delete_grace`; the plan calls it migration 20, but 20 to 22 were taken):
  - view `backup_contract(version, r2_delete_grace_seconds)`, one row, version 1;
  - view `r2_object_references(object_key, kind, required)` over `attachments`, `users.avatar_object_key` and `pending_avatars`;
  - table `r2_delete_grace` (one row, rewritten from configuration at every start);
  - `failures` and `retry_at` on `attachment_cleanup` and `avatar_cleanup`, with a partial index on `retry_at`.
  It rewrites no table: 16 ms on a 750 MB database (1,000,000 Messages, 100,000 queued deletions).
- Every R2 delete goes through the queues and `deleteQueuedObjectKeys`. A queued key is deleted when `queued_at` is at least the grace old and `r2_object_references` does not list it; the drain takes 100 rows per alarm; a failed delete is retried after the sweep interval, doubling, at most an hour; the alarm is set for the earliest due row.
- Removed the two Worker-side direct deletes (`discardFailedUpload` in `routes/attachments.ts`, `discardFailedAvatarUpload` in `routes/auth.ts`) and `deleteAttachmentObject`.
- Setting `ATTACHMENT_R2_DELETE_GRACE_SECONDS` (default 21600). The name starts with `ATTACHMENT_` because `scripts/lib/compose.mjs` only accepts that prefix (and a few others) in a rendered Caddy environment; a `R2_` name failed the existing test that every env example key stays restorable.
- Docs: ADR 0005 addendum, GLOSSARY (R2 delete grace, Backup contract), `docs/deployment.md` (new section, env row, retry text, migration table 13 to 23), README env table, `env/production.env.example`, CHANGELOG (Added, Changed, Upgrade notes).

## Differences from the plan

- Migration 23, not 20.
- The cleanup queues and the post-commit delete already existed. The grace reuses them instead of adding a new table.
- The view's grace comes from a one-row table written at start, not a constant, so an override stays truthful.
- Added `failures` and `retry_at` (not in the plan) so a permanently failing key cannot starve the queue.
- Alarm: `max(due, now + sweep)` for queued rows; queued rows no longer wake the alarm every 60 s.
- Env name `ATTACHMENT_R2_DELETE_GRACE_SECONDS`.

## Tests

- `test/unit/r2-delete-grace.test.ts`, `backup-contract-migration.test.ts`, `backup-contract-views.test.ts`, `r2-delete-paths.test.ts` (text scan of `src/worker`), `test/integration/backup-contract.test.ts` (every object kind against a bucket listing, grace and restart in workerd).
- Existing tests moved to the grace: `test/integration/avatars.test.ts`, `test/unit/attachment-cleanup.test.ts`.

## Open

- The plan's guess that deleting a missing R2 key succeeds: the R2 docs do not say; the local R2 in the pinned workerd does succeed (test "clears a queued key whose object is already gone" in `test/integration/backup-contract.test.ts`). Real R2 is not used here.
- Phase 4 must read `backup_contract.version` and refuse a version it does not know.
- Disk use can exceed the quota by up to 6 hours of deletions; documented, not capped.
