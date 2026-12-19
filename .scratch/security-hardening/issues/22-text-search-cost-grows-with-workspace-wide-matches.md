# 22: Text Search cost still grows with every match in the Workspace

Status: needs-triage

**Found by:** authorization audit (medium, partly fixed on branch `security-fixes-search`). Benchmark: `TEAM_CHAT_SECURITY_BENCH=1 TEAM_CHAT_SKIP_BUILD=1 npx vitest run test/unit/security-search-scan-audit.test.ts --reporter=verbose`.

**Where it stands:** `readSearchPage` in `src/worker/domain/search.ts` now drops matches in unreadable Conversations on the FTS5 row, before the Message lookup. Filter-only searches (`from:`, `has:`, `in:` with no text) reach Messages only through the caller's Conversations, so their cost no longer depends on unreadable Messages. Text searches still walk every FTS5 match of the query, readable or not, while holding the single Workspace DO.

Medians of 5 runs, node:sqlite, one page of 50, every match in a private Channel the searcher has not joined:

| Messages | Before | After |
| --- | --- | --- |
| 100,000 | 75 ms | 36 ms |
| 300,000 | 230 ms | 106 ms |

The ordinary case is a bigger cost and is unchanged: a common word across 300,000 readable Messages takes about 360-375 ms, because every match is looked up and sorted to find the newest 50.

**Why the SQL alone cannot bound it:**

- `message_search_fts.conversation_id` is `UNINDEXED`, so FTS5 cannot restrict a match to a set of Conversations. Reading that column costs a content-table lookup for each match (about 85 ms of the 106 ms at 300,000).
- The query parser makes every term a prefix query (`"term"*`). FTS5 merges the full doclist of every token with that prefix before it returns the first row, even with `ORDER BY rowid DESC LIMIT n`. That costs about 17 ns for each match, so 5 ms at 300,000 and 19 ms at 1,000,000. No rewrite of the outer query avoids it.
- FTS5 rowid order is not `created_at` order, because an edit deletes and reinserts the row. A rowid window would change result order or hide older matches, and the API has no field to say a result list was cut short.

**Options (measured in a scratch prototype, not built):**

- Index the Conversation as an FTS5 token, in a new indexed column or a rebuilt table, and match `conversation : (c1 OR c2 ...) AND {body attachment_names} : (...)`. With all 300,000 matches unreadable, exact terms drop to 0.02 ms because FTS5 skips through the shorter doclist. Prefix terms drop to 5 ms, which is the prefix-merge floor. This needs a migration that rebuilds the FTS5 table and a change to `search-index.ts`.
- Add an FTS5 `prefix=` index for short prefixes, so that common prefixes no longer merge every token doclist.
- Cap the number of matches one page examines and add a `truncated` flag to the Search response and UI, so that the cap is visible to the user.

**Acceptance:** the work one text-search page does no longer depends on matches the caller cannot read, as shown by the benchmark above and by a structural test. Ordinary search is no slower.
