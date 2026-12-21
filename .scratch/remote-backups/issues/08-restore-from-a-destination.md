# 08: Restore from a backup destination, and the weekly restore drill (Phase 2)

Status: ready-for-human

Branch `feature/backup-remote-restore`, stacked on `feature/backup-destinations` (Phase 1). Plan:
`.scratch/remote-backups/PLAN.md`, "Phase 2".

## What it is

An operator who lost the host or the local snapshots can list what a destination holds and restore
one snapshot, and a weekly drill proves the newest snapshot restores. A snapshot from a destination is
untrusted and passes exactly the same validation as a local one before anything live changes.

- `node scripts/restore.mjs --from <ID> --list`, and `--from <ID> --snapshot <nightly-id>`.
- `node scripts/backup-verify.mjs --destination <ID>` (`pnpm backup:verify`), with
  `deploy/systemd/confab-backup-verify.{service,timer}` (Sundays 05:00).
- Phase 1 follow-ups 1, 2, 4, 6, 7 (issue 07).

## Shape

| Module | Role |
| --- | --- |
| `scripts/lib/restic-commands.mjs` | New `catalog`, `dumpManifest`, `restore` commands (`{ stage: "fetch", args, reader }`); the `ls` reader counts links and devices and flags a listing cut at its limit; the `/restore` mount; `download_failed`. |
| `scripts/lib/restic.mjs` | `makeStepRunner` (budget and abort for every step, shared with the upload); `runRestic` stops a run whose reader answers `false` (`output_limit`). |
| `scripts/lib/remote-restore.mjs` | Pure: tag-to-id, snapshot selection, space verdict, staged-layout check, text sanitising, listing text. |
| `scripts/lib/remote-fetch.mjs` | `withFetchedSnapshot` (probe, catalog, manifest dump and validation, space, listing, download, layout check, hand-over, removal), `listDestination`. Takes the restic session as an argument, so tests use a fake runner. |
| `scripts/lib/remote-run.mjs` | One destination's settings (`only`), the data volume with or without a stack, the image, the lock, the signals. Shared by both commands. |
| `scripts/lib/restore-preflight.mjs` | The restore's checks before anything live changes, moved out of `restore.mjs` and used by both the restore and the drill. |
| `scripts/lib/backup-status.mjs`, `backup-run.mjs` | `recordDrillRun`, `recordDrill` (the `drills` record); `withStopSignals` under `withBackupLock`. |

## Decisions that differ from, or add to, the plan

- **Fresh host.** Phase 1's loader found the data volume from the running workerd container. A restore
  on a new host has none, so `locateDataRoots` adds Docker's storage root (`docker info`) as a
  forbidden root when no container is found. The compose validator forces a named volume, so that
  is where the volume will live. Containment checks are not weakened.
- **Only the named destination is read.** `parseDestinations(..., { only })` ignores the list and
  other destinations' variables, but still flags that destination's own unknown keys and a bad
  `CONFAB_RESTIC_IMAGE`.
- **Order.** Manifest, then free space, then the listing, then the download. Space comes before the
  listing so a manifest that lies about its size is refused by the cheaper check.
- **The manifest file's size** comes from restic's listing: the dump drops the trailing newline.
  The staged `manifest.json` is compared with the dumped one after the download. (A first version
  compared against the dump's length and refused every real manifest; found while writing the
  Docker case, fixed in its own commit.)
- **Weekly ids** are refused with the nightly route: weekly snapshots are never uploaded.
- **Listing takes no lock** and writes only restic's cache. Restore and the drill take the backup lock.
  Every restic read passes `--no-lock` (review 4, finding 6).
- **The drill has its own record** in `status.json`, `drills` (review 4, finding 4). It no longer
  touches `lastVerifiedAt`, which stays the nightly read-back's, nor `updatedAt`. There is still no
  ping for the drill.
- **`restoreSnapshot`** takes `snapshotDir`, `signal`, and a transaction (`before`/`live`/`done`).
  A signal before the first live change stops it. After that the restore runs to its end or its
  rollback, then exits 128 plus the signal (review 4, finding 1).
- **SIGKILL** during the integrity pass (synchronous hashing) can leave the lock and a staging
  directory. The next restore or drill removes `.staging-remote-*` under the lock; the stale lock is
  issue 02.

## Not done

- The listing of a very large repository reads the whole snapshot list (capped at 16 MiB).
- Item 3 and 5 of issue 07.

