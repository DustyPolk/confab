# 01: Edit and delete scan the whole search index

**What to build:** Make removing a Message's FTS5 entry an indexed lookup. Today `updateMessageSearchIndex` and `removeMessageFromSearchIndex` run `DELETE FROM message_search_fts WHERE message_id = ?` (`src/worker/domain/search-index.ts:64`, `:80`). `message_id` is an UNINDEXED FTS5 column, so SQLite scans every row of the search table inside the edit or delete transaction.

**Status:** needs-triage

**Evidence:** `node scripts/bench/send-fanout.mjs --runs 5` on a 50,021-Message dataset reports `edit.tx` at 10.4 ms and `delete.tx` at 11.4 ms (median of 5), against 0.37 ms for `send.tx`. The cost grows with the number of indexed Messages and blocks the Workspace Durable Object while it runs.

**Likely fix:** Delete by an FTS rowid tied to the Message (for example a stable integer key stored on `messages`, used as the FTS `rowid`). That needs a Migration that rebuilds `message_search_fts`, and the backup/restore drill must still pass.

- [ ] `edit.tx` and `delete.tx` in the fanout bench are within 2x of `send.tx` at 50k Messages.
- [ ] Search results, Tombstone exclusion, and Attachment filename search are unchanged.
- [ ] Backup/restore verification passes on a database migrated from the previous schema.

## Comments

**2026-12-19, write-floor bench.** `node scripts/bench/write-floor.mjs` (5 interleaved runs per side, workerd host, load 0.5 to 1.7) shows this statement reading 590,999 rows per call at 600,000 Messages and 9,870 at 10,000. Once the Thread OR lookups were made indexed, it is the main remaining cost of every edit and delete. A root edit takes 55.4 ms [55.2 to 56.1] and reads 591,501 rows; a Reply delete takes 55.1 ms and reads 591,466. The `perf/search-index` branch replaces `message_search_fts` with a view keyed by `messages.search_key`, which should close this. Rerun the bench there to confirm.
