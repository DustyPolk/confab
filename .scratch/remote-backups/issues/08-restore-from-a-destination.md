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

## Review 7 (at `f51f546`, "fix first"): findings and what was done

Each guard has a test that fails without it; "Mutation checks" below says how each was confirmed.

- **M1. A full disk during the swap left `/data` empty or partly copied, and chat was started on
  it.** `roll_back` from `partial` made `.confab-restore-done` and wrote its marker before anything
  freed space, so after the copy's ENOSPC it failed again and again, and `rollbackRestore` still ran
  `compose up`. Reproduced with the reviewer's `enospc2.sh` at `f51f546` (state stays `partial`,
  `/data` empty, the copy whole, every re-run fails the same way). Now:
  - From `partial`, the roll-back deletes `/data`'s entries outside the restore's names (an
    incomplete copy of a snapshot that is still whole) first, then writes marker `aside` (after
    space was freed; `commit_phase` syncs the deletions before the rename), then moves the copy
    back. A crash between the deletion and the marker reads as `partial` again: deleting the rest
    and writing the marker run again. No `.confab-restore-done` on this path.
  - From `swapped`, a new marker `undoing` replaces the reuse of `partial`, so the roll-back's
    deletion can never reach the restored data: `undoing` writes its marker, makes
    `.confab-restore-done` and writes the next marker (`aside`) to its temporary file, all before
    the first move; the moves need no space; the final step is a rename. Decision for the
    automatic rollback after a failed health check when even those small writes find no room: it
    moves nothing, the restored data stays complete in `/data` (state `swapped`, or `undoing` with
    nothing moved), chat stays stopped, and the error says what each side holds and to free space
    and run `--roll-back-to-safety-copy`. The restored data is never deleted to make room. The
    preflight margin keeps room for these writes unless something else fills the disk.
  - `rollbackRestore` starts nothing when the data was not rolled back. It reads the state and
    says "/data is not complete: it holds ..., and .confab-restore-old holds .... Chat was left
    stopped on purpose." with what to run (or "/data is not the data from before the restore" in
    `swapped`). The "previous stack is running again" line is reachable only after a data
    roll-back that succeeded; the fresh-host summary no longer says it rolled back `/data` when it
    did not.
  - Preflight (c): with an existing `workerd`, the restore-state helper also reports the free
    blocks and block size of `/data`'s file system (`stat -f`, no extra container), and the restore
    refuses before configuration is written or `workerd` stopped when `bytes + (2 × files + 16384)
    × block size` (the download watcher's formula) exceeds the free space; the message gives both
    figures. Not checked on a host with no `workerd` (the volume is new and empty there; a copy that
    runs out of space is rolled back by the fix above).
  - Tests: crash matrix extended with ENOSPC injected from each write of the swap and of the
    roll-back from every crash point of the swap (`mkdir`, `cp`, the marker's `printf` fail;
    a `cp` that fails has written what it copied; the disk stays full until the script deletes
    something): the swap's own roll-back always ends with the old data on that disk, the roll-back
    from `partial` always ends on a full disk, from `swapped` it keeps the snapshot complete in
    `/data` until it can go on, and a re-run once space is free completes, then a new restore
    succeeds. A real 4 MB tmpfs case (`runRestoreOnFullDisk`): the copy's ENOSPC is rolled back
    byte for byte; the roll-back from `swapped` on a full disk changes nothing and completes once
    space is free. Full stack (`runSmallDataVolumePhase`): the data volume is a tmpfs volume
    (Compose labels, kept mounted by a holder container) made before the fresh-host restore; a
    restore that does not fit is refused with the figures, `workerd` untouched; a restore whose
    copy runs out of space (a shim fills the disk after the check, once `workerd` stopped) is rolled
    back by itself, `/data` hashed byte-identical before and after, chat healthy, and the nightly
    then succeeds. Unit: M1b and the preflight in `restore-process.test.ts`.
- **CHANGELOG.** The `[Unreleased]` line saying a SIGKILLed restore is rolled back by the next
  one is replaced (the next restore refuses and names the command); the restore entry gains the
  start retry and the backup's advice; a new entry covers the space check and the full-disk
  rollback. Released sections are byte-identical to `v0.2.0-beta.2`.
- **1. Legacy safety copy.** Upgrade note in CHANGELOG and `docs/release-notes.md` (new "Upgrade
  notes for the next release"): what it is, how to see it, what the nightly does, what to do. The
  `safety_copy_pending` hint now says the journal names the command, and names the manual steps
  for a copy with no phase marker.
- **2. Legacy manual step 1.** Replaced "holds the whole data directory" with a check against the
  snapshot's manifest (a helper hashes `/data`, a `node -e` compares with `manifest.json`: missing
  files, and changed files other than SQLite), and the operator copies the volume aside with `tar`
  before anything is deleted.
- **3. Name clash after chat was started on an incomplete volume.** New docs section "Chat was
  started on an incomplete volume": stop `workerd`, `tar` the volume aside, move each entry the
  roll-back names out of `/data`, re-run; for `partial`, say that the roll-back deletes what chat
  wrote and that the `tar` keeps it.
- **5. `--roll-back-to-safety-copy` when only the start fails.** With `workerd` to start again, the
  data roll-back now leaves `/data` `leftover` (the clean-up runs after `workerd` runs). If the start
  fails, the error is the roll-back's own sentence plus "Only starting workerd again failed: ...
  /data holds the data from before the interrupted restore, complete. ... run
  --roll-back-to-safety-copy again: it starts workerd." A re-run in `leftover` with `workerd`
  stopped starts it, then cleans up. The nightly no longer says "Start the service" when `workerd`
  exited non-zero on a volume whose state refuses a backup (`split`, `partial`, `undoing`,
  `unknown`): it fails with `safety_copy_pending` and "Do not start workerd before you resolve it".
- **6. `restoreStateOfCopy`.** Reads the marker as `$(cat)` does (trailing newlines dropped, nothing
  else) and looks it up with `Object.hasOwn`, so `" swapped"`, `"swapped\r"`, `"\nswapped"` read
  as unknown and `constructor`, `toString`, `__proto__` no longer return a non-string. The crash
  matrix runs 14 such markers, with and without a copy, through the helper and compares.
- **7. Empty safety copy, and the suite's helper filter.** A `split` whose copy is empty (stopped
  just after `mkdir`) commits the nightly (the data is complete) and still fails with
  `safety_copy_pending`, with its own message. `dataHelperContainers()` keeps only helpers whose
  label names one of this run's volumes; `waitForRestoreChildren` uses it.

