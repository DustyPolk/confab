# Built-in backups to cloud storage or a local path, without taking chat offline

Status: plan, not approved. Design only. Prototypes ran on 2026-12-20 outside the repository (results
below). Request and open questions: `.scratch/roadmap/issues/01-remote-and-online-backups.md`.

## Goal

An operator lists one or more backup destinations in `env/backup.env` (an S3-compatible bucket, Backblaze
B2, Azure, Google Cloud Storage, a restic REST server, or a local path such as a mounted NAS), and the
nightly backup sends an encrypted copy of each snapshot there. The backup no longer stops `workerd`. An
operator can list and restore a remote snapshot straight from its destination, through the same
validation a local snapshot gets. An Admin sees when the last backup succeeded, how large it was, and
the last failure, on the Admin Workspace page.

A deployment with no destinations configured keeps today's local snapshots and today's restore.

## Out of scope

Encrypting local snapshots under `CONFAB_BACKUP_DIR` (they stay plain, mode `0700`, as today);
continuous replication or point-in-time recovery; backing up the Caddy volumes; cross-host high
availability; a backup UI that changes settings (the Admin page only shows status); restoring part of a
Workspace.

## Labels

Every factual claim carries one of three labels.

- **verified**: checked by running something or reading the named code or docs on 2026-12-20; the
  label says how.
- **inferred**: follows from verified facts but was not run.
- **guess**: plausible, untested; a phase acceptance check or an open risk covers it.

## Facts this plan rests on

- The backup stops `workerd` with SIGTERM, copies `/data` with `docker cp`, and restarts it in every
  path (verified, `scripts/backup.mjs`). The restore requires `quiescence.workerdStopped: true` and zero
  WAL and SHM files in the manifest (verified, `validateManifest` in `scripts/lib/backup.mjs`).
- The scripts use only Node built-ins plus the `docker` CLI, and they already run short-lived helper
  containers with `--network none` on pinned images (verified, `scripts/lib/ops.mjs` `runDataHelper`,
  `setFileOwner`). `node:26.12.1-trixie-slim` is pinned as `PINNED_IMAGES.nodeBuild` (verified).
- workerd sits only on the `backend` network, which is `internal: true`, so it has no route out unless
  `compose.email.yaml` is added (verified, `compose.yaml`, `compose.email.yaml`).
- The Worker reaches the single Workspace Durable Object through `ctx.exports.Workspace.getByName`
  (verified, `src/worker/http.ts`). Attachment and Avatar bytes live in local R2 under `/data/r2`, and
  their metadata lives in the Durable Object's SQLite database (verified, ADR 0005).
- An upload creates the pending `attachments` row first, then writes the object, then answers 201. A
  Message send later flips the row to `attached` (verified, `src/worker/routes/attachments.ts` lines
  138-195; migration 8 `status IN ('pending','attached')`).
- Objects are deleted from local R2 only by the maintenance sweep draining `attachment_cleanup` and
  `avatar_cleanup`, plus a best-effort delete of a failed upload's own object (verified,
  `src/worker/workspace.ts` `drainCleanupQueue`, `routes/attachments.ts:83`, `routes/auth.ts:82`). The
  sweep runs every 60 s by default (verified, `DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS = 60` in
  `src/worker/config.ts`). A row is dereferenced and its key queued in the same SQLite transaction
  (inferred from `domain/attachments.ts` and `domain/avatars.ts`, which insert into the queue inside the
  Tombstone and expiry transactions).
- The Workspace storage quota is computed from SQLite rows (`attachments`, `users.avatar_byte_size`,
  `pending_avatars`), not from what is on disk (verified, `measureWorkspaceStorageBytes` in
  `src/worker/domain/local-r2.ts`). Delaying object deletion therefore does not change the quota.
- Caddy overwrites `X-Confab-Client-Ip` on every proxied request (verified, `docker/Caddyfile`
  `header_up X-Confab-Client-Ip {client_ip}`).
- `listFilesRecursive` throws on symlinks and on anything that is not a regular file or directory
  (verified, `scripts/lib/ops.mjs`), so `verifySnapshotIntegrity` already refuses those.
- CI runs `pnpm check` (typecheck, contrast, unit tests), build, integration, and e2e. It does not run
  `pnpm test:backup-restore` or anything else that needs a Docker daemon (verified,
  `.github/workflows/ci.yml`, `package.json`).
- Another worker is changing the restore so it stops writing build inputs back (issue 23). This plan
  assumes that change lands first: the restore writes no Dockerfile, `package.json`, lockfile, or build
  script, and it prints the recorded commit to check out instead (inferred from the issue's first
  suggested direction; the branch had no diff when this plan was written).

## Prototype results (2026-12-20, this machine, workerd 1.20261214.1)

Scratch files are in `/tmp/claude-1000/s/385013615648/scratchpad/rb/`. Every container, network, and
volume started for them was removed, and so were the pulled `restic`, `versitygw`, and `rustfs` images.

### What the Durable Object itself allows

A test Worker with the app's `wrangler.jsonc` shape (`exports` with `storage: "sqlite"`, `r2_buckets`),
launched like the app (`workerd serve wrangler.jsonc --experimental --data-dir`), ran each statement
through `ctx.storage.sql.exec` (verified, run):

| Statement | Result |
| --- | --- |
| `VACUUM INTO '<path>'`, `VACUUM` | `cannot VACUUM from within a transaction: SQLITE_ERROR` |
| `ATTACH DATABASE` | `not authorized: SQLITE_AUTH` |
| `PRAGMA journal_mode`, `locking_mode`, `wal_checkpoint` | `not authorized: SQLITE_AUTH` |
| `PRAGMA page_size` | allowed (4096) |
| `ctx.storage.getCurrentBookmark()` | returns all zeros: no point-in-time recovery locally |
| `CREATE VIEW` | allowed, and the view is readable by an outside SQLite reader |

