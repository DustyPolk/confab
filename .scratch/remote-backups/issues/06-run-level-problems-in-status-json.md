# `status.json` has no place for a problem that belongs to the run, such as a malformed ping URL

Status: done on `feature/backup-status` (Phase 5), awaiting review

Found while fixing review round 3, finding M2 (`feature/backup-destinations`).

## What happens now

A malformed `CONFAB_BACKUP_PING_URL` (for example typed without `https://`) no longer stops the
backup. The run logs a warning at the start, takes the local snapshot, uploads, and exits non-zero
with "... is committed, but CONFAB_BACKUP_PING_URL must be an http or https URL ..., so no ping was
sent". The journal and the exit status record it. `status.json` does not: it has one entry for the
local snapshot and one per destination, and the local entry is `ok`, which is true of the snapshot.
The same goes for a settings problem that names no destination (for example `CONFAB_DESTINATIONS`
holding only an invalid ID): every destination it can name is recorded as `config_invalid`, but
when it can name none, only the journal and the exit status show it.

## Why it was not done now

It needs a new field in `status.json` (for example `run: { problems: [<code>] }`), which changes
the file's schema (version 1, parsed strictly by `parseStatus`) and the shape Phase 5's Admin
status route will read. That is a schema decision for Phase 5, not a fix.

## To decide

- Add a run-level list of closed problem codes (`ping_url_invalid`, `settings_invalid`) to
  `status.json` with a schema version bump, or
- leave it to the journal and the exit status, and say so in the Admin page's help text.

## Decided and built (Phase 5)

`status.json` version 2 has `run: { problems: [...] }` with `ping_url_invalid` and `settings_invalid`.
`settings_invalid` covers an invalid online-capture setting and a destination setting that belongs to
no one destination. The scripts read version 1 and carry its history forward, and the Admin page shows
each problem in words.
