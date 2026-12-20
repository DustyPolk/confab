# Upload each new snapshot to its backup destinations (Phase 1)

Status: ready-for-human

Plan: `.scratch/remote-backups/PLAN.md`, section "Phase 1". Phases 2 to 5 (restore from a destination,
the restore drill, the app's deletion grace, the online snapshot, manifest version 2, the Admin status
route) are not part of this issue.

## Goal

A Confab operator can have each new backup snapshot uploaded, encrypted, to one or more destinations
(S3-compatible storage, B2, Azure, GCS, a restic REST server, or a local path), with retention and
verification, without giving the chat server any outbound network or bucket credentials.

## What was built

- `scripts/lib/destinations.mjs` (pure) and `scripts/lib/destinations.d.mts`: the `Destination`
  record, configuration parsing and validation, the credentials-file allowlist, restic and
  `docker run` argument lists, the `ResticResult` type, failure-code mapping, listing comparison,
  `BackupStatus` and its builder and parser, the ping URL.
- `scripts/lib/restic.mjs` (shell): `loadSecrets`, `runRestic`, `uploadToDestination`.
- `scripts/backup-init-destination.mjs`, `pnpm backup:init-destination <ID>`.
- `scripts/backup.mjs`: preflight check of destination settings, upload, verify and retention after the
  local commit and before local pruning, `status.json`, the optional ping, non-zero exit on a
  destination failure.
- `PINNED_IMAGES.restic` (`restic/restic:0.20.0@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a`).
- `test/unit/destinations.test.ts`, `scripts/test-backup-remote.mjs` (`pnpm test:backup-remote`), a
  `backup-remote` job in `.github/workflows/ci.yml`, and a local-destination phase in
  `scripts/test-backup-restore.mjs`.
- Docs: `docs/deployment.md` ("Backup destinations", replacing "Offsite copies (optional)"),
  `env/backup.env.example`, `SECURITY.md`, `CHANGELOG.md`, ADR 0009, `GLOSSARY.md`, README.

## Settled by running it (plan question 4)

Run on 2026-12-20 against `restic/restic:0.20.0` (go1.27.4) and `versity/versitygw:v1.12.0`, restic in the
hardened container (`--user`, `--read-only`, `--cap-drop ALL`, default bridge), with `--json`.

| Situation | Result | Mapped to |
| --- | --- | --- |
| Wrong password (any command) | exit `12`; stderr JSON `{"message_type":"exit_error","code":12,"message":"Fatal: wrong password or no key found"}` | `wrong_password` |
| Repository path missing in an existing bucket, or an empty local directory | exit `10`; `exit_error` JSON, "repository does not exist" | `repository_unreachable` |
| Another run holds the lock (`forget`, `forget --prune`, `check`; also with `--retry-lock 3s`) | exit `11`; `exit_error` JSON, "unable to create lock in backend: repository is already locked by PID ..." | `repository_locked` |
| Bad bucket keys | **does not fail**: retries for 15 minutes. stderr is plain text (not JSON): `Stat(<config/>) returned error, retrying after 1.2s: Stat: The AWS Access Key Id you provided does not exist in our records.` | after the 45 s probe cut-off, the text gives `auth_failed` |
| Missing bucket | does not fail; retries 15 minutes: `... Stat: The specified bucket does not exist.` | `repository_unreachable` |
| Server stopped, refused connection, unresolvable host, unroutable address | does not fail; retries 15 minutes: `dial tcp ...: connect: connection refused`, `lookup ...: no such host`, `dial tcp ...: i/o timeout` | `repository_unreachable` |
| Killed by SIGTERM (the timeout) | exit `130`, `exit_error` JSON "context canceled" | the hint from the retry text, else the stage's code |
| `backup` with unreadable source data | exit `3` (documented; not run) | `upload_failed` |
| Any other error | exit `1` | the stage's code (`upload_failed`, `verify_failed`, `retention_failed`) |

The retry is restic's `retry.New(be, 15*time.Minute, ...)` wrapper with no flag to shorten it, so an
unreachable repository or refused key would hold the run for 15 minutes. The code therefore runs a cheap
`cat config` probe with a 45 s cut-off first and reads the cause from the retry text; the text is matched
against fixed patterns and never shown. Exit codes 10, 11, and 12 are as restic documents them.
`restic 0.19.1` (what the plan prototyped) was not re-run for these cases.