Cloudflare documents point-in-time recovery (`getBookmarkForTime`, `onNextSessionRestoreBookmark`) for
the hosted platform (verified, Context7, Durable Objects SQLite storage API). Locally it does nothing
(verified, the zero bookmark above). So no snapshot can be taken from inside the Durable Object with
SQLite's own tools. A logical dump (SELECT every row and stream it out) is possible but needs a new
endpoint and puts all data through the Worker.

### What an outside reader can do

- The Durable Object's database is in WAL mode: header bytes 18-19 are `2 2`, and `-wal` and `-shm`
  files sit next to it (verified, `od` and `ls`).
- workerd holds ordinary POSIX advisory locks on it: a shared lock at byte offset 1073741826 of the
  database and a WAL read lock at byte 128 of the `-shm` file (verified, `/proc/locks` by inode). Those
  are the offsets SQLite's default unix VFS uses, so an outside SQLite connection takes part in the same
  locking protocol (inferred).
- `VACUUM INTO` from an outside connection, opened read-only, while workerd committed one 50-row
  transaction per request in a loop: 15 snapshots with the host `sqlite3` 3.54.1, 12 more with
  `node:sqlite` in `node:26.12.1-trixie-slim` running as `65532:65532` with `--network none --read-only
  --cap-drop ALL` in a separate container that shared the named volume, and 4 more against a 690 MB
  database. Every snapshot passed `PRAGMA integrity_check`, and every row count was a multiple of 50, so
  no snapshot held part of a transaction (verified, run). workerd logged no error, stopped with exit
  code 0, and left no WAL file (verified).
- A 690 MB snapshot took about 270 ms with a warm page cache (verified, one run; not a benchmark).
  Request latency for a 50-row, 200 KB insert was p50 76.9 ms with no snapshot running and p50 84.6 ms
  during snapshots, one run each on loopback (verified; noise not measured, so read it as "no visible
  stall", not as an overhead figure).
- A `VACUUM INTO` output has a rollback-journal header (`1 1`). Copied into a fresh data directory as the
  Durable Object's file, together with a `VACUUM INTO` copy of `metadata.sqlite`, it started under
  workerd with the right row count, accepted writes, and was switched to WAL by workerd (verified, run).

### Local R2 on disk

- Each object is one JSON file `r2/objects/<md5("confab-attachments/" + key)>` holding
  `{blobs: [[id, size]], key, size, etag, version, ...}`, plus the bytes in `r2/blobs/<id>` (verified,
  `md5sum` matched the file name for one key; JSON read).
- Overwriting a key writes a new blob and deletes the old one; deleting a key removes both files
  (verified, run). The app never overwrites a key: keys are random and the column is `UNIQUE` (verified,
  migration 8).
- workerd recreates missing `r2/tmp`, `r2/uploads`, and `r2/lock` at start (verified, run).
- 400 new 300 KB uploads while a scanner read every metadata file and stat-ed its blobs, 2,135,536 reads
  in 6 s: no unparseable JSON and no missing or short blob (verified, run). So a new object's metadata
  appears only after its blob is complete (inferred; one workload, one run).

### restic as the remote engine

`restic/restic:0.19.1` (67,083,128-byte image; no `rclone` binary inside) against a `versitygw` S3 server
in a container on a user-defined bridge network (verified, run):

- `init`, then `backup` of a 118.7 MiB snapshot-shaped directory; a second backup after inserting 500
  rows and adding one 1 MB file added 4.655 MiB. Deduplication is what makes nightly uploads of an
  attachment-heavy `/data` cheap.
- `forget --keep-last 1 --prune` removed the older snapshot; `check --read-data` found no errors;
  `restore` produced a tree identical to the source (`diff -r`).
- One byte changed in one pack file on the server: plain `check` still printed "no errors were found";
  `check --read-data` reported "ciphertext verification failed"; `restore` exited 1 **and left a
  full-size file with corrupt contents** on disk. A wrong password stops every command with "wrong
  password or no key found".
- Retention grouping: with a per-snapshot tag and `--group-by host,tags`, `forget --keep-daily 2` kept
  all four snapshots; with the default grouping (host and paths) it kept two and removed two.
- `minio/minio` and `quay.io/minio/minio` refused to pull (verified); `versity/versitygw` worked as a
  stand-in S3 server.
- restic encrypts every repository file with AES-256 in counter mode and authenticates it with
  Poly1305-AES; the master keys are wrapped by a key derived from the password with scrypt (verified,
  Context7, restic `doc/design.rst`). Plain `check` verifies structure only; data needs `--read-data` or
  `--read-data-subset` (verified, Context7 `cmd_check.go`, and the tamper run above).

## Decisions (recommended option first)

| # | Decision | Recommended | Rejected alternatives | Why |
| - | -------- | ----------- | --------------------- | --- |
| 1 | Destination engine | restic, in a pinned container image, one restic repository per destination | (a) An S3 client written on Node built-ins. (b) rclone as the transport. (c) Both (a) and (b). (d) age encryption plus (a). | restic already does encryption with authentication, deduplication, retention, integrity checks, and restore, against S3-compatible storage, B2, Azure, GCS, REST servers, and local paths (verified for S3 and local path; others are documented by restic, guess for each provider). (a) means SigV4, multipart upload, listing, retries, provider quirks, plus a home-made encrypted format and retention: about 1,500 lines (guess) of code that every provider change can break, and a crypto design needing its own review. (b) covers more providers, but `rclone crypt` has no deduplication, so every night re-uploads every attachment, and retention and verification would still be ours. (c) doubles the test matrix. (d) cannot deduplicate after encryption and cannot verify an upload on the host without the private key. |
| 2 | Where the upload runs | The host script orchestrates; restic runs in a short-lived container on Docker's default bridge network (egress through the host's NAT), never on a Compose network. A local-path destination runs with `--network none` | Upload from inside workerd; restic on the host as a new install | workerd keeps no route out, and the Worker never holds bucket credentials. A container keeps the host requirement at Node plus Docker, as today, and pins the restic version next to the other images. |
| 3 | Encryption | restic's repository encryption, one random password per destination in a `0600` file on the host, plus an offline copy the operator keeps | age public-key encryption (host holds only the public key) | Keeps deduplication and lets the host verify its own uploads. Public-key encryption would only protect history that a host compromise could not already read, at the cost of decision 1's features. |
| 4 | Online snapshot | Host-side: a helper container runs `VACUUM INTO` on each live SQLite file (read-only connection), then copies the R2 objects the snapshot references. The stop-and-copy path stays as a mode and as the fallback | In-DO `VACUUM INTO` (refused, see prototype); a logical dump through a new endpoint; filesystem snapshots (LVM, btrfs, ZFS); hosted PITR | The only option that ran and produced consistent snapshots with no app endpoint and no host filesystem requirement. Filesystem snapshots depend on the host's storage. A dump endpoint adds attack surface and streams every byte through the Worker. |
| 5 | Attachments consistent with the database | A deletion grace: the cleanup sweep deletes a queued object only once it has been queued for `r2_delete_grace_seconds` (6 h). A SQL view in the app names every object the database references. The backup copies exactly those objects, checks every required one, and refuses to finish if the copy outlasted a budget well under the grace | A backup hold set through an internal endpoint; copying every object present | See "Why the deletion grace works" below. A hold needs a host-to-Worker command channel and a release path that survives crashes. Copying everything brings objects uploaded after the database copy, which the restored database does not know, so they would never be deleted. |
| 6 | Retention | Per destination, restic `forget` with keep-daily, keep-weekly, and keep-monthly counts over all Confab snapshots in that repository, grouped by host and path; `prune` once a week | Uploading weekly snapshots separately; one global policy | The weekly snapshot is the same content as that day's nightly, so the remote stores it once and the policy decides what survives. Each destination has its own cost and purpose. |
| 7 | Verifying an upload | restic's exit status and snapshot ID; then a listing of the uploaded snapshot compared with the manifest (paths and sizes); then `check --read-data-subset=<n>%` every run; plus a weekly restore drill that downloads the newest snapshot and runs the restore's own integrity checks | Trusting restic's exit status; full `--read-data` every night | Plain `check` misses corrupt packs (verified). A full read every night costs a full download. The drill is the only check that proves the snapshot restores. |
| 8 | Restore from a remote destination | Download into a staging directory under `CONFAB_BACKUP_DIR`, then run the unchanged local restore on it. The manifest is fetched and validated first | A separate remote restore path; restoring straight into the volume | One validation path for every snapshot. A remote snapshot is untrusted input, and the local restore's checks were built for exactly that. |
| 9 | Admin-visible status | The host writes `status.json`; with a token configured, it also posts a small fixed-shape record to an internal Worker route through a helper container on the `backend` network. The Admin Workspace page shows it. An optional dead-man's-switch ping URL alerts when no backup ran | No in-app status (host logs only); posting through the public URL; workerd pulling status | workerd cannot read host files and has no route out, so a push is the only way in. Three guards limit the route (token, no `X-Confab-Client-Ip`, Caddy refuses the path), and its worst outcome is a false status. The ping catches the case nobody looks at the page. |
| 10 | Manifest | `schemaVersion: 2` with a `capture` union (`quiesced` or `online`) replacing `quiescence`; the restore still reads version 1 | Keep version 1 and make `quiescence` optional | The two modes record different facts. A union makes an online snapshot that claims a stop impossible to write. |
| 11 | Configuration | Destinations in `env/backup.env` (`CONFAB_DESTINATIONS` plus `CONFAB_DEST_<ID>_*`); credentials in a separate file per destination with an allowlist of keys; restic password in its own file | One JSON file for all destinations; credentials inline in `backup.env` | Follows the existing env-file pattern. A separate credentials file can be handed to restic without passing the rest of `backup.env`, and the allowlist stops it from setting restic's own options. |

