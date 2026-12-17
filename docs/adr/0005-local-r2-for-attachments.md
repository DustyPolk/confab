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

## Addendum (2026-12-16): storage containment in the V1 implementation

The final consequence above ("all storage access stays behind one module") overstates the structure
that shipped in V1. Attachment storage policy is centralized, but the R2 binding itself is reached
through two transport seams rather than one module. This addendum records the real boundary so a
future store swap is scoped honestly instead of assuming a single adapter.

- **Where storage policy lives (store-agnostic):**
  - `src/shared/attachments.ts` — pure protocol contract: size/count limits, filename and media-type
    validation, inline-preview classification, Content-Disposition encoding, expiry arithmetic,
    and client candidate validation.
  - `src/worker/domain/attachments.ts` — pending metadata creation, uploader ownership, atomic
    claim on Message creation, Message Attachment reads, download authorization, Tombstone removal,
    expiry and cleanup-queue bookkeeping, and opaque object-key records.
  - `src/worker/domain/attachment-cleanup.ts` — deterministic queued-delete helper that retains
    failed object keys for the next alarm sweep.
  - `src/worker/domain/message-relations.ts` — the Tombstone transaction hook that removes
    Attachment metadata and queues object keys for deletion.
  - `src/worker/migrations.ts` (migration 8) — `attachments` and `attachment_cleanup` schema,
    constraints, and triggers.
- **The two R2 transport seams:**
  1. **Worker streaming routes (`src/worker/routes/attachments.ts`):** `FILES.put` for a
     known-length streamed upload (`FixedLengthStream`), `FILES.get` for an access-checked streamed
     download (headers translated to the HTTP response), and a best-effort direct `FILES.delete`
     fallback only when the Workspace DO is unreachable during failed-upload cleanup.
  2. **Workspace DO maintenance and probe (`src/worker/workspace.ts`):** `FILES.delete` for queued
     cleanup keys in the Durable Object maintenance alarm, and a non-mutating `FILES.head` of the
     never-created `_health/probe` sentinel key for the `/api/health` `files` check.
- **Containment boundary for a future store swap:** replacing local R2 means reimplementing the
  `put`/`get`/`delete`/`head` calls and their streaming/header translation in those two seams
  (plus the `FILES: R2Bucket` binding type), while preserving the invariants owned above: opaque
  random object keys independent of Attachment IDs and filenames; no public or presigned URLs; all
  metadata, ownership, expiry, and cleanup-queue state in Workspace SQLite; no R2 I/O inside a SQL
  transaction; streaming uploads/downloads without buffering whole files; and a non-mutating health
  probe. The `FILES` binding name and backup/restore assumptions remain operational contracts
  (README/deployment) independent of the concrete storage service.
