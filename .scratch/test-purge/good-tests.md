# Good tests

Tests that caught a real mistake or stopped a regression between 2026-12-16 and 2026-12-24. Don't delete or loosen one of these without another test that catches the same mistake.

**Where this comes from:** every failed CI run of a pull request in that time, and the 348 test runs with a failure in 130 local agent transcripts. A test is listed when it failed and the product was then corrected, not the test. For the local failures, an agent read the transcript and judged that. For the CI failures, the commit that fixed it is named.

## Seen on CI

| Test | What it caught |
| --- | --- |
| `test/unit/container-hardening.test.ts`: names the same images in the scripts, so a Dependabot update has to change both | Three Dependabot updates that changed a Docker image in one place and not in the other |
| `test/browser/phone.spec.ts`: keeps clear of the rounded corners in the Home Screen app | Long menus ran under an iPhone's corners (`0958a04`) |
| `test/browser/photo-previews.spec.ts`: a large photo is shown from its small preview, in a place that doesn't move, and opens in full | Photo previews were broken in Safari (`e58692c`) |
| `test/browser/photo-previews.spec.ts`: a browser that can't write WebP makes a JPEG | The same |
| `test/browser/mark-unread.spec.ts`: marking unread works on a phone | A place opened again while it was being marked as unread stayed unread. It looked like a flaky test until 2026-12-24 |
| `test/browser/mark-unread.spec.ts`: a Reply is unread in its Thread until the Thread is opened again | The same, in a Thread |

## Seen in local work