Principles that shaped these choices. Foundational Thinking: the manifest `capture` union, the
`status.json` shape, and the two SQL views were fixed before any phase, because every phase reads them.
Boundary Discipline: a remote snapshot is parsed and validated once, at the point it lands on the host,
and then goes through the same code as a local one (decision 8). Make Operations Idempotent: an upload
that fails is simply retried by the next run, since restic deduplicates and the local snapshot stays
the source; `status.json` is written to a temporary file and renamed.

### Why the deletion grace works

Let T0 be the moment the `VACUUM INTO` read transaction starts and T1 the moment the R2 copy ends.

1. An object the database references at T0 exists at T0. An `attached` row's object was written before
   the upload returned 201, and an Avatar key is set on the user only after its write (inferred from the
   route order above). A `pending` row's object may not exist yet, so pending references are optional.
2. An object referenced at T0 is not queued for deletion at T0, because dereference and queueing happen
   in one transaction. It can be queued at some time q > T0 and deleted no earlier than q + grace.
3. So if T1 - T0 < grace, every object referenced at T0 still exists during the copy. The backup measures
   T1 - T0 against a budget (default 1 h, at most half the grace) and refuses the snapshot when it is
   exceeded.
4. Host and containers share one clock, so the workerd timestamp in `queued_at` and the backup's clock
   agree (inferred).

Objects queued before T0 may already be gone, and the restored queue row then deletes a missing key,
which is harmless (inferred; the drain removes a row when the delete succeeds, and deleting a missing
R2 key succeeds in workerd, guess to confirm in Phase 3). Deleted Attachment bytes stay on disk up to 6
hours longer than today, which the docs must say.

## Data shapes

### Snapshot layout

Unchanged on disk under `CONFAB_BACKUP_DIR` (`nightly/nightly-YYYY-MM-DD/{manifest.json,data/,config/}`,
`weekly/...`). An online snapshot's `data/` holds only:

```text
data/
  confab-Workspace/
    <durable-object-id>.sqlite    # VACUUM INTO output, no -wal or -shm
    metadata.sqlite               # VACUUM INTO output
  r2/
    objects/<md5("confab-attachments/" + key)>   # only referenced objects
    blobs/<id>                                   # only blobs those objects name
```

`cache/`, `r2/tmp`, `r2/uploads`, and `r2/lock` are left out; workerd recreates the last three (verified).

In a remote repository, each upload is one restic snapshot of the committed local snapshot directory,
mounted at the fixed path `/snapshot`, with host `confab-<project>`, `--time` set to the manifest's
`createdAt`, and tags `confab`, `confab-id:<snapshot id>`, `confab-schema:<n>`, `confab-mode:<mode>`. The
fixed host and path are what make retention work (verified, grouping run). Weekly snapshots are not
uploaded separately.

### Manifest version 2

```ts
type Capture =
  | {
      mode: "quiesced";
      workerdWasRunning: boolean;
      workerdStopped: true;
      stopExitCode: 0;
      stopDurationMs: number;
      maintenanceWindowMs: number;
      sqliteWalFiles: 0;
      sqliteShmFiles: 0;
    }
  | {
      mode: "online";
      contractVersion: 1;               // from the backup_contract view in the snapshot itself
      r2DeleteGraceSeconds: number;     // from the same view
      sqliteSnapshotStartedAt: string;  // T0, ISO
      r2CopyFinishedAt: string;         // T1, ISO
      budgetSeconds: number;            // T1 - T0 had to stay under this
      sqliteFiles: { path: string; integrityCheck: "ok" }[];
      objects: { required: number; optionalCopied: number; optionalMissing: number };
      sqliteWalFiles: 0;
      sqliteShmFiles: 0;
    };
```

Every other version 1 field stays. `validateManifest` accepts `schemaVersion: 1` with `quiescence` and
`schemaVersion: 2` with `capture`, and nothing else. The backup writes only version 2.
`promoteManifestToWeekly` copies `capture` unchanged.

### Backup contract views (app migration 20)

```sql
CREATE VIEW backup_contract AS
  SELECT 1 AS version, 21600 AS r2_delete_grace_seconds;

CREATE VIEW r2_object_references AS
  SELECT object_key, 'attachment' AS kind, CASE status WHEN 'attached' THEN 1 ELSE 0 END AS required
    FROM attachments
  UNION ALL
  SELECT avatar_object_key, 'avatar', 1 FROM users WHERE avatar_object_key IS NOT NULL
  UNION ALL
  SELECT object_key, 'pending_avatar', 0 FROM pending_avatars;
```

The grace constant lives in one place in the Worker (`R2_DELETE_GRACE_SECONDS` in `src/worker/config.ts`),
and a unit test asserts the view returns the same number. The views are the whole interface between the
app schema and the ops scripts: a schema change that moves an object key must update the view, and a
unit test runs the view against a freshly migrated database and compares it with every `*object_key`
column the migrations define, so a new key column cannot be forgotten.

### Configuration (`env/backup.env`)

```sh
# Capture
CONFAB_BACKUP_MODE=online              # online | quiesced. Default online.
CONFAB_BACKUP_ONLINE_FALLBACK=quiesced # quiesced | fail: what to do when an online snapshot is impossible
CONFAB_BACKUP_ONLINE_BUDGET_SECONDS=3600
CONFAB_SNAPSHOT_HELPER_IMAGE=          # default PINNED_IMAGES.nodeBuild

# Destinations (none by default)
CONFAB_RESTIC_IMAGE=                   # default PINNED_IMAGES.restic, pinned by digest
CONFAB_DESTINATIONS=OFFSITE,NAS        # IDs: [A-Z0-9]{1,16}, at most 8
CONFAB_DEST_OFFSITE_REPOSITORY=s3:https://s3.eu-central-003.backblazeb2.com/confab-backups/prod
CONFAB_DEST_OFFSITE_PASSWORD_FILE=/etc/confab/dest-offsite.password
CONFAB_DEST_OFFSITE_CREDENTIALS_FILE=/etc/confab/dest-offsite.credentials
CONFAB_DEST_OFFSITE_OPTIONS=s3.region=eu-central-003   # allowlist: s3.region, s3.bucket-lookup, s3.storage-class, s3.connections
CONFAB_DEST_OFFSITE_KEEP_DAILY=7
CONFAB_DEST_OFFSITE_KEEP_WEEKLY=4
CONFAB_DEST_OFFSITE_KEEP_MONTHLY=6
CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY=sunday
CONFAB_DEST_OFFSITE_VERIFY_PERCENT=5
CONFAB_DEST_NAS_REPOSITORY=/mnt/nas/confab-restic      # absolute path: local repository
CONFAB_DEST_NAS_PASSWORD_FILE=/etc/confab/dest-nas.password

# Status
CONFAB_BACKUP_PING_URL=                # optional; GET on success, GET <url>/fail on failure
CONFAB_BACKUP_STATUS_TOKEN_FILE=       # optional; enables the post to the Worker (Phase 5)
```

Rules, enforced before anything runs:

- Repository: `s3:`, `b2:`, `azure:`, `gs:`, `rest:`, or an absolute path that is not inside the live data
  volume, the repository checkout, or `CONFAB_BACKUP_DIR`. `sftp:` and `rclone:` are refused in this
  version: the image has no `rclone` (verified) and SSH host-key handling in a throwaway container is
  undesigned.
- Password file and credentials file: regular files, not symlinks, mode `0600` or `0400`, owned by the
  account running the script.
