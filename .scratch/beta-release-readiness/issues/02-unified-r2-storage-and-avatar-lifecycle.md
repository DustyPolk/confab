# 02: Unified local-R2 object store, Avatar rate limiting, and orphan-safe Avatar lifecycle

**What to build:** Harden uploaded User Avatars to the same single-node safety bar as Attachments by adding per-Member Avatar upload throttling and pre-write SQLite tracking so interrupted uploads cannot leak permanent R2 orphans, while deepening the single ADR-0005 local-R2 object storage module and unifying Workspace Durable Object cleanup sweeps across Attachments and Avatars.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Avatar uploads enforce a configurable per-Member rate limit defined in the central rate-limit policy table, returning `429` with `Retry-After` when exceeded while leaving the Member's existing Avatar untouched.
- [x] Every Avatar upload records/tracks its candidate R2 object key in Workspace SQLite before any bytes are written to local R2 (using a forward-only additive SQLite migration if a new column or table is required), so a Worker crash, disconnect, or failed write never leaves an untracked permanent orphan object on disk.
- [x] Interrupted, abandoned, replaced, and removed Avatar objects are swept automatically by one unified maintenance queue-drain helper shared with Attachments, and post-commit cleanup after Avatar replacement and removal is awaited consistently like Message deletion cleanup.
- [x] Duplicated bounded byte-stream reading is consolidated into the Worker HTTP seam so Avatar uploads and JSON routes share one incremental byte-counting implementation with clean `413` / `400` rejection on oversized or empty/truncated bodies.
- [x] All local-R2 transport operations (bounded upload, sandboxed inline and attachment download headers, single-object delete, generic queued-object deletion, and non-mutating health probe) live in the single ADR-0005 storage module with the shallow Attachment-specific cleanup pass-through alias deleted.
- [x] Covered by fast Vitest unit tests against an in-memory R2 adapter exercising upload truncation, size-limit enforcement, Attachment and Avatar download security headers, health-probe failures, and partial queued-cleanup retries, plus Worker integration tests verifying Avatar rate limiting and orphan-safe failure recovery.

## Comments

- Merged `ticket/beta-02` (`a27571c`) into `integration/beta-release-readiness` via `--no-ff` merge commit `e09c068`.
- Code review fix commit `d5d604e` added a live `workerd` integration test for `pending_avatars` expiry/orphan cleanup via maintenance alarm and updated ADR-0005 to cite migrations 13–14.