State table (also above `RESTORE_STATE_PRELUDE` in `scripts/lib/ops.mjs`):

| State | Marker | Copy | `/data` holds | Copy holds | Roll back | Discard | Backup |
| --- | --- | --- | --- | --- | --- | --- | --- |
| idle | none | absent | the live data | - | nothing | nothing | commits |
| leftover | aside or swapped | absent | complete data | - | cleans up (the command: starts a stopped `workerd` first) | cleans up | commits |
| split | aside | present | part of the old data | the rest | moves the copy back | refuses | refuses (an empty copy: commits, fails) |
| partial | partial | present | an incomplete snapshot copy | all of the old data | deletes `/data`'s entries, marker aside, then as split | refuses | refuses |
| swapped | swapped | present | the snapshot, unverified, plus chat's writes | all of the old data | marker undoing, then as undoing | finishes (renames the copy, then deletes it) | commits, fails |
| undoing | undoing | present | the restored data or part of it; the rest in `.confab-restore-done` | all of the old data | `.confab-restore-done` and the next marker written first, then `/data` moved into it, marker aside, then as split | refuses | refuses |
| legacy | none | present | unknown | all or part of the old data, or part deleted | refuses | refuses | commits, fails |
| unknown | anything else | | | | refuses | refuses | refuses |

The roll-back from swapped goes swapped, undoing (moving `/data` aside), split (moving the copy
back), leftover, idle; from partial: partial (deleting the incomplete copy), split, leftover, idle.

### Mutation checks

Each guard was removed or reversed in a scratch copy of the tree, and the test named was run
against it; each failed, and passes on the real code.

| Guard | Mutation | Failing test |
| --- | --- | --- |
| M1a, the roll-back from partial at `f51f546` | old `ops.mjs` with the new crash matrix | 8 failures: `swap.10-13 (partial)` on a full disk, `swap-full.3-6` |
| M1a, swapped goes through `undoing` | `set_phase partial` again | crash matrix: "a roll-back from swapped reached partial, whose roll-back deletes /data" (9) |
| M1a, partial frees space first | `mkdir .confab-restore-done` and the marker before `remove_entries` | crash matrix: the roll-back on a full disk from partial (21) |
| M1a, partial deletes the incomplete copy | no `remove_entries` | crash matrix (188) |
| M1a, `undoing` writes before it moves | the next marker after the moves | crash matrix: `swap.14.rollback-full.2 (undoing)` |
| `undoing` in the shell reader | removed | crash matrix: state unknown (12) |
| M1b, no start without the data | `if (false)` | `restore-process`: "leaves chat stopped, and says why and what to run" |
| c, the preflight | `if (false)` | `restore-process`: "is refused before anything is stopped or written" |
| 5, the marker stays until workerd runs | `keepLeftover: false` | `restore-process`: "--roll-back-to-safety-copy says the data is back" |
| 5, the re-run in leftover starts workerd | `if (false)` | same |
| 5, the message says only the start failed | `throw error` | same |
| 6, no trimming | `.trim()` | `copied-data-safety` (5) |
| 6, own-property lookup | `byMarker[marker] ?? "unknown"` | `copied-data-safety` (6) |
| 7, an empty split commits | without `\|\| emptyCopy` | `copied-data-safety`: the empty-split case |
| 5, the backup's advice in a refused state | `if (false)` | Docker suite, partial case of `runSafetyCopyCommandsPhase`: the nightly said "Start the service, confirm health, and rerun the backup" (exit 1 after 447 s) |