- Credentials file keys, the whole allowlist: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `AWS_SESSION_TOKEN`, `AWS_DEFAULT_REGION`, `B2_ACCOUNT_ID`, `B2_ACCOUNT_KEY`, `AZURE_ACCOUNT_NAME`,
  `AZURE_ACCOUNT_KEY`, `AZURE_ACCOUNT_SAS`, `AZURE_ENDPOINT_SUFFIX`, `GOOGLE_PROJECT_ID`,
  `RESTIC_REST_USERNAME`, `RESTIC_REST_PASSWORD` (`GOOGLE_ACCESS_TOKEN` removed after review finding
  S2: it lasts about an hour; `gs:` takes a service-account key file in
  `CONFAB_DEST_<ID>_GOOGLE_CREDENTIALS_FILE`, mounted read-only for `GOOGLE_APPLICATION_CREDENTIALS`). Any other key, and any line that
  is not a plain `KEY=value`, stops the run with the key name only. No value ever reaches a log.

### `status.json`

Written to `<CONFAB_BACKUP_DIR>/status.json`, mode `0600`, through a temporary file and a rename, at the
end of every backup run and every verify drill:

```ts
type Outcome = "ok" | "failed";
type FailureCode =
  // Phase 1 ships only the codes it can produce (review finding Q-F8); Phase 4 adds
  // "online_impossible" | "online_budget_exceeded" | "reference_missing" with its code. Phase 1 also
  // added "budget_exceeded" | "image_unavailable" | "interrupted" (findings S1, S12).
  | "config_invalid" | "stop_failed" | "copy_failed" | "commit_failed" | "repository_unreachable" | "auth_failed"
  | "wrong_password" | "repository_locked" | "upload_failed" | "verify_failed" | "retention_failed"
  | "budget_exceeded" | "image_unavailable" | "interrupted" | "unknown";

interface TargetStatus {
  lastAttemptAt: string;
  lastOutcome: Outcome;
  failureCode: FailureCode | null;
  lastSuccessAt: string | null;
  snapshotId: string | null;        // nightly-YYYY-MM-DD
  bytes: number | null;             // local: data total bytes; remote: bytes added by this upload
  durationMs: number | null;
}

interface BackupStatus {
  schemaVersion: 1;
  updatedAt: string;
  local: TargetStatus & { mode: "online" | "quiesced" | null; outageMs: number | null };
  destinations: Record<string, TargetStatus & { resticSnapshot: string | null; lastVerifiedAt: string | null }>;
}
```

The failure codes are a closed table. Error text goes to the journal, never into `status.json` or the
Worker, so no path or provider message reaches an Admin's browser.

## Phases

Each phase is one pull request with the repository's full gate (`pnpm check`, build, integration, e2e)
plus the checks listed. Phases 1 and 3 do not depend on each other and can be built in parallel.

### Phase 1: upload each new snapshot to its destinations

Ops only, no app change. Depends on issue 23 being merged.

- `scripts/lib/destinations.mjs` (pure): parse and validate `CONFAB_DESTINATIONS` and
  `CONFAB_DEST_<ID>_*` into `Destination` records; validate the credentials file against the allowlist;
  build restic argument lists; map restic results to `FailureCode`; plan which destinations prune today.
- `scripts/lib/restic.mjs` (shell): `runRestic(destination, args, mounts)` runs the pinned image with
  `--rm --user <uid>:<gid> --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp`,
  the password file mounted read-only, `--env-file` with the credentials file, a cache directory under
  `CONFAB_BACKUP_DIR/.restic-cache/<ID>` (mode `0700`), and `--json`. Network: default bridge for remote
  repositories, `--network none` plus a bind mount for a local path.
- `scripts/backup-init-destination.mjs` (`pnpm backup:init-destination <ID>`): `restic init`, refusing
  an existing repository that is not a Confab one; prints where the password file is and that a copy
  must be kept offline, never the password.
- `scripts/backup.mjs`: after the local nightly commits and local pruning has run (changed from
  "before local pruning" after review finding S1: a long upload must not delay local retention, and
  the new snapshots are protected from it), all under the one backup lock, for each destination in
  order and within that destination's one wall-clock budget (`CONFAB_DEST_<ID>_BUDGET_MINUTES`,
  default 60, replacing the per-step `CONFAB_DESTINATION_TIMEOUT_SECONDS`): `backup` (tags, host,
  path, `--time`), list the new snapshot and compare paths and sizes with the manifest,
  `check --read-data-subset=<n>%`, `forget` with the keep counts (`--prune` on the prune weekday). A
  destination's failure is recorded and the next destination still runs. The run exits non-zero
  when any destination failed; the local snapshot stays committed either way. restic runs as an
  async child: SIGINT/SIGTERM removes the running container, records `interrupted`, releases the
  lock, and exits 128 plus the signal number.
- Write `status.json` while the lock is held. Send the ping when configured, from the top level so a
  preflight or settings failure still pings `/fail`.
- `PINNED_IMAGES.restic` with a digest.

Acceptance:

- Unit: configuration parsing (missing pieces, bad IDs, more than 8, forbidden schemes, a path inside
  the data volume, credentials files with a disallowed key, a non-`KEY=value` line, a symlink, a loose
  mode); argument building (no secret in argv; fixed host, path, and tags); retention flags; restic
  exit-code and message mapping; `status.json` shape and atomic write.
- Docker-backed test, new `pnpm test:backup-remote`, run in a new CI job on a GitHub-hosted runner
  (Docker is available there, inferred): start `versitygw` (pinned by digest) on a throwaway network,
  run a backup of a fixture snapshot directory to an S3 destination and a local-path destination, assert
  two remote snapshots after two runs with `KEEP_DAILY=1` only one, assert the second upload adds far less
  than the first, corrupt one pack and assert the next run's verify step records `verify_failed`, use a
  wrong password and assert `wrong_password`, and stop the S3 server and assert `repository_unreachable`
  with the local snapshot committed.
- `pnpm test:backup-restore` still passes with no destinations configured.

### Phase 2: list and restore from a destination, and the restore drill

Ops only.

- `node scripts/restore.mjs --from <ID> --list`: `restic snapshots --tag confab --json`, shown like the
  local listing. Tags and times are untrusted display data: printed through the same formatter as local
  ids, never used as paths.
