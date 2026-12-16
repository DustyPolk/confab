# Attachment bytes live in workerd's local R2 store, metadata in the Workspace DO

Attachment bytes are stored through workerd's built-in local R2 binding under `--data-dir/r2/`, while attachment metadata (key, uploader, filename, content type, size, and Message link) lives in the Workspace Durable Object's SQLite database. SQLite's ~8 MiB row/blob limit rules out storing files in DO storage, and local R2 needs no MinIO, S3, or sidecar on a single node while streaming uploads and downloads through the Worker. Uploads are two-step: files are uploaded first and referenced by Attachment ID when the Message is sent; unclaimed uploads expire after 24 hours.

## Considered Options

- **External S3-compatible store (MinIO/RustFS/S3)** — only needed for workerd's cluster, and adds a sidecar and a second backup target; MinIO is not production-qualified.
- **Durable Object SQLite blobs** — workerd enforces an ~8 MiB SQLite row/blob cap, so 25 MB files need chunking and cannot stream, while bloating the database and backups.

## Consequences

- workerd must run with `--experimental` for local R2 and static assets; we pin an exact version to contain the risk.
- There are no presigned or public URLs: every upload and download is streamed through the Worker, so the reverse proxy must allow 25 MB request bodies and long enough timeouts.
- Local R2 objects and blobs live inside the data directory and are included in the quiesced nightly backup.
- The 10-files-per-Message and 25 MB-per-file limits are validated targets; all storage access stays behind one module so moving to an S3-compatible store later is contained.