## Evidence

Unit: `remote-restore.test.ts`, `remote-fetch.test.ts` (fake restic runner), `remote-run.test.ts`,
`restic-commands.test.ts`, `backup-run.test.ts`, `backup-status.test.ts`, `destination-config.test.ts`,
`backup-verify-units.test.ts`. Docker: `pnpm test:backup-restore` (hostile snapshots, drill, signals,
restore on a host with no stack) and `pnpm test:backup-remote`. See the commit messages for the
mutation checks.

## Review 4 (at `d0e2509`, "fix first"): findings and what was done

Head after the fixes: see the branch. Each fix is its own commit; the commit messages carry the
mutation checks.

1. **Ctrl-C during a live restore could leave chat down.** Reproduced with the reviewer's harness
   before the fix. A SIGINT to the process group 700 ms into the data swap left workerd Created.
   At 1200 ms Caddy was Created while the rollback said "previous stack is running again". At
   2000 ms a safety directory was left, and every later restore refused. During `compose up` there
   was a false success line. On a fresh host a SIGINT during `compose create` left a Created
   container and a volume. Root cause: spawnSync ran docker in node's process group, so the terminal
   signal killed the docker client mid-step. Fix (`1f49903`):
   - every docker call of a restore runs in its own session (`ops.runChildrenInOwnSession`), local
     and `--from`;
   - the local restore takes the lock through `withBackupLock`, with the same signal handling as
     `--from`;
   - rollbacks report success only after every service that ran before runs and health passes;
   - the swap commits by renaming `.confab-restore-old` to `.confab-restore-done`; a leftover
     `-old` is rolled back by the next restore; finalize is idempotent;
   - labelled data helpers that a killed client left are removed;
   - a fresh-host restore that fails before the swap removes what its `compose create` made.
   Docker cases (`e2a98e6`, red there, green after): SIGINT and SIGTERM to the group during stop,
   swap, up, health, and finalize, for `--from` and local. Each ends with exit 130/143, chat
   healthy, `/data` wholly the snapshot's, and nothing left. Also: a fresh host whose swap fails,
   and a fresh host with SIGINT during create.
2. **Repository text reached the terminal raw.** `validateManifest` now refuses any key or string
   holding a C0/C1 control, DEL, a format or bidi control, a separator, a BOM, or a lone surrogate.
   Printed identifiers must match the backup's own forms. The logger and `--list` make every line
   printable (`64d11fc`). There is a unit test per string field and key, and a Docker
   hostile-manifest case asserting no control byte in restore, `--list`, or drill output.
3. **The drill could stop the nightly backup.** The backup always wins: a backup or restore asks a
   live drill to give way (`.drill-yield-request`) and waits up to 5 min. The drill stops within a
   second or after the file it is hashing, records nothing, and exits 75. A drill that finds the
   lock held exits 75 at once. The unit gets `SuccessExitStatus=75` and `After=confab-backup.service`
   (`4a4a1c7`). Real-process unit tests, plus a Docker case: a backup during a drill's download
   succeeds and the drill exits 75.
4. **A failing drill was invisible in `status.json`.** New `drills` record per destination,
   written under the lock, validated by `parseStatus`, and kept by `buildStatus`. The closed code
   table gains the fetch refusals, and a drill can record `download_failed`. The false docs
   sentence is replaced (`4a4a1c7`). Issue 06 is not folded in: it is a run-level schema question
   for Phase 5.
5. **A root restore or drill failed on lchown.** restic 0.20.0 has no option to skip ownership. It
   ignores lchown EPERM only for euid > 0. The restore step now accepts exit 1 only when every
   error is an `lchown /restore/...: operation not permitted` and restic's count matches. Hardening
   is unchanged (`2eeabb9`). Docker: a shim runs restic as `--user 0:0` with `--cap-drop ALL`
   kept, adding DAC_OVERRIDE and FOWNER to stand in for root's ownership. restic exits 1 with 30
   lchown errors; the drill passes, and fails with `download_failed` at the previous commit. The
   staged owner does not matter (see the commit).
6. **Read-only commands took a lock.** probe, catalog, dump, ls, and restore pass `--no-lock`
   (`2eeabb9`). Docker: a repository with a 0555 `locks` directory lists and passes the drill.
   Done by hand: locking `snapshots` fails on it, and `--no-lock` succeeds.
