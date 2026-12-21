# Attachment bytes live in workerd's local R2 store, metadata in the Workspace DO

Attachment bytes are stored through workerd's built-in local R2 binding under `--data-dir/r2/`, while attachment metadata (key, uploader, filename, content type, size, and Message link) lives in the Workspace Durable Object's SQLite database. SQLite's ~8 MiB row/blob limit rules out storing files in DO storage, and local R2 needs no MinIO, S3, or sidecar on a single node while streaming uploads and downloads through the Worker. Uploads are two-step: files are uploaded first and referenced by Attachment ID when the Message is sent; unclaimed uploads expire after 24 hours.

## Considered Options

- **External S3-compatible store (MinIO/RustFS/S3)** — only needed for workerd's cluster, and adds a sidecar and a second backup target; MinIO is not production-qualified.
- **Durable Object SQLite blobs** — workerd enforces an ~8 MiB SQLite row/blob cap, so 25 MB files need chunking and cannot stream, while bloating the database and backups.

## Consequences

- workerd must run with `--experimental` for local R2 and static assets; we pin an exact version to contain the risk.
- There are no presigned or public URLs: every upload and download is streamed through the Worker, so the reverse proxy must allow 25 MB request bodies and long enough timeouts.
- Local R2 objects and blobs live inside the data directory and are included in the quiesced nightly backup.
- The 10-files-per-Message and 25 MB-per-file limits are validated targets; all storage access stays behind one module so moving to an S3-compatible store later is contained. (The containment boundary as actually shipped is refined in the addendum below.)

## Addendum (2026-12-17): single-module local-R2 containment in V1.1

V1 originally reached the `FILES` R2 binding from two separate transport seams (`src/worker/routes/attachments.ts` and `src/worker/workspace.ts`). In V1.1, all local-R2 transport calls are consolidated into one concrete module—`src/worker/storage/attachments.ts`—so the original consequence ("all storage access stays behind one module") now holds directly without adding a speculative multi-backend adapter.

- **Where storage policy lives (store-agnostic):**
  - `src/shared/attachments.ts` — pure protocol contract: size/count limits, filename and media-type
    validation, inline-preview classification, Content-Disposition encoding, expiry arithmetic,
    and client candidate validation.
  - `src/worker/domain/attachments.ts` — pending metadata creation, upload rate limiting and
    pending/Workspace storage quota enforcement, uploader ownership, atomic claim on Message
    creation, batched Message Attachment reads, download authorization, Tombstone removal, expiry
    and cleanup-queue bookkeeping, and opaque object-key records.
  - `src/worker/domain/message-relations.ts` — the Tombstone transaction hook that removes
    Attachment metadata and queues object keys for deletion.
  - `src/worker/migrations.ts` (migration 8) — `attachments` and `attachment_cleanup` schema,
    constraints, and triggers.
- **The single local-R2 containment module (`src/worker/storage/attachments.ts`):**
  - `putAttachmentStream` and `putAvatarBytes` — known-length streamed Attachment upload
    (`FixedLengthStream` + byte counting) and bounded Avatar byte upload into `FILES.put`.
  - `getAttachmentDownload` and `getAvatarDownload` — access-checked streamed download from
    `FILES.get` plus sandboxed HTTP download header translation (`nosniff`, `default-src 'none';
    sandbox`, `private, no-store` for Attachments and `private, max-age=31536000, immutable` for
    Avatars).
  - `deleteQueuedObjectKeys` — the generic deterministic queued-cleanup delete loop (from
    `src/worker/workspace.ts` maintenance sweeps across Attachments and Avatars). It is the only
    place that deletes from the bucket; see the 2026-12-21 addendum below.
  - `probeAttachmentStorage` — non-mutating `FILES.head` of the never-created `_health/probe`
    sentinel key for the `/api/health` `files` check (from `src/worker/workspace.ts`).
- **Containment boundary for a future store swap:** replacing local R2 means reimplementing
  `src/worker/storage/attachments.ts` (plus the `FILES: R2Bucket` binding type), while preserving
  the invariants owned above: opaque random object keys independent of Attachment IDs and
  filenames; no public or presigned URLs; all metadata, ownership, quotas, expiry, and
  cleanup-queue state in Workspace SQLite; no R2 I/O inside a SQL transaction; streaming
  uploads/downloads without buffering whole files; and a non-mutating health probe. The `FILES`
  binding name and backup/restore assumptions remain operational contracts (README/deployment)
  independent of the concrete storage service.
- **User Avatars:** uploaded static raster User Avatar images (`PUT /api/auth/me/avatar`, `DELETE /api/auth/me/avatar`, `GET /api/avatars/:avatarId`) reuse the same `FILES` R2 binding, `src/worker/storage/attachments.ts` containment module, authenticated-only Worker delivery, and async `avatar_cleanup` maintenance queue (migrations 13–14, including `pending_avatars` pre-write tracking).

## Addendum (2026-12-21): delete grace and the views as the operations contract

An online backup copies the database at one moment and the files at a slightly later one, so a file that the copied database refers to can be deleted between the two. Two changes make the pair consistent without stopping chat (`.scratch/remote-backups/PLAN.md`, Phase 3).

- **Delete grace.** Nothing deletes a bucket object at once any more. Every path that removes the last reference (Message deletion, pending expiry, upload abort, Avatar replace, remove, abandon) inserts the key into `attachment_cleanup` or `avatar_cleanup` in the same transaction, as before. The maintenance alarm deletes a queued key only when its `queued_at` is at least `ATTACHMENT_R2_DELETE_GRACE_SECONDS` old (default 21600, 6 hours). Before it deletes, it drops the queue row of any key that `r2_object_references` lists again. A drain handles at most 100 rows; a failed delete adds to `failures` and sets `retry_at` (the sweep interval, doubling, at most an hour), so a failing row neither blocks nor starves the rest. The alarm is scheduled for the earliest due row, and the queue survives restarts because it is in SQLite. Downloads and the storage quota do not change: they read SQLite rows, so quota counts referenced bytes only, and disk can hold up to 6 hours of deleted bytes beyond it.
- **One delete path.** `deleteQueuedObjectKeys` in `src/worker/storage/attachments.ts` is the only call to `FILES.delete`. The two Worker-side fallbacks that deleted an object directly after a failed upload were removed: if the Durable Object cannot be reached, the pending row expires (24 hours for an Attachment, 15 minutes for an Avatar) and queues the object then. `test/unit/r2-delete-paths.test.ts` fails if any other `.delete(` on the bucket, or any other use of the delete helper, appears in `src/worker`.
- **The views.** Migration 23 creates `backup_contract` (`version`, `r2_delete_grace_seconds`) and `r2_object_references` (`object_key`, `kind` as `attachment`, `avatar` or `pending_avatar`, `required`). The grace is stored in a one-row table that the Workspace rewrites from its configuration at every start, so the view states the value in force. `required` is 1 for attached Attachments and Avatars, whose bytes a Snapshot must hold, and 0 for pending uploads, which may have no bytes yet. A backup reads both views from a `VACUUM INTO` copy, so it needs no running app and no knowledge of table layout. `test/unit/backup-contract-views.test.ts` fails if any column named `*object_key` is added to the schema without being part of the view, and `test/integration/backup-contract.test.ts` uploads every kind of object in workerd and compares the view with the bucket listing on disk.
- **Guarantee for a backup.** If the database copy is taken at time T and the files are copied before T plus the grace, every key with `required = 1` in the copy is still on disk, because a key leaves the view only by entering a queue that waits the grace first, and a key that is referenced again is never deleted.