A killed run leaves its repository lock behind; the next `forget` or `check` gets exit `11` until the
lock goes stale (restic: 30 minutes) or `restic unlock` runs. The test clears it between steps.

## Image pins (looked up 2026-12-20)

- `restic/restic:0.20.0`, index digest `sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a`
  (0.20.0 is the newest tag on Docker Hub; `0.19.1` is `sha256:136600b6ff68...`). The image's entrypoint is a
  shell wrapper around `nice`; the code uses `--entrypoint /usr/bin/restic`.
- `versity/versitygw:v1.12.0`, index digest `sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158`
  (also `latest` on that date). Used with `--quiet posix /gw` on a tmpfs; its image has BusyBox, so
  `find -printf` is not available there.

## Where this differs from the plan, and why

- **Credentials reach the container by name.** The plan says `--env-file` with the credentials file. `docker
  run --env-file /dev/stdin` fails when stdin is a socket (what Node's `spawnSync` input uses), and
  `--env-file <path>` makes Docker read a file the script has not validated this run. The script reads and
  validates the file, then passes `-e KEY` with the values in the docker client's environment. No secret is
  in an argument.
- **A first probe with a 45 s cut-off** (the findings above); the plan has no probe step.
- **`CONFAB_DESTINATION_TIMEOUT_SECONDS`** (default 3600, per restic step) is new; the plan has no timeout
  setting, and a first upload can need longer.
- **A setting typo or a variable for an unlisted destination is a `config_invalid`**, so a typo cannot
  silently turn an offsite copy off. A `config_invalid` run keeps each destination's previous status.
- **`repository_unreachable` also covers "repository does not exist"** (exit 10) and a missing bucket;
  the closed failure-code table has no separate code. The failure hint tells the operator to initialise.
- **`status.json` is written for every run that gets past the backup directory** and for a settings
  error, not only at the end of a successful run. A destination's failed attempt keeps its last success.
- **`local.mode` is always `quiesced` and `outageMs` is the maintenance window**; Phase 4 adds `online`.
- **Local repositories**: a directory that must already exist and be writable by the account that runs the
  backup. The container runs as that account's uid and gid. Allowed path characters are limited to
  `A-Za-z0-9._+=@/-` because the path goes into a `--mount` value.
- **Repository `http://`** is accepted (the test server needs it); the docs say to use `https://`.
- The plan's S3 test server hosting: versitygw sits on Docker's default bridge with no published port and
  is reached by its bridge address, so the restic container uses the same network mode as production, and
  nothing listens on the host.
- GLOSSARY gains **Snapshot** and **Backup destination** now (the plan put them in Phase 5), because the
  docs use both.

## Verification

See the comment below.

## Open

- AWS S3, B2, R2, Wasabi, Azure, and GCS were not run (no real account). Documented, not proven.
- Bucket versioning or object lock with restic's lock files: untested; the docs say so.
- The `docker run` of the restic image pulls it from Docker Hub if absent; an air-gapped host needs it
  loaded first (`CONFAB_RESTIC_IMAGE` takes any digest-pinned reference).
- A destination's failed run is visible in `status.json`, the journal, and the exit code, and through the
  ping; the Admin page is Phase 5.
- With the script run as root (the documented systemd unit), the container runs as uid 0 with no
  capabilities. Running the backup as a non-root operator in the `docker` group gives a non-root restic.

## Comments

### 2026-12-20, verification at the branch head

- `pnpm check`: 86 files passed, 1378 tests (69 new in `test/unit/destinations.test.ts`).
- `pnpm build`: ok.
- `pnpm test:backup-remote`: all 16 steps passed (about 3 minutes).
- `BACKUP_TEST_SKIP_BUILD=1 pnpm test:backup-restore`: passed in 58 s, including the new local-destination phase.
- `pnpm smoke:production`: passed.
- Docker before and after: no containers, volumes, or networks left. `smoke:production` rebuilds
  `confab:production` (its image id changed, as it does on any run); the restic and versitygw images the work pulled were removed.
- `status.json` is now written on every backup run, so the restore test's "only nightly/ and weekly/ in the
  backup directory" check also allows `status.json` and `.restic-cache/`.
