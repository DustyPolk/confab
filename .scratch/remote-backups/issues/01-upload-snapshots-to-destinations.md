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
  setting, and a first upload can need longer. *Superseded in review round 2 (S1):* replaced by one
  wall-clock budget per destination, `CONFAB_DEST_<ID>_BUDGET_MINUTES` (default 60).
- **Local pruning runs before the uploads** (review round 2, S1). The plan said "after the local
  nightly commits and before local pruning". A long upload then delayed local retention, and a
  concurrent run could prune the snapshot being uploaded. Now everything runs under one lock: commit,
  prune (the new nightly and weekly are protected), then the uploads.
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
  Since review round 2 (S12), `rest:http://` with a credentials file is refused unless the host is
  loopback or a private IPv4 address.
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
- The run pulls the restic image from Docker Hub if it is absent (before any probe since review round
  2); an air-gapped host needs it loaded first (`CONFAB_RESTIC_IMAGE` takes any digest-pinned
  reference), or every destination fails with `image_unavailable`.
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

### 2026-12-20, review round 2 (findings at `e36d391`), all fixed on this branch

The module split (F4) replaced `scripts/lib/destinations.mjs` with `destination-config.mjs`,
`restic-commands.mjs`, and `backup-status.mjs` (all pure), plus `backup-run.mjs` (lock, uploads,
status, ping) and `init-destination.mjs` in the shell layer. "What was built" above names the
modules as they were at `e36d391`.

| Finding | What was done | Evidence |
| --- | --- | --- |
| F1 | `resticCommands` entries are `{ stage, args, reader }`. `runStep` gives `{ ok, value } \| { ok: false, failureCode, exitCode }`, the one place that decides `ok`. `RESTIC_EXIT.repositoryMissing` replaces init's literal `10`. | `restic-commands.test.ts`, `restic-upload.test.ts` |
| F2 | `openResticSession({ ..., run })` takes the runner as a parameter. The `"init"` stage is gone. `mode` comes from the caller. | Fake-runner tests: step order, 0% skip, prune weekday, failure per stage, probe limit, budget |
| F3 | Union types for attempts, status targets, and parse results. `parseStatus` enforces ok iff `failureCode === null`. The `.d.mts` drift is fixed. | `pnpm check` (tsc), `backup-status.test.ts` |
| F4 | Split as above. | Commit 2a56147 |
| F5 | `runBackup` returns the committed snapshot or throws a `BackupFailure`. The caller runs the uploads and `status.json`. | Commits 2a56147, b90d9ee |
| F6 | `removeContainer` uses `ops.docker`. Dead exports, the `"/"` filter, and the duplicate weekday default are gone. `isMountablePath` is the one path check. | Mutation pass: no dead guards left |
| F7 | The corruption step uses its own repositories. The probe-tail slicing became `resticGlobalArgs`. Refused, auth, and stopped cases use an 8 s probe. The duplicate refused-connection step is folded in. | `test:backup-remote` 2m41s with two new steps (SIGTERM 20 s, other install 5 s); was 2m50s |
| S1 | restic runs async. SIGINT and SIGTERM abort through `withBackupLock`: the container is removed by name, `interrupted` is recorded, the lock is released before the handlers come off, and the exit status is 128 plus the signal number. Local pruning runs before the uploads. One budget per destination. `status.json` is written only under the lock (`recordStatus` refuses otherwise). Unit: `TimeoutStartSec=4h`, `TimeoutStopSec=2min`. No stale-lock detection: issue 02. | Docker step: exit 143 about 250 ms after SIGTERM, no `confab-restic-` container, no lock, LOCAL ok and HANG interrupted, local snapshot intact, next run ok. Two mutants (no signal handlers; abort ignored by `runRestic`) both fail that step. Unit tests of `runRestic` with a fake docker client. |
| S2 | `CONFAB_DEST_<ID>_GOOGLE_CREDENTIALS_FILE`: secret-file checks plus a JSON-object check, mounted read-only, `GOOGLE_APPLICATION_CREDENTIALS` set. `GOOGLE_ACCESS_TOKEN` is removed. | `destination-config.test.ts`, `restic-commands.test.ts` (unit only, no GCS account) |
| Q1 | The stop, copy, and commit calls tag their own errors. `localFailureCode` maps untagged errors to copy_failed before the commit and unknown after it. A post-commit failure still lets the uploads run. | `backup-status.test.ts` |
| Q2 | One `loadDestinationSettings` for both entry points. Real-path containment includes the data volume. Init finds the data volume like the backup does. The budget is parsed in the pure parser. | `destination-config.test.ts` (link cases), Docker init steps |
| Q3 | The ping URL is parsed first and sent from `main`'s `finally`. A bad URL is `config_invalid`. A non-2xx answer gets a warning. The docs name the cases that cannot ping. | `backup.mjs`, docs |
| Q4 | The Docker test records each restic run's real docker argv and checks it, the real `status.json`, and child output. The synthetic write is gone. The header and docs are fixed. | `test:backup-remote` last step |
| S5 | `verifiedAt` is set only after `restic check` passes. The docs describe the random sample. | `restic-upload.test.ts` (0%: `verifiedAt` null) |
| S6 | SECURITY.md and ADR 0009 say uid 0 with no capabilities under the root unit. | Docs |
| S9 | A refused key is reported by line number, never by name. | `destination-config.test.ts` |
| S10 | Init keeps a new password file once `restic init` has started, and says so. | `init-destination.test.ts` |
| S11 | The docs say one repository per install. Init refuses another restic host's snapshots without `--allow-other-install`. Install id: issue 03. | `init-destination.test.ts`, Docker step |
| S12 | `ensureResticImage` runs before the probes, with `--pull never` and `image_unavailable`. `rest:http://` with credentials must use a loopback or private host. `ls --json` is streamed, so there is no output cap. | `backup-run.test.ts`, `destination-config.test.ts`, `init-destination.test.ts` |
| Q-F8 | The restore snippet pins the digest. The Phase 4 codes are removed from the closed table. | Docs, `backup-status.mjs` |

