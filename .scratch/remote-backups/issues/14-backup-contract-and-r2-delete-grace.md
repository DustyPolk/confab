# Backup contract views and R2 delete grace (Phase 3)

Status: built in `feature/backup-contract`; not merged. Phase 4 (online backup) is not started. Open: see "Open" below.

## What was built

- Migration 23 (`backup_contract_and_r2_delete_grace`; the plan calls it migration 20, but 20 to 22 were taken):
  - view `backup_contract(version, r2_delete_grace_seconds)`, one row, version 1;
  - view `r2_object_references(object_key, kind, required)` over `attachments`, `users.avatar_object_key` and `pending_avatars`;
  - table `r2_delete_grace` (one row, rewritten from configuration at every start);
  - `failures`, `retry_at` and `byte_size` on `attachment_cleanup` and `avatar_cleanup`, with a partial index on `retry_at`;
  - table `r2_queued_bytes`, kept by triggers on both queues;
  - `attachments.stored`, with trigger `attachments_claim_requires_stored` (see the review section).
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

## Review at `efbbfac` ("fix first") and what was done

1. **The quota ignored bytes waiting to be deleted.** A Workspace at its quota could delete files and upload again at once, so disk could hold the quota plus 6 hours of deletions. Fixed: `attachment_cleanup` and `avatar_cleanup` gain `byte_size` (written in the same transaction that queues the key, on every path: Message delete, discard, expiry, Avatar replace, remove, abandon, expired reservation); four triggers keep `r2_queued_bytes(queue, bytes)`; `measureWorkspaceStorage` adds its sum (two rows, no scan). Rows queued before Migration 23 record 0 (their objects were deleted at once by the old code). The 507 (`attachment_quota_exceeded`, and `workspace_storage_quota_exceeded` for Avatars) now says deleted files still use space until they are removed and when that happens; every refusal logs `upload refused: workspace storage quota reached` with `referencedBytes`, `waitingToBeDeletedBytes`, `quotaBytes`, `nextDeleteAt`. Evidence: `test/integration/r2-quota-and-claim.test.ts` E1 (failed before the fix with 201 for an expected 507), `test/unit/workspace-storage-quota.test.ts`; mutations of the measure term, each trigger, each queue insert's size and each Avatar path's size each fail a test. There is no per-Member byte measure (per-Member caps count pending rows), so nothing else needed the term.
2. **`required = 1` did not mean the object exists.** The row was inserted before the bytes and a client holding the id could claim it mid-upload, so an attached Attachment could have no object. Fixed: `attachments.stored` (default 1, new rows inserted as 0); the upload route calls `markAttachmentStored` after `FILES.put` succeeds and before the 201 (409 `attachment_upload_expired` if the row vanished meanwhile); the claim refuses an unstored Attachment with 422 "have not finished uploading"; trigger `attachments_claim_requires_stored` aborts any update to `attached` of an unstored row. `required` is now `stored` for Attachments (a stored pending row counts: its bytes exist, a restored one can be claimed). Avatars have no such hole: `users.avatar_object_key` is written after the put, and reservations stay 0. Legacy rows: attached read as stored (the id reached a client only in the 201, after the put; the SPA disables send while uploading, `src/web/MessageStream.tsx`); pending are set to not stored (one UPDATE through `attachments_pending_expiry_idx`) and must be uploaded again. ADR 0005's guarantee is corrected to say so. Evidence: E2 in the same integration file (failed before the fix with 201 for an expected 422), per-state `required` tests in `backup-contract-views.test.ts`, legacy values in `backup-contract-migration.test.ts`; mutations (insert as stored, no claim check, no trigger, view back to status, no legacy UPDATE, `markAttachmentStored` a no-op, route not marking) each fail a test.
3. **The grace had no upper bound or warning.** Now 1 to 604800 (7 days); another value logs `ATTACHMENT_R2_DELETE_GRACE_SECONDS is not a whole number ...` with the default used. Evidence: `test/unit/config.test.ts`, the invalid-grace case in `r2-quota-and-claim.test.ts`; both guards mutated and killed. Phase 4 notes below.
4. **The single delete path was a text scan only.** Now a type rule: `Env.FILES: Omit<R2Bucket, "delete">` with a compile-time assertion in `src/worker/env.ts`, and `deleteQueuedObjectKeys(files: FilesBucket)` casts back in that one place. The scan stays as a second layer and now also catches the string `"delete"` outside known places (casts, bracket access, `.call`), `.delete` not called, and `R2Bucket` named outside `env.ts`; its comment no longer claims it blanks strings. Evidence: four direct bypasses (`.delete(`, `["delete"]`, `.delete.call`, destructuring) fail `tsc -p tsconfig.worker.json`; four cast bypasses fail the scan; putting `delete` back on `Env.FILES` fails typecheck (TS2344). View completeness: not made name-independent. The view is in a frozen migration, so it cannot be generated from a live registry, and a schema-wide "column that holds an R2 key" test has nothing but the name to go on. `backup-contract-views.test.ts` keys on `*object_key`; `test/integration/backup-contract.test.ts` compares the view with the bucket listing for every kind it creates, which is name-independent for those kinds only. A future R2 column must end in `object_key` or extend both tests.
5. **Docs said deletes were immediate, and the hand-deletion advice copied the file into a backup.** SECURITY.md now states the grace, that a backup taken meanwhile holds the bytes, and that nobody can fetch them. `docs/deployment.md`: quota and refusal, "referenced again" only after a restore or hand edit, and a hand deletion without a backup first, with the command (MD5 of `confab-attachments/<key>`, the blobs it lists, `workerd` stopped), run against a scratch Docker volume with a decoy object: it removed exactly the target object and its blob. `docs/v1-feature-reference.md`, `src/worker/domain/attachments.ts` and `src/worker/domain/message-relations.ts` comments fixed.
6. **A leftover `.restore-previous-config-*` was never reported or removed.** The restore's start and the backup's clean-up of interrupted runs (`cleanupStaleArtifacts`, run by every nightly backup) log one warning per directory naming it, what it holds (old configuration with secrets) and that it can be removed once the configuration is confirmed; a restore that succeeds removes ones older than a day (mtime). Evidence: `test/unit/restore-previous-config.test.ts`, and a full fake-stack restore in `test/unit/restore-process.test.ts`; four mutations (no report at start, no report in backup, no removal, removal ignoring age) each fail a test.

