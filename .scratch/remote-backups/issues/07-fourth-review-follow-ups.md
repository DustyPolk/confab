# 07: Follow-ups from the fourth review of backup destinations

Status: partly done. Done: 1, 2, 4, 6, 7 (Phase 2), 3 (Phase 5, `feature/backup-status`). Open: 5.

**Done in Phase 2:**

- Item 1: `stopBoundMs` and `stopTimeoutWarnings` in `scripts/lib/destination-config.mjs` give the bound (grace + 10 s settle + 5 s restart + health wait + 10 s ping, 115 s at the defaults); the run reads `TimeoutStopSec` with `TimeoutStartSec` in one `systemctl show` and warns when it is too short. The service comment and `docs/deployment.md` state the bound. Tested in `destination-config.test.ts`.
- Item 2: every `CONFAB_DEST_` key the pattern does not parse is a run-wide problem. Tested.
- Item 4: `scripts/test-backup-restore.mjs` runs a backup with `CONFAB_DESTINATIONS=loc` and checks the `settingsInvalid` exit branch (non-zero, "see above", local snapshot taken, no destination named as failed).
- Item 6: the cut-short-stop step in `scripts/test-backup-remote.mjs` waits for a marker the container's trap touches, and for the container to finish stopping, instead of a fixed 5 s.
- Item 7: the ping paragraph in `docs/deployment.md`, ADR 0009, and `env/backup.env.example` now say a signal during the preflight sends no ping.

**Item 3, done in Phase 5:** the entries are kept, the run records `settings_invalid`, and an entry whose
`lastAttemptAt` is not the file's `updatedAt` reads as not attempted in the latest run, in
`pnpm backup:status` and on the Admin page. No field was added: every entry a run writes already
carries the run's time.

**Before Phase 5:** item 3 (a stale `status.json` entry when no destination can be named; the item 4 test shows the entries are kept, not that they should be) and item 5 (`systemdStartTimeoutMs` was replaced by `systemdTimeouts`, which still has no test of its InvocationID check and still misses user units).

**Found by:** fourth independent review of `feature/backup-destinations` at `2076bb6`. Its verdict was merge. None of these breaks an invariant.

1. **The stop-time claim is wrong for the local phase.** `deploy/systemd/confab-backup.service` (comment near line 48) says a stopped run exits within about 30 seconds, and `docs/deployment.md` says "within seconds". If `systemctl stop` lands during the workerd stop, the exit path is settle (grace + 10 s) + start + health wait (`CONFAB_HEALTH_TIMEOUT_SECONDS`, 60 s) + ping (10 s), about 112 s against `TimeoutStopSec=2min`. An operator who raises the health timeout to about 70 s gets a SIGKILL during the health wait, which leaves the lock (issue 02). With a `stop_grace_period` of about 100 s the SIGKILL lands during the settle wait and workerd stays stopped. Document the bound (grace + 10 s + health timeout + 10 s ≤ `TimeoutStopSec`), or derive `TimeoutStopSec` from it and warn at run time, as the run already does for `TimeoutStartSec`.
2. **Two kinds of typo are ignored silently.** The key pattern in `scripts/lib/destination-config.mjs` (`/^CONFAB_DEST_([A-Z0-9]+)_([A-Z_]+)$/`) does not match a key with a lowercase ID (`CONFAB_DEST_loc_REPOSITORY`) or a trailing digit (`CONFAB_DEST_LOC_KEEP_DAILY2=1`). The run exits 0 and the setting is ignored. Defaults apply, so nothing goes elsewhere, but `env/backup.env.example` says a setting is "never silently skipped". Flag every `CONFAB_DEST_*` key the pattern does not parse.
3. **`status.json` keeps a stale entry when no destination can be named** (for example `CONFAB_DESTINATIONS=loc`). The run exits 1 with a correct log message, and `status.json` still shows the previous `LOC: ok`. Same root as issue 06. Settle it before Phase 5 reads the file.
4. **One exit guard has no test.** The `else if (outcome.settingsInvalid)` branch in `scripts/backup.mjs` is the only thing that makes the run in item 3 exit non-zero. Add a case with a run-wide problem and no nameable ID.
5. **`systemdStartTimeoutMs` (`scripts/lib/backup-run.mjs`) has no test and misses user units.** It never fails a run. A hung `systemctl` adds 10 s inside the lock before workerd stops. Removing its InvocationID check survives every unit test.
6. **`pnpm test:backup-remote` can fail falsely on a slow runner.** The cut-short-stop step kills `docker stop` 500 ms in and sleeps a fixed 5 s. Wait for a marker the container's trap touches.
7. **"A signal still pings /fail" is too broad.** A signal during preflight, before the lock and its handlers exist, ends the run with no ping and no `status.json`. Nothing is stopped or held. Correct `docs/deployment.md` and ADR 0009.