- `node scripts/restore.mjs --from <ID> --snapshot <nightly-...|weekly-...>`:
  1. Take the backup lock.
  2. Find exactly one restic snapshot tagged `confab-id:<id>` (several matches: the newest, with a
     warning naming the others).
  3. `restic dump <sid> /snapshot/manifest.json` into memory with a size cap (1 MiB), parse it, and run
     `validateManifest` with the expected kind and id. Refuse before downloading anything else.
  4. Check free space under `CONFAB_BACKUP_DIR` against the manifest's total bytes plus 10%.
  5. `restic restore <sid> --target <CONFAB_BACKUP_DIR>/.staging-remote-<id>`. A non-zero exit is a
     failure even if files were written, because restic leaves corrupt files behind (verified).
  6. The staging tree must be exactly `snapshot/{manifest.json,data/,config/}`; move it to
     `<staging>/<kind>/<id>` so `discoverSnapshots`-style paths apply.
  7. Run the existing restore on that directory: `verifySnapshotIntegrity` (exact file set, sizes,
     SHA-256, no symlinks or special files), the configuration and Compose checks, the image checks, and
     then the data swap. The staging directory is removed on success and on failure.
- `node scripts/backup-verify.mjs --destination <ID>` (`pnpm backup:verify`): steps 1-6 plus
  `verifySnapshotIntegrity` and `validateSnapshotForRestore`, then delete the staging copy. Touches no
  live state. Records `lastVerifiedAt` in `status.json`.
- `deploy/systemd/confab-backup-verify.{service,timer}`: weekly, Sunday 05:00.

Acceptance:

- Unit: tag selection, manifest dump size cap, free-space arithmetic, staging layout checks.
- Docker-backed (`pnpm test:backup-remote`): a remote restore of a fixture snapshot reaches the local
  restore with the same result as the local copy; each hostile case is refused before any live change
  and leaves no staging directory: a corrupted pack (restic exit 1), a snapshot with an extra file, one
  with a symlink in `data/`, one whose manifest has a wrong checksum, one whose `confab-id` tag names a
  different id than its manifest, and one whose manifest claims more bytes than the disk has free.
  (Building these needs the repository password, which is the point: they model a password holder
  turned hostile.)
- `pnpm test:backup-restore` gains one case: back up to a local-path destination, wipe the stack and
  the local snapshots, restore from the destination, and run the existing health, sign-in, history,
  Attachment-bytes, and ownership checks.

### Phase 3: backup contract in the app (migration 20 and the deletion grace)

App only. Can merge before or alongside Phases 1 and 2, and should, so deployments carry it before
Phase 4 relies on it.

- Migration 20 creates the two views exactly as in "Data shapes".
- `drainCleanupQueueBatch` selects only rows whose `queued_at` is at or before `now -
  R2_DELETE_GRACE_SECONDS`. `computeNextMaintenanceAlarmAt` schedules the next sweep for when the oldest
  queued row comes due, not every 60 s while rows wait.
- ADR 0005 gets an addendum: deletion grace, and the views as the ops contract.

Acceptance:

