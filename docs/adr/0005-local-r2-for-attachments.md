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
  `src/worker/storage/attachments.ts` (plus the `FILES` binding type, `Omit<R2Bucket, "delete">` since the 2026-12-21 addendum), while preserving
  the invariants owned above: opaque random object keys independent of Attachment IDs and
  filenames; no public or presigned URLs; all metadata, ownership, quotas, expiry, and
  cleanup-queue state in Workspace SQLite; no R2 I/O inside a SQL transaction; streaming
  uploads/downloads without buffering whole files; and a non-mutating health probe. The `FILES`
  binding name and backup/restore assumptions remain operational contracts (README/deployment)
  independent of the concrete storage service.
- **User Avatars:** uploaded static raster User Avatar images (`PUT /api/auth/me/avatar`, `DELETE /api/auth/me/avatar`, `GET /api/avatars/:avatarId`) reuse the same `FILES` R2 binding, `src/worker/storage/attachments.ts` containment module, authenticated-only Worker delivery, and async `avatar_cleanup` maintenance queue (migrations 13–14, including `pending_avatars` pre-write tracking).

## Addendum (2026-12-21): delete grace and the views as the operations contract

An online backup copies the database at one moment and the files at a slightly later one, so a file that the copied database refers to can be deleted between the two. Two changes make the pair consistent without stopping chat (`.scratch/remote-backups/PLAN.md`, Phase 3).

- **Delete grace.** Nothing deletes a bucket object at once any more. Every path that removes the last reference (Message deletion, pending expiry, upload abort, Avatar replace, remove, abandon) inserts the key into `attachment_cleanup` or `avatar_cleanup` in the same transaction, as before. The maintenance alarm deletes a queued key only when its `queued_at` is at least `ATTACHMENT_R2_DELETE_GRACE_SECONDS` old (default 21600, 6 hours). Before it deletes, it drops the queue row of any key that `r2_object_references` lists again. A drain handles at most 100 rows; a failed delete adds to `failures` and sets `retry_at` (the sweep interval, doubling, at most an hour), so a failing row neither blocks nor starves the rest. The alarm is scheduled for the earliest due row, and the queue survives restarts because it is in SQLite. Downloads do not change: they read SQLite rows, so a queued object answers 404 to everyone. `ATTACHMENT_R2_DELETE_GRACE_SECONDS` must be a whole number from 1 to 604800 (7 days); another value is logged as a warning at startup and the default is used.
- **The quota counts queued bytes.** Each queue row records the object's `byte_size`, written in the same transaction that queues it, and triggers on both queues keep a running total per queue in `r2_queued_bytes`. The storage measure is referenced bytes (attachments, set Avatars, Avatar reservations) plus that total, so the quota bounds every byte the Workspace holds on disk, not only the referenced ones. Deleting files therefore frees quota only when the grace ends. A refused upload gets a 507 whose message says so, and the Workspace logs `upload refused: workspace storage quota reached` with the referenced and waiting bytes and the next delete time. Rows queued before Migration 23 record 0: the code before it deleted their objects at once, so normally nothing waits behind them.
- **One delete path.** `deleteQueuedObjectKeys` in `src/worker/storage/attachments.ts` is the only call to `FILES.delete`, and this is a type rule: `Env.FILES` is `Omit<R2Bucket, "delete">` (a compile-time assertion in `src/worker/env.ts` fails if `delete` comes back), and `deleteQueuedObjectKeys` takes that type and casts it back in the one place. The two Worker-side fallbacks that deleted an object directly after a failed upload were removed: if the Durable Object cannot be reached, the pending row expires (24 hours for an Attachment, 15 minutes for an Avatar) and queues the object then. `test/unit/r2-delete-paths.test.ts` is the second layer: it fails if `R2Bucket` is named outside `src/worker/env.ts`, if the string `"delete"` appears anywhere but the known places (which catches a cast, bracket access and `.call`), or if `.delete` is read without being called.
- **The views.** Migration 23 creates `backup_contract` (`version`, `r2_delete_grace_seconds`) and `r2_object_references` (`object_key`, `kind` as `attachment`, `avatar` or `pending_avatar`, `required`). The grace is stored in a one-row table that the Workspace rewrites from its configuration at every start, so the view states the value in force. `required` is 1 when the object exists, so a Snapshot must hold it, and 0 when an upload may not have written it yet. For an Attachment it is the new `stored` column: the row is inserted with `stored = 0` before the bytes stream, and the upload route sets it to 1 (`markAttachmentStored`) only after `FILES.put` succeeded and before answering 201. A claim refuses an unstored Attachment (`422`, "have not finished uploading"), and a trigger (`attachments_claim_requires_stored`) aborts any update that would attach one, so `attached` implies stored. A stored pending Attachment is required too: its bytes exist and a restored row can still be claimed. For Avatars, `users.avatar_object_key` is written only after the put succeeded, so a set Avatar is 1, and a `pending_avatars` reservation, which may have no bytes yet, is 0. Migration 23 treats existing rows this way: an attached Attachment reads as stored (under the old flow its id reached a client only in the 201, after the put), and a pending one is marked not stored, because the upgrade restart may have cut its upload off, so it must be uploaded again. An attached row from before Migration 23 whose object is missing would be the old claim-before-store hole, which nothing in the SPA could reach; a backup should report it by Attachment id, telling it apart by `attached_at` earlier than Migration 23 in `schema_migrations`. A backup reads both views from a `VACUUM INTO` copy, so it needs no running app and no knowledge of table layout. `test/unit/backup-contract-views.test.ts` fails if any column named `*object_key` is added to the schema without being part of the view, and `test/integration/backup-contract.test.ts` uploads every kind of object in workerd and compares the view with the bucket listing on disk.
- **Custom emoji and version 2.** Migration 46 adds the pictures of Custom emoji to the same bucket and clean-up queue as Avatars, and the kind `custom_emoji` (`required = 1`) to `r2_object_references`. An upload in flight reserves in `pending_avatars` and stays the kind `pending_avatar`. `backup_contract.version` goes from 1 to 2. Scripts from before refuse a kind they don't know in any case, so no Snapshot could lack files. But with version 1 kept, they would work after the upgrade until somebody adds the first emoji, and then fail at night without saying what to do. With version 2 they refuse at the first backup after the upgrade, with "Upgrade the backup scripts". New scripts read both versions.
- **Link previews and version 3.** Migration 47 adds the pictures of Link previews in the same way, with the kind `link_preview` (`required = 1`). The version goes up for the same reason.
- **Previews of photos and version 4.** Migration 53 adds the small previews that the browser of the uploader makes, with the kind `attachment_preview` (`required = 1`). An upload in flight reserves in `pending_avatars`, like a Custom emoji's. A preview belongs to its Attachment: it has no row of its own, is served under the same access check and the same `private, no-store`, and is queued for deletion with it. The server checks that it is a small picture and not that it shows the same as the photo, since it cannot decode either.
- **Guarantee for a backup.** If the database copy is taken at time T and the files are copied before T plus the grace, every key with `required = 1` in the copy is on disk, because it was written before the row said so, a key leaves the view only by entering a queue that waits the grace first, and a key that is referenced again is never deleted. Two limits: the grace is the one in force for the whole copy, so a backup must use the smaller of the snapshot's value and the value read again after the copy, and fail if workerd restarted during the copy; and rows from before Migration 23 rest on the inference above, not on a stored marker.
