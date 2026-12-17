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
  - `deleteAttachmentObject` and `deleteQueuedObjectKeys` — single-object fallback delete
    and generic deterministic queued-cleanup retry loop (from `src/worker/workspace.ts`
    maintenance sweeps across Attachments and Avatars).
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