`BACKUP_TEST_SKIP_BUILD=1 pnpm test:backup-restore` took 517 s at `a52cc93` (baseline 524 s): the
new size-limited phase and the extra cases cost less than the 570 s budget allows.


## Review 8 (at `b22d878`, "merge"): the small items, and what was done

Each guard has a test that fails without it; "Mutation checks" below says how each was confirmed.

- **1. A roll-back that a full disk stopped said the follow-up "starts workerd again".** It did
  not: the restore's roll-back had stopped `workerd`, so `--roll-back-to-safety-copy` left it
  stopped, and the stopped container was the one `up -d --force-recreate` made from the snapshot's
  configuration. Now, when the data roll-back does not finish, the restore writes
  `.restore-left-chat-stopped` in the backup directory (`/data` may be full, so not there): a new
  file, `fsync`, rename, directory `fsync`, holding the services to wait for. With it,
  `--roll-back-to-safety-copy` treats the stack as one to start again: it keeps the marker until
  the stack runs, then runs `docker compose up -d --force-recreate --remove-orphans` (recreating
  from the configuration in place, which the roll-back had put back), waits for each recorded
  service and for health, cleans up, and deletes the record; a failed start leaves `leftover` and
  the record, and a re-run brings the stack up. A new restore deletes an old record before it goes
  live. If the record cannot be written, the message says so and names `docker compose up -d
  --force-recreate`. `set_phase` (and the `undoing` step's marker write) now go through
  `write_marker`, which says "Could not write the restore's phase marker (X) ...; the file system
  that holds /data has N blocks of B bytes free." (busybox `printf` says nothing on ENOSPC;
  `echo` would say "write error", but the crash matrix injects ENOSPC through `printf`.) Message,
  table row and CHANGELOG say what happens.
- **2. A roll-back on a volume chat ran on deleted what it wrote.** In `split`, `partial` and
  `undoing` the command now refuses, changing nothing, while `workerd` runs (always), or when its
  `State.StartedAt` is in a later second than the phase marker's mtime (the restore-state helper
  now also prints `restore-phase <marker> <mtime>`; the restore stops `workerd` before it writes a
  marker, so a later start is someone else's). The refusal names "Chat was started on an
  incomplete volume". The procedure stops `workerd` before the roll-back, and its `StartedAt` is
  then still after the marker, so step 3 needs `--discard-writes-to-incomplete-data` (accepted only
  with `--roll-back-to-safety-copy`; never with `workerd` running).
- **3. The manifest check passed a cut-short SQLite file.** It now hashes and sizes each file,
  prints `incomplete: PATH N of M bytes` for a short one, and prints the reassuring line only when
  nothing is missing or short. The guidance accepts a `changed:` line only for a SQLite file, at
  least the manifest's size (the check ensures it), and only if chat ran since that restore. Run
  literally (only `PROJECT` and `SNAPSHOT` changed; a scratch volume holding a 495616-byte
  `do-sqlite/db.sqlite` and `r2/blob`, a manifest of both, and a `.confab-restore-old`):

  ```text
  === truncated database (4096 of 495616 bytes)
  incomplete: do-sqlite/db.sqlite 4096 of 495616 bytes
  1 file(s) of the snapshot are missing from /data or shorter there: /data is not complete
  === complete
  every file of the snapshot is in /data, none of them shorter than in the snapshot
  === complete, database grown by chat
  changed: do-sqlite/db.sqlite
  every file of the snapshot is in /data, none of them shorter than in the snapshot
  ```
- **4. A cut-short finish read as a finished roll-back.** The "starts workerd" branch now needs
  marker `aside`. With marker `swapped` (the finish renamed the copy, so the restore had been
  verified and committed) the command says so, and that it deleted `.confab-restore-done`, the data
  from before that restore, which the clean-up had not yet removed; `workerd` is not touched.
- **5. "Start the service" on a `legacy` volume.** The decision moved into
  `ops.stoppedWorkerdFailure`: `legacy` now fails with `safety_copy_pending`, "/data may not be
  complete. Do not start workerd before you resolve it."