8. **The space check trusted the repository's sizes.** The download is measured every 2 s. Past
   the checked total plus two blocks a file and 64 MiB, it is stopped and refused
   (`a0e12cc`). Unit-tested. A Docker repository whose content exceeds its declared sizes is not
   buildable with restic's tools: issue 09.
9. **CI.** A `backup-restore` job runs `scripts/test-backup-restore.mjs` with a 45-minute timeout.
   It builds the image, and the test pulls Caddy when it is missing (`42bb262`).


## Review 5 (at `a71914c`, "fix first"): findings and what was done

Each fix has a test that fails without it; the commit messages list the mutation checks.

- **M1. A leftover `.confab-restore-old` was rolled back silently and could discard live data.**
  Round 4 made the next restore put a leftover safety copy back first. After a restore killed during
  `compose up`, an operator who ran `docker compose up -d` and let users write lost those writes to
  the next restore that failed. The safe behaviour is back, and stronger. A safety copy is a refusal
  that names the volume and the two ways forward. With an existing `workerd` this is checked
  *before* configuration is written or `workerd` is stopped; the swap script also refuses (exit 3,
  `SafetyCopyPresentError`), for a volume that outlived its container. The ways forward are
  explicit flags under the backup lock: `--discard-safety-copy` (keep `/data`, delete the copy) and
  `--roll-back-to-safety-copy` (stop `workerd`, put the copy back, start it, wait for health).
  Finalize's `-done` rename stays. Docs: "Interrupted or partial restore" rewritten; the
  troubleshooting row names the new message. Docker (`runInterruptedRestorePhase`): the reviewer's
  scenario ends with a refusal and the live write still in `/data`; each flag does what it says.
- **M2. A drill killed with SIGKILL stopped every nightly backup.** `shouldStop` now sees the stop
  signal: the checksum pass returns to the event loop at least every 100 ms (it is async now), so
  SIGTERM reaches its handler and the pass stops before its next file. The lock records boot id, pid
  namespace and process start time; a drill's lock is taken over once the drill is proven gone
  (issue 02 has the rule). A dead backup's or restore's lock is still refused; the message names
  both units and all three scripts. The unit comment is true now. Tests with real processes
  (`backup-lock-yield.test.ts`): a drill killed with `kill -9`, a reused pid, a lock from another
  boot, a drill taking over a dead drill's lock, a running drill still asked to give way. Docker: a
  drill killed with `kill -9` mid-download; the next backup takes the lock over at once and removes
  the staging. The drill's fetch-and-check moved to `scripts/lib/restore-drill.mjs` so its stop
  wiring has a unit test.
- **1. The hidden-character check refused real manifests.** Refused now: C0/C1 controls, DEL,
  U+2028/U+2029, unpaired surrogates, strings over 4096. Strict shapes stay only where the writer
  always produced them (image ids, git commit, tool name, env keys, Compose and volume names, Caddy
  refs). Paths, branch, package.json values, `image.app.created` (also `""`), and the workerd version
  (a caret range from the package.json fallback) are free-form. Every print site (logger, `--list`,
  `sanitizeText`, validation problems, the `CONFAB_DEBUG` stack) writes invisible, bidi and control
  characters as `\u` escapes. The writer is unchanged from v0.1.0-beta.1 to HEAD apart from three
  renames; manifests generated by the released v0.2.0-beta.1 and v0.2.0-beta.2 writer code were
  refused at `a71914c` and are fixtures now (`manifest-history.test.ts`, 24 accepted historical
  forms, 12 refused). Pre-existing, not changed: every version's validator refuses `null` for
  `pinned.nodeBuildImage` and `caddyImage`, which the writer emits without a `FROM node:` line or a
  Caddy service (issue 10).
- **2. Data-helper timeouts were not bounded.** Helpers run with a name; on timeout the CLI is killed
  with SIGKILL and the container removed (`--init` was tried and dropped: a mutation showed it
  carried nothing once the container is removed by name, and it would let a terminal signal
  forwarded by the CLI stop a swap halfway) (a 2 s timeout on a shell that ignores
  SIGTERM returns in about 2 s, Docker case). A failed or timed-out swap is a failed step followed
  by the data rollback (the rollback first refuses if a helper still runs). The swap, rollback,
  finalize and inspection get a 1-hour timeout: with a real timeout the old 5-minute default would
  have cut a large genuine restore short. While the restore is in its live part, a child in the
  process group prints one line the moment a terminal signal arrives (unit test: under 1.5 s while
  a 4 s swap runs); node's own notice follows when the step ends. A signal sent to node's pid alone
  is still answered only when the current step returns.