Guard mutation over the three pure modules: 56 refusing guards, all caught by the unit tests.

Acceptance at `e65c50c`:

- `pnpm check`: 92 files passed, 1 skipped; 1450 tests passed.
- `pnpm build`: ok.
- `pnpm test:backup-remote`: 17 steps ok, 2m41s.
- `pnpm smoke:production`: exit 0.
- `BACKUP_TEST_SKIP_BUILD=1 pnpm test:backup-restore`: passed in 55.9 s, including the
  no-destination backups and the local-destination phase.
- Docker: no containers, volumes, or networks left beyond the baseline (0 containers, 1 volume, 4
  networks). The image set is unchanged; `confab:production` was rebuilt by `smoke:production`.

New issues: 02 (stale lock after SIGKILL), 03 (install id in the restic host), 04 (SIGTERM during
the blocking local stop or copy, which predates this work), 05 (init does not take the backup lock).

### 2026-12-20, review round 3 (findings at `af06d04`, "fix first"), all fixed on this branch

| Finding | What was done | Evidence |
| --- | --- | --- |
| M1 | `git merge origin/main` (merge commit `cfb7c7b`). The branch's CHANGELOG entries sit under `[Unreleased]`: the feature in Added, the unit's new timeouts and the settle-before-restart fix in Changed, and an upgrade note to reinstall the unit. | A script compares the `[0.2.0-beta.2]` section with `git show v0.2.0-beta.2:CHANGELOG.md`: 16281 bytes each, identical, no conflict markers. Every check was rerun after the merge (Migration 22 included). |
| M2 | `parseDestinations` returns `{ ok: true, settings, rejected: [{ id, problems }], namedIds }` or `{ ok: false, problems, namedIds }`: one destination's own problem rejects it alone; the list, `CONFAB_RESTIC_IMAGE`, and any unknown `CONFAB_DEST_` variable are global. `loadDestinationSettings` adds secret-file problems to `rejected`. `planDestinations` turns that into `config_invalid` attempts (every nameable ID on a global problem, the last status's other entries kept) and the usable settings. `backup.mjs` logs the problems, always takes the local snapshot, uploads the usable destinations, records everything, and throws after. A bad ping URL is a warning at start and a problem in the final error. The "nothing was stopped or copied" message is gone. Problems that make the local snapshot unsafe (preflight, backup directory inside the data volume) still stop the run. | Unit: per-destination table (17 cases, a second destination stays usable), global table (7 cases with `namedIds`), loader tests for a `0644` password file and an owner mismatch (only that destination), a non-JSON GCS key (4 shapes), `planDestinations` (one rejected, global, clean). Restore test: `0640` password file with a second destination (local `ok`, `NAS` `config_invalid` with its last success, `NAS2` `ok`, snapshot re-taken, exit non-zero); an unknown `CONFAB_DEST_NAS_KEEP_DAYLY` (snapshot re-taken, both `config_invalid`, `NAS2` not uploaded); `hc-ping.com/...` as ping URL (warning, snapshot, upload, exit non-zero, URL not printed). |
| M3 | `STOP_SIGNALS` = SIGINT, SIGTERM, SIGHUP, SIGQUIT, all handled by `withBackupLock`. SIGPIPE is left alone: Node ignores it (`SIG_IGN`), and a write to a closed pipe raises EPIPE as an 'error' event instead, which killed the process before (checked: an unhandled EPIPE on stdout ends Node with the uncaught exception). `ops.createLogger` now installs a no-op 'error' listener on stdout and stderr once and wraps each write, so a closed terminal or pipe drops lines and nothing else. | Remote test: SIGHUP to the upload driver's whole process group with stdout and stderr closed: exit 129 in 287 ms, no restic container, no lock, `HANG` `interrupted`. Restore test: SIGHUP to the real `backup.mjs` process group during `docker cp` (a shim holds the copy 6 s), output closed: exit 129, workerd healthy, no lock, no staging, local `interrupted`; the same with SIGTERM (143) and SIGQUIT (131) to the node process alone; the next backup succeeds. Unit: each signal aborts and maps to 128+n; a child whose stdout and stderr are closed logs 100 lines and exits with its own code. |
| F1 | `ops.settleAndStartWorkerd` waits (up to grace + 10 s) while the container still reports Running, then starts it; the failure path in `runBackup`'s `finally` uses it and then checks health (or that the container stays running). The `emergency` listener and `onInterrupted` (with its `process.exit`) are deleted: a signal now flows through checkpoints (`yieldToSignals()` then a check of the abort signal) after the stop, after the copy and restart, and before a failure is classified, and leaves through the normal `finally`, status write, lock release, and `/fail` ping. Docs, ADR 0009, and issue 04 describe what is true now. | Remote test, real ops functions and a container that takes 3 s to stop: `docker stop` killed 0.5 s in, the container still reports Running; an immediate `startWorkerdContainer` leaves it exited 5 s later (the old behaviour, asserted); `settleAndStartWorkerd` waited 2984 ms, started it, still running 5 s later. |
| F2 | New tests for each named guard (below). The Docker SIGTERM step now stops the hung destination's restic process with SIGSTOP from the host before the signal, so it cannot act on the forwarded SIGTERM and `--rm` never fires; `docker pause` was tried first and does not work, because Docker unpauses a container to deliver a signal. | Mutation pass, each mutant applied alone and the test file run: no SIGINT handler, no SIGHUP handler, handlers off before the lock release (the test now wraps `process.off` and records whether the lock file exists at each call), no `--pull never`, no GCS JSON check, loader with `path.resolve` instead of real paths, loader without the data-volume root, the old `realOrResolved`, no output guard, image-check abort marking nothing, unstarted destinations not marked, one destination's problem made global, a secret-file problem made global, post-commit snapshot id: 14 of 14 caught. `removeContainer` disabled: the remote test's SIGTERM step fails ("the stopped restic container ... is still there"). The reclassification of a failure after a signal disabled: the restore test's SIGHUP case fails (local `copy_failed`, not `interrupted`). That mutant first survived, which found a real bug: `ops.run` reported a command killed by a signal as exit 0 (`result.status ?? (result.error ? 1 : 0)`), so a `docker cp` killed mid-copy counted as a complete copy. It now fails with 128 plus the signal number (unit test: `sh -c 'kill -HUP $$'` gives 129 and throws without `allowFailure`; reverting the line fails it). |
| F3 | `ops.realOrResolved` resolves the deepest existing ancestor and appends the rest (`realParentPath`, its one-level copy, is deleted). | Unit: `link-to-backups/sub-not-yet` and `link-to-backups/a/b-not-yet` are refused; the resolver test. |
| F4 | `docs/deployment.md` "Scheduling" has a table of every limit and the formula (83 min + 60 min per destination at the defaults; 4h fits two, not three); the unit's comment and `env/backup.env.example` say the same. Each run under systemd reads its own unit's `TimeoutStartUSec` (the unit from `/proc/self/cgroup`, accepted only when its `InvocationID` equals ours) and warns, naming the numbers, when it is short; it also warns when the limits add up to more than a day (the timer then skips a day). The troubleshooting row shows a line-number message, SECURITY.md lists the read-only GCS key mount, and "stops the run at once" is replaced by what happens in each phase. | Unit: `parseSystemdTimespan` (10 forms) and `startTimeoutWarnings` (quiet at 4h with two destinations, names 240 < 263 min with three, more-than-a-day). |
| F5 | A failed local attempt can carry `committed: { snapshotId, bytes }`, which `buildStatus` writes into the local entry. `uploadAll` records every destination as `interrupted` when the signal comes during the image check, and every destination after the running one. A local failure while the abort signal is set (after a yield, so a signal that killed a docker call is seen) is `interrupted`. | Unit tests for the first two. Restore test: SIGHUP to the group kills `docker cp`, and status.json says `interrupted`, not `copy_failed`. |
| F6 | The remote test records every image ID before it starts and removes an image only if it was absent by reference and its ID was not on the host under any name; it removes it by digest alone (`name@sha256:...`), so no tag that existed before is touched. Restic containers it leaves after a failed step are removed too, never ones that were there before. | Docker before and after every run in this round (restic and versitygw images present beforehand, as digest-only images): unchanged. |

Not done, filed: 06 (`status.json` has no place for a run-level problem such as the ping URL). Issue 04
is rewritten: a signal sent to the node process alone still waits for a blocking stop or copy.