| Test | What it caught |
| --- | --- |
| `test/unit/security-fanout-audit.test.ts`: delivers each frame to exactly its authorized audience across a randomized 300-User run | Publishing read the Custom status outside the transaction |
| `test/unit/security-fanout-audience.test.ts`: every publish still reaches exactly its audience, so each builder's access rule holds on its own | The same |
| `test/unit/security-fanout-audience.test.ts`: never sends private Channel or DM content to a non-member Admin or a demoted Admin | The same |
| `test/unit/security-fanout-audience.test.ts`: publishUserUpdated reaches exactly its audience and revokes stale sockets in it | The same |
| `test/unit/search.test.ts`: asks FTS5 only for matches in the caller's Conversations and reads one page in index order | A search that scanned the whole index (the test had another name then) |
| `test/unit/search.test.ts`: reaches Messages only through the caller's Conversations when there is no text query | The same, and Messages with no search key that Search left out |
| `test/unit/search.test.ts`: indexes root Messages, DMs, Replies, and Attachment filenames, updates on edit, removes on Tombstone, and enforces ADR-0003 and rate limits | A read-state query that returned nothing after a refactoring |
| `test/unit/messages.test.ts`: shares the per-Member messageSend window across Channel and DM sends without blocking other Members | The same |
| `test/unit/topics-and-pins.test.ts`: pins roots and Replies newest-first, enforces idempotency, 25-pin cap, Tombstone auto-unpin, ADR-0003, deactivated DMs, and rate limits | The same |
| `test/unit/topics-and-pins.test.ts`: enforces Admin-only on #general, membership on other Channels, ADR-0003 on private Channels, and rate limiting | The same |
| `test/integration/search-rebuild.test.ts`: retries a failed unit with backoff, naming where it stopped, while the Workspace serves | An alarm set to the moment of the one that was running, which workerd drops |
| `test/browser/quiet-hours.spec.ts`: Quiet hours are set in the settings, and changed with the keyboard | A slow answer to a save that overwrote a newer setting |
| `test/browser/context-menus.spec.ts`: keeps a menu open when another member's message auto-scrolls the timeline, and closes it on wheel | A menu that closed when somebody else wrote |
| `test/browser/context-menus.spec.ts`: closes the menu when focus moves to the Quick Switcher and lets Escape close the dialog | A menu that stayed open behind the dialog |
| `test/browser/context-menus.spec.ts`: runs a keyboard-only flow with Shift+F10, arrows, typeahead, Enter, Escape, and focus restoration | Escape in a submenu closed the whole menu |
| `test/browser/context-menus.spec.ts`: keeps a hand-picked recipient over ?to= and explains a ?to= that matches no active member | The address replaced a recipient the user had picked |
| `test/unit/context-menu-state.test.ts`: matches typeahead against the label without its leading emoji and spaces | Items that start with an emoji were never found by typing |
| `test/unit/mail-message.test.ts`: encodes equals signs, non-ASCII bytes, and trailing white space | A trailing space that was not encoded |
| `test/unit/mail-templates.test.ts`: invite email with … as both names, for joined family emoji and for 79 astral combining marks | Names that made a subject longer than its limit |
| `test/unit/mail-deliver.test.ts`: never throws: an unusable mail configuration is an internal_error outcome, not an exception | A wrong mail configuration that escaped as an exception |
| `test/integration/password-reset-email.test.ts`: caps concurrent sends for the reset path and the Admin routes together | A limit that each route counted for itself |
| `test/browser/password-reset-email.spec.ts`: sign-in, the form, and the confirmation fit without sideways scrolling | A link too small to tap on a phone |
| `test/unit/compose-env-file.test.ts`: refuses every other COMPOSE_ or CONFAB_ENV_FILE setting, in any syntax Compose reads | A refusal that didn't say which lines |
| `test/unit/compose-env-file.test.ts`: accepts the shipped env example, whose COMPOSE_FILE line is commented out | An example file that Confab itself refused |
| `test/unit/backup.test.ts`: accepts every setting the env example documents, so such a snapshot stays restorable | A documented setting that made a snapshot impossible to restore |
| `test/unit/backup-run.test.ts`: never writes a status its own parser refuses, and keeps the history that is there | A clock set back made the backup status unreadable |
| `test/unit/backup-run.test.ts`: fails a run whose status the parser refuses, which would otherwise end well and tell no one | A failed report that looked like a success |
| `test/unit/backup-run.test.ts`: has nothing to say about settings that are fine | The result of a drill was not recorded |
| `test/unit/backup-run.test.ts`: records a destination the last backup has no entry for, and writes nothing without status.json | The same |
| `test/unit/backup-run.test.ts`: records a pass and a failure under drills, leaves lastVerifiedAt to the nightly, and says what the last backup uploaded | The same |
| `test/unit/backup-status.test.ts`: writes a duration a clock set back made negative as 0, so the parser takes the file and the history survives | A clock set back made the backup status unreadable |
| `test/browser/backup-status.spec.ts`: an open page picks up a new report, and a report it cannot refresh keeps growing old | An open page that went on showing the old success |
| `test/unit/remote-fetch.test.ts`: refuses a manifest that claims more bytes than the disk has free, before listing or downloading | A size that was wrong by the last line break |
| `test/unit/remote-fetch.test.ts`: probes, looks the snapshot up by both tags, dumps the manifest, lists, downloads, and hands the staged copy over | The same |
| `test/unit/online-snapshot-helper.test.ts`: fails when the metadata names a blob of another size | A wrong reason for a refused snapshot |
| `test/unit/restore-process.test.ts`: warns when the snapshot is taken, naming what the restore would refuse | A warning that a backup no longer gave |
| `test/unit/restore-process.test.ts`: on a new host, removes the restored containers, then deletes the env file it created | A roll-back that deleted the env file before Compose had used it |
| `test/unit/restore-process.test.ts`: rejects tampered manifests (unknown name, external non-env/compose, setuid mode, world-readable env) before any disk write | `restore.mjs` did not start (a syntax error) |
| `test/unit/manifest-history.test.ts`: the CONFAB_DEBUG stack trace of restore.mjs | The same |
| `test/unit/manifest-history.test.ts`: restore --list of a snapshot whose workerd version holds a ZWJ and a bidi override | The same |