- **6. Wording.** The lock message names "Interrupted or partial restore" (a unit test now checks
  that every `"X" in docs/deployment.md` in the backup and restore scripts is a heading there).
  The empty-copy message says the roll-back removes the copy, the marker and a
  `.confab-restore-done` an earlier roll-back left, and does not move or delete the data in
  `/data`. `partial` says "a roll-back stopped while deleting that copy". The docs say a roll-back
  from `swapped` needs about three blocks, and that with less it stops having moved nothing. "Chat
  was started on an incomplete volume" is three blocks: step 1 in a `( set -eu ... )` subshell
  that writes under a `KEEP` directory the operator chooses and prints its last line only on
  success, step 2 joined with `&&`, step 3 alone with the new flag; then put the configuration back
  and `docker compose up -d --force-recreate`. Run as this host's non-root docker-group user on a
  scratch volume in phase `aside` (`docker compose stop workerd` replaced by an echo, as there was
  no stack): with `KEEP=/root/confab-kept` block 1 printed `mkdir: cannot create directory
  '/root': Permission denied` and stopped (no tar, no "step 1 done"); with a writable `KEEP` it
  wrote the tar (all entries, the copy and marker included); block 2 moved `r2` out. Step 3 runs in
  the Docker suite (below).
- **7. No way past the space check.** `--skip-free-space-check` (restores only); the refusal and
  the table row name it; with it the check logs a warning "(--skip-free-space-check: not
  enforced)".

Tests. Unit (`restore-process.test.ts`, `copied-data-safety.test.ts`,
`docs-restore-references.test.ts`): the record and the follow-up `up -d --force-recreate`; a
stopped `workerd` with no record stays stopped; refusals in `partial` (running), `split` and
`undoing` (started after the marker) with nothing stopped or rolled back; the flag goes on when
stopped and never when running; a start in the marker's own second goes on; `leftover` with
`swapped`; the skip flag; `stoppedWorkerdFailure` for every state; the docs headings. The "only the
start fails" test moved from `split` to `swapped`, since a running `workerd` on `split` is now
refused. Docker suite: in `runSafetyCopyCommandsPhase`, the roll-back refuses `split` with chat
running (then rolls back once `workerd` is stopped, since it started before the marker); the
unclean-stop and failed-start case moved to `swapped`; on `partial` with `workerd` started by hand
it refuses while it runs and after it was stopped, and rolls back with
`--discard-writes-to-incomplete-data`. In `runSmallDataVolumePhase`: a restore whose health check
fails (`CONFAB_HEALTH_URL` on port 9) while a shim fills the tmpfs volume once the roll-back has
stopped the restored `workerd` exits 1 with `CRITICAL ... Could not write the restore's phase
marker (undoing) ...; ... has 0 blocks of 4096 bytes free`, leaves chat stopped and writes the
record; after the filler is removed, `--roll-back-to-safety-copy` exits 0 with "The restore had
left the stack stopped; it is up again with the configuration in place (caddy, workerd); ...
returned HTTP 200", `/data` hashed byte-identical with the hash taken when the restore stopped
`workerd`, a new `workerd` container whose `com.docker.compose.config-hash` equals `docker compose
config --hash workerd`, and the record gone. (The first version filled the disk at the restore's
`up`; stopping `workerd` then freed the WAL's blocks and the roll-back went through. The fill now
comes after that stop, as in the review.)

### Mutation checks

Each guard was reversed in place, the test named was run, and the file was checked out again.

| Guard | Mutation | Failing test |
| --- | --- | --- |
| 1, the record | no `recordChatStopped` | "after its roll-back could not put the data back ..." |
| 1, start again with a record | `restart = container.state.running` | same |
| 1, recreate rather than start | `if (true)` before `startWorkerdContainer` | same |
| 1, the marker write says why | the `echo` in `write_marker` removed | real roll-back script on a full 64 KiB tmpfs in `swapped`: stderr empty, as in the review (with it: "... has 0 blocks of 4096 bytes free.") |
| 2, the refusal | `if (false)` | the three "refuses" cases and the flag test (4) |
| 2, `StartedAt` after the marker | only `running` | "refuses" `split` and `undoing` (2) |
| 2, the flag goes on | `!discardWrites` dropped | "--discard-writes-to-incomplete-data rolls back ..." |
| 2, never with `workerd` running | `running ||` dropped | same |
| 2, the marker's own second | `>= phaseMtimeMs` | "goes on when workerd last started before ..." |
| 4, marker `aside` | `phase === "aside"` dropped | "never says the data from before is back ..." |
| 5, `legacy` | `\|\| state === "legacy"` dropped | `copied-data-safety`: "never says to start it ... (legacy)" |
| 6, the lock's heading | "An interrupted restore" again | `docs-restore-references` |
| 7, the flag | `&& !config.skipFreeSpaceCheck` dropped | "goes past the free-space check ..." |
| 7, the refusal names it | sentence removed | "is refused before anything is stopped or written ..." |
