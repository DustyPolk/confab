# 06: Unified Local-R2 Upload Admission & Bounded Cleanup Quotas

**What to build:** Unify local-R2 upload admission and cleanup-queue draining across Attachments and Avatars so Avatar uploads are rate-limited and quota-checked before buffering up to 5 MiB into Worker memory, Avatars count toward the shared Workspace local-R2 byte quota with a tight pending-reservation cap, and both cleanup queues drain in bounded batches.

**Blocked by:** 03 (Abuse-Control Core, Migration 15 & Sign-In/Admin Hardening)

**Status:** done

- [x] Avatar uploads validate `Content-Length` (rejecting non-positive or `> 5 MiB` declared sizes immediately) and invoke pre-body admission (`beginAvatarUpload`, reserving `Content-Length` or `MAX_AVATAR_BYTES` conservatively when chunked) before reading request bytes into Worker memory.
- [x] Pre-body Avatar admission enforces per-Member upload rate limiting (`429`), a tight per-Member concurrent pending-Avatar reservation cap (default 2, returning structured `429 too_many_pending_avatars`), and the unified Workspace local-R2 byte quota (`507 workspace_storage_quota_exceeded`).
- [x] Workspace-wide local-R2 quota accounting sums live and pending Attachments, active User Avatar bytes, and pending Avatar bytes against the configured Workspace storage limit, and reconciles exact Avatar byte size on commit or releases reservation on failure/discard.
- [x] Incremental 5 MiB size enforcement and magic-byte validation (`PNG`, `JPEG`, `WebP`) remain enforced before writing Avatar bytes to local R2.
- [x] Both Attachment and Avatar cleanup queues share one bounded batch cleanup module (`LIMIT 100` ordered oldest-first, batched `IN (...)` deletion) that keeps the maintenance alarm armed whenever a batch limit is reached.
- [x] Avatar upload rate-limit and pending-TTL environment knobs are documented in the production environment template.
- [x] Unit tests (`node:sqlite`) and live `workerd` integration tests prove pre-body rejection of oversized/rate-limited Avatar uploads, pending-Avatar cap enforcement, combined Attachment + Avatar Workspace storage quota enforcement, and bounded batch cleanup across both queues.

## Comments

- Implemented on `ticket/sec-06` (`8f72ec5`), merged into `integration/security-hardening` via `09c9464`, and unified `parseContentLengthHeader` across `http-body.ts`, `routes/auth.ts`, and `routes/attachments.ts` in `c266077`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 623/623 unit+harness tests, 290/290 integration tests, and 70/70 Playwright E2E tests.
