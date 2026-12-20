# restic uploads each backup snapshot, encrypted, to one or more destinations, and the chat server holds no bucket credentials

A Confab operator can list backup destinations in `env/backup.env`: an S3-compatible bucket, Backblaze B2, Azure, Google Cloud Storage, a restic REST server, or a local path such as a mounted NAS. After the local nightly snapshot commits, `scripts/backup.mjs` uploads it to each destination, checks the upload, and applies that destination's retention. A deployment with no destinations behaves as before. This covers upload only; restoring from a destination is a later phase of the remote backups plan (`.scratch/remote-backups/PLAN.md`).

## Decision

- **restic is the engine.** One restic repository per destination, run from a pinned container image (`PINNED_IMAGES.restic`, by digest). restic already provides authenticated encryption, deduplication, retention, integrity checks, and restore against these backends. Nightly uploads of an attachment-heavy `/data` add only changed blocks (measured: a second snapshot with 500 new rows and one new 1 MB file added 4.7 MiB).
- **The host script orchestrates; the chat server is not involved.** `workerd` stays on its `internal: true` network with no route out and never sees a bucket key or the repository password. restic runs in a throwaway container on Docker's default bridge (egress through the host's NAT), never on a Compose network. A local-path destination runs with `--network none` and the path bind-mounted. The container runs as the operator's uid, read-only, with all capabilities dropped and `no-new-privileges`, and mounts only the committed snapshot (read-only), its cache, the password file (read-only), and a local repository.
- **Secrets are files, and restic's words never leave the host process.** The repository password is a random value in a `0600` file the operator owns; bucket keys are in a separate credentials file checked against a closed allowlist of fourteen keys. A bucket key reaches the container as `-e KEY` with its value in the docker client's environment, so it is in no argument. Output from restic and from a remote repository is untrusted: it is parsed into a closed result type, matched against fixed patterns to choose one of a closed table of failure codes, and never printed, logged, or written to `status.json`.
- **The local snapshot is the source of truth.** A destination failure never uncommits or deletes the local snapshot and never stops the other destinations; the run exits non-zero. An upload that fails is retried by the next run, and restic deduplicates it.
- **Each upload is verified.** The uploaded snapshot's listing is compared with the manifest by path and size; `restic check --read-data-subset=<n>%` reads a share of the data back every run (default 5%); a plain `check` would miss a corrupt pack (verified). A full weekly restore drill belongs to the restore phase.
- **Retention is restic's `forget`** per destination with keep-daily, keep-weekly, and keep-monthly counts over snapshots tagged `confab` for this project's host name, with `prune` on a chosen weekday. The host name and path are fixed (`confab-<project>`, `/snapshot`) so grouping is stable. Weekly snapshots are not uploaded separately: the weekly is the same content as that night's nightly.
- **`status.json`** in the backup directory records, for the local snapshot and each destination, the last attempt, outcome, failure code, last success, snapshot id, size, and duration. An optional ping URL gets a `GET` on success and `<url>/fail` on failure, for a dead-man's-switch service.

## Measured with restic 0.20.0 (the pinned version)

- Exit codes: `10` repository does not exist, `11` repository is locked, `12` wrong password (also `3` for an incomplete backup). All other failures are `1`.
- An unreachable host, a refused connection, a missing bucket, and refused keys do not fail. restic retries them with backoff for 15 minutes (its `retry` wrapper, with no flag to shorten it), printing the cause to stderr as plain text. A first `cat config` probe is therefore cut off after 45 seconds and the cause is read from the retry text, mapped to a coarse hint (`auth` or `network`) and never shown.
- A lock left by a killed run blocks `forget` and `check` (exit `11`) until restic's stale-lock timeout.

## Considered Options

- **An S3 client on Node built-ins** — SigV4, multipart upload, listing, retries, provider quirks, plus a home-made encrypted format and retention. Rejected: code that every provider change can break, and a crypto design that needs its own review.
- **rclone as the transport** — covers more providers, but `rclone crypt` does not deduplicate, so every night re-uploads every attachment, and retention and verification would still be ours. restic's own `rclone:` and `sftp:` backends are refused in this version: the image has no `rclone`, and SSH host-key handling in a throwaway container is undesigned.
- **age public-key encryption (the host holds only a public key)** — it cannot deduplicate after encryption and cannot verify an upload on the host without the private key. It would protect only history that a host compromise could not already read.
- **Upload from inside `workerd`** — it needs egress and bucket credentials in the chat server, the opposite of the goal.

## Consequences

- The repository password is as sensitive as `env/production.env`, which every snapshot contains (session secrets and any `SMTP_PASSWORD`). Lose the password and the host, and the destination is unreadable forever. The init script creates the password file when it is missing and says so; the docs say to keep an offline copy.
- A snapshot goes offsite with the env file. Leaving it out would make a remote snapshot unable to restore a working deployment alone.
- Whoever has a bucket key but not the password can read sizes and timing, delete or overwrite the backups, or run up the bill, but cannot read content or plant a snapshot restic accepts. Bucket versioning or object lock with a lifecycle rule is the recommended protection against deletion. It has not been tested with restic's lock files, because that needs a real account per provider.
- Deduplication reuses blobs already in the index, so a pack that rotted on the server corrupts every later snapshot that references it until a verify read finds it. The per-run subset read bounds that window; `restic repair packs` is the repair.
- Tests: the pure rules run in `pnpm check`; `pnpm test:backup-remote` runs real restic against a pinned S3 test server and a local path (a CI job). AWS S3, Backblaze B2, Cloudflare R2, Wasabi, Azure, and GCS are documented by restic but unverified here.