- Unit: a row queued just inside the grace is not deleted, one just past it is; the alarm time; the view
  against a migrated database lists every `object_key` column (the guard described under "Data
  shapes"); `backup_contract.r2_delete_grace_seconds` equals the config constant.
- Integration (real workerd): upload, send, Tombstone; the object is still readable through the bytes
  on disk after a sweep inside the grace and gone after one past it (the harness sets the clock through
  the existing time hooks, or the test overrides the grace with a test-only env binding, whichever the
  harness already supports; guess which).
- The quota and Attachment tests pass unchanged.

### Phase 4: online snapshot

Ops only. Needs a running app with Phase 3.

- `scripts/lib/online-snapshot.mjs` plus a helper script mounted read-only into the helper container.
  Steps, all inside one helper run as `65532:65532` with `--network none --read-only --cap-drop ALL`,
  the data volume mounted at `/data`, and the staging `data/` directory at `/out`:
  1. For each `*.sqlite` file under `/data/confab-Workspace/`: open read-only with `node:sqlite`,
     record T0 for the Durable Object file, `VACUUM INTO /out/...`, close, run `PRAGMA integrity_check`
     on the output.
  2. From the output database, read `backup_contract`. Missing or `version` not 1: stop with
     `online_impossible`.
  3. Read `r2_object_references`. For each key, compute the objects path, read the JSON, check its `key`
     field equals `confab-attachments/<key>` (a guard against a workerd layout change), copy the JSON and
     every blob it names, and check each blob's size. A required object that is missing or does not
     match is `reference_missing`; an optional one is counted.
  4. Record T1. T1 - T0 over the budget is `online_budget_exceeded`.
  4a. The grace that protects the copy is the smaller of `r2_delete_grace_seconds` in the snapshot and
     the value read again from the live database after the file copy (an operator may have lowered the
     setting and restarted in between). T1 - T0 must stay under that minimum. If `workerd` restarted
     during the copy (its container start time changed), fail the run: the restarted Worker may run with
     a lower grace than either reading shows.
  4b. `required = 1` means the object exists (an Attachment whose upload answered 201, which the
     Worker records as `stored` before the 201, or a set Avatar). Migration 23 reads Attachments
     attached before it as stored: they answered 201 under the old flow, unless a client claimed one
     with an id it did not get from that 201, which nothing hands out. A missing required object in a
     row with `attached_at` before Migration 23's `schema_migrations.applied_at` is therefore most
     likely that old bug (the file never landed) and should be reported by Attachment id, not
     retried; a missing one after it is data loss.
  5. Print one JSON line with the `capture` fields.
- Ownership of `/out`: before the helper run, the existing root helper (`CAP_CHOWN` only) gives the empty
  staging `data/` directory to `65532:65532`; afterwards it gives the tree back to the operator. The
  reader runs as `65532` so that a bug in it can do no more than workerd can (decision detail; a root
  reader with `CAP_DAC_OVERRIDE` would need one helper run fewer).
- `scripts/backup.mjs`: in `online` mode, run the above instead of stop, copy, restart; then the
  existing manifest, commit, promotion, upload, and pruning. On `online_impossible`,
  `online_budget_exceeded`, or `reference_missing`, discard the staging directory and, with
  `CONFAB_BACKUP_ONLINE_FALLBACK=quiesced`, run today's stop-and-copy in the same run, logging why;
  with `fail`, exit non-zero. `quiesced` mode is today's code path writing `capture.mode = "quiesced"`.
- The helper image (`PINNED_IMAGES.nodeBuild`) must be present locally; the preflight checks it like the
  Caddy helper image.
- Manifest version 2 (writer and validator), restore accepting both versions.

Acceptance:

- Unit: manifest version 2 validation (an online capture with `workerdStopped`, a quiesced capture with
  `contractVersion`, version 1 with `capture`, version 2 with `quiescence`: all refused); the fallback
  decision table; reference-check results to failure codes.
- `pnpm test:backup-restore` gains an online case: while a client sends Messages and uploads and
  Tombstones Attachments in a loop, take an online backup; assert `workerd` never restarted (container
  start time unchanged) and `/api/health` stayed 200 throughout; restore the snapshot and assert every
  `attached` Attachment in the restored database downloads with its recorded size and SHA-256, and that
  the Message count equals what the snapshot's database holds. A second case forces a missing required
  object and asserts the fallback to the stop-and-copy path.
- A test with a pre-Phase-3 image asserts `online_impossible` and the fallback.
- Not provable in CI: behavior on slow disks and very large databases. The manifest records T0, T1, and
  the budget so operators see it.

### Phase 5: backup status for Admins

App and ops.

- Worker: `POST /api/internal/backup-status`. It exists only when `BACKUP_STATUS_TOKEN_SHA256` is set in
  `production.env`. It answers 404, the same as an unknown route, unless all hold: no
  `X-Confab-Client-Ip` header (Caddy always sets it, so the request did not come through Caddy),
  `Authorization: Bearer <token>` whose SHA-256 matches in constant time, a JSON body of at most 4 KiB
  that parses into the `BackupStatus` shape with every string bounded and every `failureCode` in the
  table. A throttle of 30 per hour. The Durable Object stores the latest record in a one-row table
  (migration 21) and answers 204.
- `GET /api/admin/backup-status` (Admin only) returns the record and the server time.
- Admin Workspace page, "Backups" section: per target, last success (relative time and snapshot id), size,
  last attempt outcome with the failure code in words, last verified time for destinations; a warning
  when the last local success is older than 36 hours; "No backup has reported yet" when empty. Members
  never see it.
- Caddy: `respond /api/internal/* 404` before `reverse_proxy`.
- Ops: after writing `status.json`, when `CONFAB_BACKUP_STATUS_TOKEN_FILE` is set, run the snapshot
  helper image once on `<project>_backend` with `--read-only --cap-drop ALL`, the status file and token
  file mounted read-only, posting to `http://workerd:8787/api/internal/backup-status`. A failed post is
  logged and does not fail the backup.
- `pnpm backup:status` prints `status.json` for operators.

Acceptance:

- Integration (real workerd): 404 without the setting, with a wrong token, with the header present, with
  a body over 4 KiB, with an unknown failure code, and past the throttle, each identical to an unknown
  route's 404; 204 and a stored record for a good post; the Admin route returns it, a Member gets 403.
- Production smoke (`pnpm smoke:production`): a request to `/api/internal/backup-status` through Caddy
  gets Caddy's 404 even with a valid token.
- Browser test with screenshots: the Backups section in its empty, healthy, stale, and failed states.
- Docker-backed: one backup run with the token posts and the Admin route shows its snapshot id.

### Docs per phase

| Phase | Docs |
| --- | --- |
| 1 | `docs/deployment.md`: new "Backup destinations" section (choosing a provider, creating a bucket and a scoped key, the password file and its offline copy, init, retention, cost of verify reads, what the container can reach); "Offsite copies (optional)" replaced by a pointer to it; "Scheduling" (the timer runs uploads too, longer `TimeoutStartSec`); troubleshooting rows. `env/backup.env.example`. `SECURITY.md` (the "no built-in offsite backup" limit goes; threat model summary below). New ADR 0009 (restic as the destination engine, decisions 1-3, 6-8). `CHANGELOG.md`, `README.md`. |
| 2 | `docs/deployment.md`: "Restore from a destination", "Restore on a new host" rewritten around a recovery kit (repository URL, a read-capable key, the password, the recorded commit), the drill timer. `deploy/systemd/` README comments. |
| 3 | ADR 0005 addendum. `docs/deployment.md` "Data, persistence, and operations": deleted bytes stay up to 6 hours. |
| 4 | `docs/deployment.md`: "Backups" intro, "What a backup captures", "Snapshot layout", "Maintenance window and failure behavior" (no outage in online mode, when it falls back), manifest version 2. ADR 0009 gets the online snapshot decision. `SECURITY.md` backup line. |
| 5 | `docs/deployment.md` (status token setup, Caddy rule, ping URL). `SECURITY.md` (the internal route and what its token can do). `GLOSSARY.md`: **Backup destination** and **Snapshot**, since Admins now see both words. Feature reference for the Admin page. |

## What CI can prove and what needs a real provider

| Claim | Where it is proved |
| --- | --- |
| Configuration parsing, allowlists, argument building, status shape, manifest version 2 | Unit tests in `pnpm check` (CI) |
| Deletion grace and the views | Unit and integration tests (CI) |
| Upload, dedup, retention, verify, tamper and wrong-password detection, remote restore, hostile snapshots | `pnpm test:backup-remote` against `versitygw` and a local path (a new Docker CI job) |
| Online snapshot consistency under load, fallback, restore of an online snapshot through the real stack | `pnpm test:backup-restore` (Docker; today run by hand, recommended as a CI job in Phase 4) |
| The internal route is unreachable through Caddy | `pnpm smoke:production` (Docker) |
| AWS S3, Backblaze B2, Cloudflare R2, Wasabi, Azure, GCS each accept restic with the documented settings | Only against each provider, by hand, once per provider with a throwaway bucket; record results in the docs. Unverified until then (guess) |
| Bucket protections (versioning, object lock, keys without delete) work with restic's lock files | Only against a real provider (open question 1) |
| Egress from the restic container under the operator's host firewall | Only on a real host |
| Time to upload and restore a large Workspace over a real link | Only on a real host |

## Threat model

Assets: every Message including private Channels and DMs, password hashes, session token hashes, and
the snapshot's copy of `env/production.env` (session secrets, `SMTP_PASSWORD`). A remote snapshot holds
all of these, encrypted.

| Attacker has | Can | Cannot | Mitigation in this plan |
| --- | --- | --- | --- |
| A stolen bucket credential, no restic password | Read ciphertext and learn sizes, counts, and timing (how much data, how fast it changes); delete or overwrite every object, destroying the backups; upload junk and run up the bill | Read any content; plant a snapshot restic accepts (every file is authenticated with the password-derived keys, verified by the tamper run) | Scoped keys per bucket; the docs recommend bucket versioning or object lock with a lifecycle rule so a delete is recoverable for N days (provider-specific, open question 1); the verify step and the status page show a destination that stopped working |
| A hostile bucket or provider | Everything in the row above; serve an older but genuine state of the repository (a rollback), hiding recent snapshots; send malformed responses to restic | Forge or alter content without the password | TLS to the endpoint; restic runs non-root, read-only, no capabilities, mounting only its staging directory; the restore lists dates so an operator sees missing recent snapshots; `status.json` and the Admin page record the last snapshot id the host itself uploaded, which a rollback cannot change |
| A tampered snapshot (the attacker has the password, or write access to `CONFAB_BACKUP_DIR`) | Build a snapshot restic accepts, with any database contents: their own Admin account, changed passwords, a crafted SQLite file aimed at a parser bug; any env file contents that pass the restore's checks | Get files outside `data/` and the allowlisted config written (exact file set, checksums, allowlisted names and modes, Compose validator, no symlinks or special files); make the restore build an image (issue 23); make the restore start an image other than the recorded one | A tampered snapshot is a full compromise of the Workspace's data by design: the backup's integrity is only as good as the password and the backup directory. The plan keeps the restore's existing guards on every remote snapshot, adds the manifest-first check, the size cap, and the exit-code rule, and says in the docs that the password is as sensitive as the env file |
| The host itself (root, or the Docker group) | Read the live data, the password files, and every snapshot; post a false backup status | Nothing more than today | Out of scope, as today. The status token's worst outcome is a false status |
| The status token | Post a false status ("all fine" or "failed") | Read anything; reach the route through Caddy | Three independent checks on the route, a throttle, a closed shape, no free text |

## Open risks

- **Deletion protection with restic (open question 1).** restic removes its own lock files, so a key
  without delete permission may break `backup` (guess). Whether bucket versioning or object lock covers
  this on B2, S3, and R2 is untested. Until tested, the docs describe versioning plus a lifecycle rule as
  the recommended protection and say it was not verified with restic.
- **Workerd internals.** The online copy relies on workerd's local R2 layout (md5-named metadata, blob
  files, blob written before metadata) and on its SQLite files being ordinary WAL databases under the
  unix VFS. All verified for 1.20261214.1 only. The key-field check in Phase 4 turns a layout change
  into `online_impossible` and a fallback, not a bad snapshot; a workerd upgrade must rerun the Phase 4
  test.