## For Phase 4

- Read `backup_contract.version` and refuse a version it does not know.
- The grace that protects the copy is the smaller of `r2_delete_grace_seconds` in the snapshot and the value read again from the live database after the file copy (the operator may lower the setting and restart in between). Keep T1 - T0 under it. If workerd restarted during the copy (container start time changed), fail the run.
- Copy present objects with `required = 0` too (a stored pending Avatar reservation, a streaming upload that finished), and do not fail on missing ones.
- A missing `required = 1` Attachment with `attached_at` before Migration 23's `schema_migrations.applied_at` is most likely the old claim-before-store hole; report it by Attachment id rather than fail the backup forever. After that time it is data loss.

## Open

- The plan's guess that deleting a missing R2 key succeeds: the R2 docs do not say; the local R2 in the pinned workerd does succeed (test "clears a queued key whose object is already gone" in `test/integration/backup-contract.test.ts`). Real R2 is not used here.
- Rows queued before Migration 23 count 0 bytes. Normally they had no object left; a row whose delete had failed before the upgrade holds bytes the quota does not see until it drains.
- The SPA shows the new 409 `attachment_upload_expired` and 422 "have not finished uploading" as an ordinary failed upload or send; the normal flow does not reach either.
- Migration 23 was timed (16 ms on 750 MB) before `stored`, `byte_size` and `r2_queued_bytes`; not re-measured. The added UPDATE uses the pending index (EXPLAIN QUERY PLAN); the rest are constant-default columns, triggers and a two-row table.