- **3. A backup after a killed restore exited 0 and copied unverified data and the safety copy.**
  The backup refuses (`copy_failed`, with the safety-copy message) when the copy holds
  `.confab-restore-old`, commits nothing, and drops `.confab-restore-done`. The check runs after the
  copy (the backup has no helper image of its own), so `workerd` is stopped for the usual window. A
  restore of an older snapshot that holds either directory skips them and says so (Docker case);
  before, the snapshot's copy would have been merged into the new safety directory and moved into
  `/data` by a rollback.
- **4. The fresh-host rollback ran `compose down --remove-orphans`.** It removes only the containers,
  networks and volumes of the project that did not exist before, and starts again with
  `--no-deps` the services that ran before (a Caddy on its own). The log line says what was removed
  and what runs again. Unit seam test.
- **5. Leftover helpers of another install could be removed.** The helper label's value names the
  volume (or a hash of the bind path); the leftover filter matches it. Docker case: another
  install's exited helper is kept, ours removed.
- **6. The drill did not give way during the restic image pull.** The drill's yield watch is passed
  to `runForDestination` as `stop` and aborts the pull. Unit test.
- **7. A yield request dated in the future made every drill give way.** Fresh means between 1 s
  ahead and 15 s old. The test covers 60 s and 5 s ahead, which kills the `Math.abs` mutant.
- **8. Docs.** ADR 0009 no longer says the drill sets `lastVerifiedAt`; 83 minutes is 88 in the ADR
  and CHANGELOG (the drill wait).
- **9. The size watcher on bigalloc.** The limit counts slack in the filesystem's real allocation
  unit, max(statfs `bsize`, the blocks of a one-byte probe the restore writes in the staging
  directory before restic runs): needed + (2 × files + 16384) × unit. With 4 KiB blocks it is the old
  limit. Chosen over learning the unit from restored files (the repository writes those, and xattrs
  inflate blocks) and over an override (an operator finds it only after a false refusal). Tradeoff:
  on 64 KiB clusters a hostile repository may overshoot by up to 1 GiB before it is stopped.
- **10. Mutation gaps.** Tests now kill: the per-file block term, leftover-helper removal (Docker),
  a drill waiting for another drill, and three loosenings of the lchown acceptance (a newline in the
  path, another verb, non-JSON or JSON-string stderr). The pattern requires `lchown /restore/...:
  operation not permitted` with no refused character in the path.
- **11. `CONFAB_DEBUG=1` wrote the raw stack.** It goes through `printable`, in restore and backup.

## Review 6 (at `4797a7c`, "fix first"): findings and what was done

Each guard has a test that fails without it; the commit messages list the mutation checks.

- **M1. One interrupted restore made every nightly stop chat, copy `/data`, and fail.** The backup
  refused a copy that held `.confab-restore-old`, so nothing users wrote after the restore was in
  any snapshot. Now the backup removes every name that belongs to a restore
  (`.confab-restore-old`, `.confab-restore-done`, `.confab-restore-phase` and its temporary) from
  its copy before it hashes it, so the manifest's file list and checksums describe exactly what the
  snapshot holds. It commits the snapshot, prunes, uploads, and then exits non-zero with the new
  failure code `safety_copy_pending`, whose message says what each side holds and names the command
  or commands; the status hint and the docs' status table say so (`copy_failed`'s hint no longer
  carries this case). Exception, decided here: when the phase marker says `/data` is incomplete
  (`aside` or `partial`), a snapshot of it would be a damaged nightly that a later drill would pass,
  so nothing is committed and the run fails with the same code. A copy an older version left (no
  marker) is committed: chat may be running on that data, and it is what main backed up.
  Docker (`runInterruptedRestorePhase`): a restore killed during compose up, chat brought back, a
  write; the nightly commits it without the safety copy, uploads it to a destination of its own,
  records `safety_copy_pending` with the snapshot id and exits non-zero; after
  `--discard-safety-copy` that snapshot restores with the write.