- **Deduplication hides a corrupt pack.** A new backup reuses blobs already in the index, so a pack
  that rotted on the server corrupts every later snapshot that references it until a verify read finds
  it (inferred from restic's design). The per-run subset check and the weekly drill bound the window;
  `restic repair packs` is the documented fix.
- **One password per destination.** Lose the host and the offline copy, and that destination is
  unreadable forever. The init script and the docs say so at the moment the password is created.
- **The env file goes offsite.** It holds `SMTP_PASSWORD` and session secrets. Leaving it out would make
  a remote snapshot unable to restore a working deployment alone. Kept, and stated.
- **Grace and privacy.** Deleted Attachment bytes stay on the host up to 6 hours longer.
- **Online snapshot under a very slow disk.** The read transaction lasts only as long as `VACUUM INTO`
  (the R2 copy happens after it closes), so WAL growth is bounded by that time (inferred). The budget
  covers the R2 copy. Neither was measured on slow storage.
- **Restore drill cost.** A weekly full download costs egress on providers that charge for it; the docs
  give the arithmetic and the timer can be disabled.
- **S3 test server.** MinIO's public images no longer pull (verified). `versitygw` worked here; the CI job
  pins it by digest, and a replacement may be needed later.

## Questions this plan could not settle

1. Does restic 0.19.1 work with an append-only key or object lock on B2, S3, and R2, and which of those
   should the docs recommend? Needs a real account per provider.
2. Should Phase 5 ship at all, given it adds the only new Worker route in this plan? The alternative is
   status on the host plus the ping URL. Recommended: ship it, because the request names Admin
   visibility and the route's worst outcome is a false status. This is the owner's call.
3. Is 6 hours the right deletion grace, and 1 hour the right online budget, for the largest Workspace the
   project wants to support? The numbers come from the R2 copy needing far less than an hour at disk
   speed for a Workspace under the 25 MB-per-file limits (guess), not from a measurement.
4. Which exit codes restic 0.19.1 returns for an unreachable repository, a held lock, and a wrong
   password. The mapping in Phase 1 must be pinned by its Docker-backed test, not by documentation.
5. What issue 23's merged change does to the snapshot's `config/` set. Phase 2 restores whatever the
   local restore restores after that change.