- **F1. A partial safety copy looked like a complete one.** The swap's moves are one rename per
  entry, so a crash between them split the old data between `/data` and the copy, and the
  roll-back deleted `/data` before moving the copy back. Now the swap records its phase in
  `/data/.confab-restore-phase` (written to a new file, `sync -f`, renamed, `sync -f`, after
  syncing every earlier move) before each phase starts, and every command derives the state from
  that marker and the copy. The state table is in `scripts/lib/ops.mjs` above
  `RESTORE_STATE_PRELUDE`:

  | State | Marker | Copy | `/data` holds | Copy holds | Roll back | Discard | Backup |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | idle | none | absent | the live data | - | nothing | nothing | commits |
  | leftover | aside or swapped | absent | complete data | - | cleans up | cleans up | commits |
  | split | aside | present | part of the old data | the rest | moves the copy back | refuses | refuses |
  | partial | partial | present | an incomplete snapshot copy | all of the old data | moves `/data` into `.confab-restore-done`, then the copy back, then deletes it | refuses | refuses |
  | swapped | swapped | present | the snapshot, unverified, plus chat's writes | all of the old data | as partial | finishes (renames the copy, then deletes it) | commits, fails |
  | legacy | none | present | unknown | all or part of the old data, or part deleted | refuses | refuses | commits, fails |
  | unknown | anything else | | | | refuses | refuses | refuses |

  The swap goes idle, aside (split), partial, swapped; the finish renames the copy (the commit,
  leftover) and cleans up (idle). The roll-back goes swapped, partial (moving `/data` aside), aside
  (moving the copy back), leftover, idle. A move is a rename and never overwrites, so an entry is in
  one place, and a name in both stops the roll-back with the name. Nothing is deleted until what
  replaces it is complete. `--discard-safety-copy` acts only in swapped; in split and partial it
  refuses and names the roll-back, which moves the copied entries back. Both refuse legacy volumes
  (docs: "A safety copy this version cannot read" gives the manual steps). A restore skips every
  reserved name inside an older snapshot, as before.
  Docker: `runRestoreCrashMatrixPhase` runs the real helper scripts in the pinned helper image with
  every `mv`, `cp`, `rm`, `rmdir`, `mkdir` and `chown` counted, and exits the script at each count
  (what a kill there leaves). It visits every crash point of the swap, of the roll-back from every
  one of those points, and of the finish; checks the roll-back always ends with the old data
  complete, discard keeps the snapshot's complete data or refuses with the volume unchanged, a new
  restore refuses unchanged, a state that says swapped always holds the complete snapshot, the
  backup's reading of a copy agrees with the helper's at every point, and legacy and conflict cases
  are refused unchanged. `runSafetyCopyCommandsPhase` drives both commands through the CLI from
  legacy, split, partial and swapped.
- **F2. The lock takeover let two or three runs hold the lock.** Replaced: takers of a dead
  drill's lock are serialised by a sentinel named for its inode, created whole with link(2); only
  its maker re-reads the lock and unlinks it, and only if it is the same inode with the same text.
  A sentinel whose maker is proven gone is passed over for the next generation. The path is never
  empty while a live run holds the lock. Race harness: 2, 4, 12 and 24 takers, 25 rounds each, never
  two holders; at the parent 7 of 8 rounds at 12 takers overlapped; with the re-check removed 10 of
  10.
- **F3. The roll-back failed when workerd did not stop cleanly.** A non-zero exit is accepted once
  the container no longer runs (its data is being replaced); a workerd that still runs makes it
  fail before anything changes, with chat still up. After `--discard-safety-copy` workerd is as it
  was. After `--roll-back-to-safety-copy` a workerd that ran runs again (health waited for), a
  stopped one stays stopped; if the data roll-back fails after the stop, workerd stays stopped and
  the message says to run the command again. Docker: the split roll-back runs with `compose stop`
  replaced by `docker kill` (exit 137).
- **F4. The commands' signal lines were false.** The notice now says the command cannot stop
  halfway and runs to its end; after it, a line says it ran to its end and whether it succeeded,
  and the exit is 128 plus the signal. Docker: SIGTERM to the group during the swapped roll-back's
  stop, exit 143, both lines.
- **F6. Mutation survivors.** `holderStatus`'s rule is the pure `judgeHolder`, with unit tests for
  the zombie and dead states, the pid namespace check and its null half; `takeOverDeadDrillLock`
  has unit tests for the re-check (another file, a reused inode, the same text in another file), a
  live sentinel and a dead one.
